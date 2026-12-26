import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client';
import { str } from '../../middleware/errors';

/** What an answer outside the list is stored as; the words typed go in `detail`. */
export const SOMETHING_ELSE = 'Something else';

export const SurveySettingsBody = z
  .object({
    enabled: z.boolean(),
    question: str().trim().min(1).max(120),
    options: z
      .array(str().trim().min(1).max(40))
      .min(2)
      .max(12)
      .refine((all) => new Set(all.map((o) => o.toLowerCase())).size === all.length)
      .refine((all) => !all.some((o) => o.toLowerCase() === SOMETHING_ELSE.toLowerCase())),
    revision: z.number().int(),
  })
  .strict();
export type SurveySettings = z.infer<typeof SurveySettingsBody>;

const list = (value: unknown): string[] => (typeof value === 'string' ? JSON.parse(value) : value) as string[];

export async function getSurveySettings(db: Db): Promise<SurveySettings> {
  const row = (await db.execute(sql`SELECT * FROM shop_survey_settings WHERE id = 'main'`)).rows[0];
  if (!row) return { enabled: false, question: '', options: [], revision: 0 };
  return {
    enabled: row.enabled === true,
    question: String(row.question),
    options: list(row.options),
    revision: Number(row.revision),
  };
}

export async function saveSurveySettings(db: Db, next: SurveySettings, actorId: string): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE shop_survey_settings
       SET enabled = ${next.enabled}, question = ${next.question}, options = ${JSON.stringify(next.options)}::jsonb,
           revision = revision + 1, updated_at = ${Date.now()}, updated_by = ${actorId}::uuid
     WHERE id = 'main' AND revision = ${next.revision} RETURNING 1`);
  return res.rows.length > 0;
}

/** The email behind a payment that went through, or null. Never taken from the browser. */
export async function emailForPayment(db: Db, intentId: string): Promise<string | null> {
  const row = (
    await db.execute(sql`
      SELECT lower(COALESCE(o.email, c.email, cu.email)) AS email
        FROM shop_payment_intents i
        LEFT JOIN shop_orders o ON o.checkout_id = i.checkout_id
        LEFT JOIN shop_carts c ON c.id = i.checkout_id
        LEFT JOIN shop_customers cu ON cu.id = c.customer_id
       WHERE i.id = ${intentId} AND i.status IN ('captured', 'partially_refunded', 'refunded')`)
  ).rows[0];
  return row?.email ? String(row.email) : null;
}

/** A signed-in customer's email, once they have paid for something. */
export async function emailForBuyer(db: Db, customer: { id: string; email: string | null }): Promise<string | null> {
  if (!customer.email) return null;
  const email = customer.email.toLowerCase();
  const row = (
    await db.execute(sql`
      SELECT 1 FROM shop_orders
       WHERE paid_at IS NOT NULL AND (customer_id = ${customer.id} OR lower(email) = ${email}) LIMIT 1`)
  ).rows[0];
  return row ? email : null;
}

export async function hasAnswered(db: Db, email: string): Promise<boolean> {
  return (await db.execute(sql`SELECT 1 FROM shop_survey_answers WHERE email = ${email}`)).rows.length > 0;
}

export async function saveAnswer(db: Db, email: string, answer: string, detail: string | null): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_survey_answers (email, answer, detail, answered_at)
    VALUES (${email}, ${answer}, ${detail}, ${Date.now()}) ON CONFLICT (email) DO NOTHING`);
}

export async function surveyResults(db: Db, a: { from: number; to: number; withEmails: boolean }) {
  const answered = sql`a.answered_at >= ${a.from} AND a.answered_at < ${a.to}`;
  const [settings, sources, buyers, latest] = await Promise.all([
    getSurveySettings(db),
    /* What each group has spent with us since they first bought, after refunds. */
    db.execute(sql`
      SELECT a.answer, count(*)::int AS people, COALESCE(sum(t.orders), 0)::int AS orders,
             COALESCE(sum(t.spent), 0)::bigint AS spent,
             count(*) FILTER (WHERE t.orders > 1)::int AS returned
        FROM shop_survey_answers a
        LEFT JOIN (
          SELECT lower(email) AS email, count(*) AS orders, sum(grand_total - refunded_total) AS spent
            FROM shop_orders WHERE paid_at IS NOT NULL GROUP BY 1
        ) t ON t.email = a.email
       WHERE ${answered}
       GROUP BY a.answer ORDER BY people DESC, spent DESC, a.answer ASC`),
    db.execute(sql`
      SELECT count(DISTINCT lower(o.email))::int AS paid,
             count(DISTINCT lower(o.email)) FILTER (
               WHERE EXISTS (SELECT 1 FROM shop_survey_answers a WHERE a.email = lower(o.email)))::int AS answered
        FROM shop_orders o
       WHERE o.source = 'online' AND o.paid_at IS NOT NULL AND o.paid_at >= ${a.from} AND o.paid_at < ${a.to}`),
    db.execute(sql`
      SELECT a.* FROM shop_survey_answers a WHERE ${answered} ORDER BY a.answered_at DESC LIMIT 100`),
  ]);
  return {
    settings,
    paid: Number(buyers.rows[0]?.paid ?? 0),
    answered: Number(buyers.rows[0]?.answered ?? 0),
    sources: sources.rows.map((r) => ({
      answer: String(r.answer),
      people: Number(r.people),
      orders: Number(r.orders),
      spent: Number(r.spent),
      returned: Number(r.returned),
    })),
    latest: latest.rows.map((r) => ({
      email: a.withEmails ? String(r.email) : null,
      answer: String(r.answer),
      detail: r.detail == null ? null : String(r.detail),
      answeredAt: Number(r.answered_at),
    })),
  };
}
