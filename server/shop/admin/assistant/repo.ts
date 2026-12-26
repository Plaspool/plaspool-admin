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

export async function readUsage(
  db: Db,
  a: { userId: string; role: Role; now: number; enabled: boolean },
): Promise<AssistantUsage> {
  const row = (
    await db.execute(sql`
      SELECT COALESCE(sum(neurons), 0) AS shop, COALESCE(sum(neurons) FILTER (WHERE user_id = ${a.userId}::uuid), 0) AS you
        FROM shop_assistant_usage WHERE day = ${utcDay(a.now)}`)
  ).rows[0];
  const share = (used: unknown, of: number) => Math.min(100, Math.round((Number(used ?? 0) / of) * 100));
  return {
    enabled: a.enabled,
    you: share(row?.you, ownAllowance(a.role)),
    shop: share(row?.shop, shopAllowance()),
    resetsAt: (Math.floor(a.now / DAY_MS) + 1) * DAY_MS,
  };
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
    SELECT * FROM shop_assistant_messages WHERE chat_id = ${chatId} ORDER BY created_at, role DESC`);
  return res.rows.map(readMessage);
}

export async function saveMessage(
  db: Db,
  chatId: string,
  m: Omit<AssistantMessage, 'id' | 'rating'>,
): Promise<AssistantMessage> {
  const id = `amg_${randomUUID()}`;
  await db.execute(sql`
    INSERT INTO shop_assistant_messages (id, chat_id, role, body, quote, blocks, checked, created_at)
    VALUES (${id}, ${chatId}, ${m.role}, ${m.text}, ${m.quote}, ${JSON.stringify(m.blocks)}::jsonb, ${m.checked}, ${m.createdAt})`);
  await db.execute(sql`UPDATE shop_assistant_chats SET updated_at = ${m.createdAt} WHERE id = ${chatId}`);
  return { id, rating: null, ...m };
}

export async function rateMessage(
  db: Db,
  userId: string,
  id: string,
  rating: AssistantMessage['rating'],
): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE shop_assistant_messages m SET rating = ${rating}
      FROM shop_assistant_chats c
     WHERE m.id = ${id} AND m.role = 'assistant' AND c.id = m.chat_id AND c.user_id = ${userId}::uuid RETURNING 1`);
  return res.rows.length > 0;
}
