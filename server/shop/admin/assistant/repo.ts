import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client';
import type { AssistantBlock, AssistantChat, AssistantMessage, AssistantUsage } from '../../../../shared/assistant';
import type { Role } from '../../../../shared/roles';

const DAY_MS = 86_400_000;
const DEFAULT_DAILY_NEURONS = 2_000;
const CHATS_LISTED = 50;

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

const shopAllowance = (): number => {
  const set = Number(process.env.ASSISTANT_DAILY_NEURONS);
  return set > 0 ? set : DEFAULT_DAILY_NEURONS;
};

/** Owners and developers may use the whole shop's allowance, everyone else half, so one person cannot use it all up. */
const ownAllowance = (role: Role): number =>
  role === 'owner' || role === 'developer' ? shopAllowance() : shopAllowance() / 2;

/** What a question costs until enough have been asked to know. */
const USUAL_COST = 100;
const ENOUGH_QUESTIONS = 5;

export async function readUsage(
  db: Db,
  a: { userId: string; role: Role; now: number; enabled: boolean },
): Promise<AssistantUsage> {
  const today = utcDay(a.now);
  const row = (
    await db.execute(sql`
      SELECT COALESCE(sum(neurons) FILTER (WHERE day = ${today}), 0) AS shop,
             COALESCE(sum(neurons) FILTER (WHERE day = ${today} AND user_id = ${a.userId}::uuid), 0) AS you,
             COALESCE(bool_or(refused) FILTER (WHERE day = ${today}), false) AS refused,
             COALESCE(sum(neurons), 0) AS week, COALESCE(sum(questions), 0) AS questions
        FROM shop_assistant_usage WHERE day > ${utcDay(a.now - 7 * DAY_MS)}`)
  ).rows[0];
  const [you, shop, asked] = [Number(row?.you ?? 0), Number(row?.shop ?? 0), Number(row?.questions ?? 0)];
  const [mine, all] = [ownAllowance(a.role), shopAllowance()];
  const refused = row?.refused === true;
  const spent = refused || you >= mine || shop >= all;
  const share = (used: number, of: number) => (used >= of ? 100 : Math.min(99, Math.ceil((used / of) * 100)));
  const each = asked >= ENOUGH_QUESTIONS ? Math.max(1, Number(row?.week ?? 0) / asked) : USUAL_COST;
  return {
    enabled: a.enabled,
    you: share(you, mine),
    shop: refused ? 100 : share(shop, all),
    spent,
    questionsLeft: spent ? 0 : Math.max(1, Math.floor(Math.min(mine - you, all - shop) / each)),
    resetsAt: (Math.floor(a.now / DAY_MS) + 1) * DAY_MS,
  };
}

/** The AI service said the day's free allowance is gone, whatever our own count says. */
export async function markRefused(db: Db, userId: string, now: number): Promise<void> {
  await db.execute(sql`UPDATE shop_assistant_usage SET refused = true WHERE day = ${utcDay(now)} AND user_id = ${userId}::uuid`);
}

