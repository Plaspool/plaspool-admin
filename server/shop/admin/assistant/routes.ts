import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { QUESTIONS_PER_CHAT, QUESTION_MAX, QUOTE_MAX, type AssistantEvent } from '../../../../shared/assistant';
import { currentDb, currentUser, type AppEnv } from '../../../app-env';
import { pathParam, readJson, str } from '../../../middleware/errors';
import { limit } from '../../../middleware/ratelimit';
import { requireAuth } from '../../../middleware/session';
import { NotFoundError } from '../../../repo/errors';
import { requestEra } from '../../era';
import { hasDomain } from '../../../../shared/roles';
import { answer } from './answer';
import { askedPeriod } from './period';
import { addUsage, deleteChat, findChat, listChats, listMessages, rateMessage, readUsage, saveMessage, startChat } from './repo';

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
      })
      .strict()
      .default({}),
  })
  .strict();

const auth = requireAuth();
const BASE = '/admin/analytics/assistant';

/** Loopy. `/admin/analytics` already asks for the analytics permission, so these paths inherit it. */
export const assistantRoutes = new Hono<AppEnv>();

const usageFor = (c: Context<AppEnv>, now: number) => {
  const { id: userId, role } = currentUser(c);
  return readUsage(currentDb(c), { userId, role, now, enabled: Boolean(c.env?.AI) });
};

const ownChat = async (c: Context<AppEnv>, id: string) => {
  const chat = await findChat(currentDb(c), currentUser(c).id, id);
  if (!chat) throw new NotFoundError(id);
  return chat;
};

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
  const { rating } = await readJson(c, z.object({ rating: z.enum(['up', 'down']).nullable() }).strict());
  if (!(await rateMessage(currentDb(c), currentUser(c).id, id, rating))) throw new NotFoundError(id);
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
  if (before.you >= 100 || before.shop >= 100) return c.json({ error: 'assistant_limit', usage: before }, 409);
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
            },
            page: body.page,
            history,
            question,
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
          send({
            type: 'error',
            message: /neuron|allocation|4006/i.test(said)
              ? 'Today’s free AI allowance is used up. It starts again at 1 am.'
              : 'I could not finish that answer. Please try again.',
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
