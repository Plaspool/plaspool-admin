import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { QUESTIONS_PER_CHAT, QUESTION_MAX, QUOTE_MAX, SCREEN_MAX, FEEDBACK_MAX, type AssistantEvent } from '../../../../shared/assistant';
import { currentDb, currentUser, type AppEnv } from '../../../app-env';
import { pathParam, readJson, str } from '../../../middleware/errors';
import { limit } from '../../../middleware/ratelimit';
import { requireAuth } from '../../../middleware/session';
import { NotFoundError } from '../../../repo/errors';
import { internalCaller } from '../../../mcp/internal';
import { requestEra } from '../../era';
import { execCtx } from '../../prints/routes';
import { hasDomain } from '../../../../shared/roles';
import { answer } from './answer';
import { lessonsFor } from './lessons';
import { askedPeriod } from './period';
import { addUsage, deleteChat, findChat, listChats, listMessages, markRefused, rateMessage, readUsage, recentFeedback, saveMessage, startChat } from './repo';

const TITLE_MAX = 60;
const RESERVED_NEURONS = 100;

const AskBody = z
  .object({
    chatId: str().max(60).nullish(),
    question: str().trim().min(1).max(QUESTION_MAX),
    quote: str().trim().max(QUOTE_MAX).nullish(),
    page: z
      .object({
        days: z.number().int().min(1).max(365).optional(),
        category: str().max(200).optional(),
        source: str().max(20).optional(),
        discount: str().max(80).optional(),
        path: str().max(200).optional(),
        screen: str().max(120).optional(),
        text: str().max(SCREEN_MAX).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

const auth = requireAuth();
const BASE = '/admin/assistant';

const usageFor = (c: Context<AppEnv>, now: number) => {
  const { id: userId, role } = currentUser(c);
  return readUsage(currentDb(c), { userId, role, now, enabled: Boolean(c.env?.AI) });
};

const ownChat = async (c: Context<AppEnv>, id: string) => {
  const chat = await findChat(currentDb(c), currentUser(c).id, id);
  if (!chat) throw new NotFoundError(id);
  return chat;
};

/** Loopy. Open to the whole team: every tool asks what this person's role may see. */
export function createAssistantRoutes(app: () => Hono<AppEnv>): Hono<AppEnv> {
  const assistantRoutes = new Hono<AppEnv>();

  assistantRoutes.get(`${BASE}/usage`, auth, async (c) => c.json({ usage: await usageFor(c, Date.now()) }));

  assistantRoutes.get(`${BASE}/chats`, auth, async (c) =>
    c.json({ chats: await listChats(currentDb(c), currentUser(c).id) }),
  );

  assistantRoutes.get(`${BASE}/chats/:id`, auth, async (c) => {
    const chat = await ownChat(c, pathParam(c, 'id'));
    return c.json({ chat, messages: await listMessages(currentDb(c), chat.id) });
  });

  assistantRoutes.delete(`${BASE}/chats/:id`, auth, async (c) => {
    const id = pathParam(c, 'id');
    if (!(await deleteChat(currentDb(c), currentUser(c).id, id))) throw new NotFoundError(id);
    return c.json({ ok: true });
  });

  assistantRoutes.put(`${BASE}/messages/:id/rating`, auth, async (c) => {
    const id = pathParam(c, 'id');
    const { rating, reason } = await readJson(
      c,
      z.object({ rating: z.enum(['up', 'down']).nullable(), reason: str().trim().max(FEEDBACK_MAX).optional() }).strict(),
    );
    const saved = await rateMessage(currentDb(c), { userId: currentUser(c).id, id, rating, reason: reason === undefined ? undefined : reason || null, now: Date.now() });
    if (!saved) throw new NotFoundError(id);
    return c.json({ ok: true });
  });

  assistantRoutes.post(`${BASE}/ask`, auth, async (c) => {
    const body = await readJson(c, AskBody);
    const db = currentDb(c);
    const user = currentUser(c);
    const now = Date.now();
    const ai = c.env?.AI;
    if (!ai) return c.json({ error: 'assistant_off' }, 503);
    await limit(c, `assistant:${user.id}`, 10, 60_000);

    const before = await usageFor(c, now);
    if (before.spent) return c.json({ error: 'assistant_limit', usage: before }, 409);
    const known = body.chatId ? await ownChat(c, body.chatId) : null;
    const history = known ? await listMessages(db, known.id) : [];
    if (history.filter((m) => m.role === 'user').length >= QUESTIONS_PER_CHAT) return c.json({ error: 'chat_full' }, 409);

    const title = body.question.length > TITLE_MAX ? `${body.question.slice(0, TITLE_MAX - 1).trimEnd()}…` : body.question;
    const chat = known ?? (await startChat(db, user.id, title, now));
    const question = await saveMessage(db, chat.id, {
      role: 'user',
      text: body.question,
      quote: body.quote || null,
      blocks: [],
      checked: true,
      createdAt: now,
    });
    /* Counted before the work, so asking twice at once cannot slip past the limit. The real cost replaces it below. */
    await addUsage(db, { userId: user.id, now, neurons: RESERVED_NEURONS, questions: 1 });
    const era = requestEra(c);
    const call = internalCaller(app(), { db, user }, c.env, execCtx(c), era);

    let send: (event: AssistantEvent) => void = () => {};
    const body$ = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        send = (event) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            send = () => {};
          }
        };
        const work = (async () => {
          let neurons = 0;
          send({ type: 'start', chat, question });
          send({ type: 'status', text: 'Thinking' });
          let settled = false;
          const settle = async () => {
            if (settled) return;
            settled = true;
            await addUsage(db, { userId: user.id, now, neurons: neurons - RESERVED_NEURONS, questions: 0 });
          };
          try {
            const found = await answer({
              ai,
              scope: {
                db,
                now,
                era,
                pageDays: body.page.days ?? 30,
                asked: askedPeriod(body.question, now),
                seesCustomers: hasDomain(user.role, 'customers'),
                role: user.role,
                call,
                path: body.page.path ?? '',
              },
              page: body.page,
              chatId: chat.id,
              history,
              question,
              lessons: lessonsFor(question.text, await recentFeedback(db, user.id)),
              onStatus: (text) => send({ type: 'status', text }),
              onBlock: (block) => send({ type: 'block', block }),
              onNeurons: (n) => void (neurons += n),
            });
            await settle();
            const message = await saveMessage(db, chat.id, { role: 'assistant', quote: null, createdAt: Date.now(), ...found });
            send({ type: 'answer', message, usage: await usageFor(c, now) });
          } catch (cause) {
            const said = cause instanceof Error ? cause.message : '';
            console.error('[assistant] no answer', cause instanceof Error ? cause.name : 'unknown', said.slice(0, 200));
            await settle().catch(() => {});
            const refused = /neuron|allocation|4006/i.test(said);
            if (refused) await markRefused(db, user.id, now).catch(() => {});
            send({
              type: 'error',
              message: refused ? 'Today’s free AI allowance is used up. It starts again at 1 am.' : 'I could not finish that answer. Please try again.',
              usage: await usageFor(c, now).catch(() => undefined),
            });
          }
          try {
            controller.close();
          } catch {
            /* the reader left first */
          }
        })();
        /* Someone who leaves mid-answer still finds it under Recents. */
        try {
          c.executionCtx.waitUntil(work);
        } catch {
          void work;
        }
      },
      cancel() {
        send = () => {};
      },
    });
    return c.body(body$, 200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    });
  });

  return assistantRoutes;
}