export async function addUsage(
  db: Db,
  a: { userId: string; now: number; neurons: number; questions: number },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_assistant_usage (day, user_id, neurons, questions)
    VALUES (${utcDay(a.now)}, ${a.userId}::uuid, ${a.neurons}, ${a.questions})
    ON CONFLICT (day, user_id) DO UPDATE
      SET neurons = shop_assistant_usage.neurons + EXCLUDED.neurons,
          questions = shop_assistant_usage.questions + EXCLUDED.questions`);
}

const readChat = (r: Record<string, unknown>): AssistantChat => ({
  id: String(r.id),
  title: String(r.title),
  updatedAt: Number(r.updated_at),
});

const readMessage = (r: Record<string, unknown>): AssistantMessage => ({
  id: String(r.id),
  role: r.role === 'user' ? 'user' : 'assistant',
  text: String(r.body),
  quote: r.quote == null ? null : String(r.quote),
  blocks: (typeof r.blocks === 'string' ? JSON.parse(r.blocks) : r.blocks) as AssistantBlock[],
  checked: r.checked === true,
  rating: (r.rating as AssistantMessage['rating']) ?? null,
  feedback: r.reason == null ? null : String(r.reason),
  createdAt: Number(r.created_at),
});

export async function listChats(db: Db, userId: string): Promise<AssistantChat[]> {
  const res = await db.execute(sql`
    SELECT id, title, updated_at FROM shop_assistant_chats
     WHERE user_id = ${userId}::uuid ORDER BY updated_at DESC LIMIT ${CHATS_LISTED}`);
  return res.rows.map(readChat);
}

export async function findChat(db: Db, userId: string, id: string): Promise<AssistantChat | null> {
  const res = await db.execute(sql`
    SELECT id, title, updated_at FROM shop_assistant_chats WHERE id = ${id} AND user_id = ${userId}::uuid`);
  return res.rows[0] ? readChat(res.rows[0]) : null;
}

export async function startChat(db: Db, userId: string, title: string, now: number): Promise<AssistantChat> {
  const id = `ach_${randomUUID()}`;
  await db.execute(sql`
    INSERT INTO shop_assistant_chats (id, user_id, title, created_at, updated_at)
    VALUES (${id}, ${userId}::uuid, ${title}, ${now}, ${now})`);
  return { id, title, updatedAt: now };
}

export async function deleteChat(db: Db, userId: string, id: string): Promise<boolean> {
  const res = await db.execute(sql`
    DELETE FROM shop_assistant_chats WHERE id = ${id} AND user_id = ${userId}::uuid RETURNING 1`);
  return res.rows.length > 0;
}

export async function listMessages(db: Db, chatId: string): Promise<AssistantMessage[]> {
  const res = await db.execute(sql`
    SELECT m.*, f.reason FROM shop_assistant_messages m LEFT JOIN shop_assistant_feedback f ON f.message_id = m.id
     WHERE m.chat_id = ${chatId} ORDER BY m.created_at, m.role DESC`);
  return res.rows.map(readMessage);
}

export async function saveMessage(
  db: Db,
  chatId: string,
  m: Omit<AssistantMessage, 'id' | 'rating' | 'feedback'>,
): Promise<AssistantMessage> {
  const id = `amg_${randomUUID()}`;
  await db.execute(sql`
    INSERT INTO shop_assistant_messages (id, chat_id, role, body, quote, blocks, checked, created_at)
    VALUES (${id}, ${chatId}, ${m.role}, ${m.text}, ${m.quote}, ${JSON.stringify(m.blocks)}::jsonb, ${m.checked}, ${m.createdAt})`);
  await db.execute(sql`UPDATE shop_assistant_chats SET updated_at = ${m.createdAt} WHERE id = ${chatId}`);
  return { id, rating: null, feedback: null, ...m };
}

export async function rateMessage(
  db: Db,
  a: { userId: string; id: string; rating: AssistantMessage['rating']; reason?: string | null; now: number },
): Promise<boolean> {
  const rated = (
    await db.execute(sql`
      UPDATE shop_assistant_messages m SET rating = ${a.rating}
        FROM shop_assistant_chats c
       WHERE m.id = ${a.id} AND m.role = 'assistant' AND c.id = m.chat_id AND c.user_id = ${a.userId}::uuid
      RETURNING m.body, COALESCE((SELECT q.body FROM shop_assistant_messages q
                                   WHERE q.chat_id = m.chat_id AND q.role = 'user' AND q.created_at <= m.created_at
                                   ORDER BY q.created_at DESC LIMIT 1), '') AS question`)
  ).rows[0];
  if (!rated) return false;
  if (a.rating === null) {
    await db.execute(sql`DELETE FROM shop_assistant_feedback WHERE message_id = ${a.id}`);
    return true;
  }
  /* A reason belongs to the vote it was given with, so switching from up to down starts it again. */
  await db.execute(sql`
    INSERT INTO shop_assistant_feedback AS f (message_id, user_id, rating, reason, question, answer, created_at, updated_at)
    VALUES (${a.id}, ${a.userId}::uuid, ${a.rating}, ${a.reason ?? null}, ${String(rated.question)}, ${String(rated.body)}, ${a.now}, ${a.now})
    ON CONFLICT (message_id) DO UPDATE
      SET rating = EXCLUDED.rating, updated_at = EXCLUDED.updated_at,
          reason = CASE WHEN ${a.reason !== undefined} OR f.rating <> EXCLUDED.rating THEN EXCLUDED.reason ELSE f.reason END`);
  return true;
}

export interface Lesson {
  rating: 'up' | 'down';
  reason: string | null;
  mine: boolean;
  question: string;
  answer: string;
}

/** The latest feedback from the whole team. Other people's questions and answers stay with them: only their reasons are shared. */
export async function recentFeedback(db: Db, userId: string): Promise<Lesson[]> {
  const res = await db.execute(sql`
    SELECT rating, reason, question, answer, user_id = ${userId}::uuid AS mine FROM shop_assistant_feedback
     WHERE reason IS NOT NULL OR user_id = ${userId}::uuid ORDER BY updated_at DESC LIMIT 60`);
  return res.rows.map((r) => {
    const mine = r.mine === true;
    return {
      rating: r.rating === 'up' ? 'up' : 'down',
      reason: r.reason == null ? null : String(r.reason),
      mine,
      question: mine ? String(r.question) : '',
      answer: mine ? String(r.answer) : '',
    };
  });
}
