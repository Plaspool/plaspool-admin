import { sql } from 'drizzle-orm';
import { audienceEmails, notUnsubscribed } from '../audiences/membership';
import { getPromotion } from '../promotions/repo';
import { ID, newId } from '../ids';
import { renderSystem } from '../../email/system-templates';
import type { Db } from '../../db/client';
import type { Promotion } from '../promotions/repo';

/**
 * The campaign letter — the "so and so, your code expires on the 20th" mail.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * WHY A LETTER IS QUEUED AND NOT SENT. The same split `notify/sweep.ts` states for
 * a return award: an aimed programme can cover four thousand people, a provider can
 * be down, and an admin pressing a button must not wait on either. One row per
 * person in `marketing_email_intents` says "this letter is owed", and the sweeper —
 * which already drains this table on cron via `GET /api/marketing/sweep` — hands
 * them over fifty at a time. Nothing here sends anything.
 *
 * PRE-RENDERED, ONCE, FOR EVERYBODY. `promotion.offer`'s placeholders are all
 * properties of the PROGRAMME — its name, its code, its end date, the note the
 * operator typed — so one render serves the whole campaign and the INSERT carries
 * the same three strings as bound parameters on every row. That is what makes this
 * one statement rather than a loop, and it is why the letter carries no `{{name}}`
 * greeting: a per-recipient variable would need a per-recipient render.
 *
 * AIM AND PERMISSION ARE BOTH MAILED, AND THEY ARE DIFFERENT LISTS. The approved
 * grants are people who asked for this programme and were accepted; the audience is
 * people it was pointed at who have not heard. Both get the same letter because both
 * get the same discount at checkout (`promotions/port.ts` offers it to either), and
 * mailing one half while the other half sees the price in the cart is the incoherence
 * this file exists to avoid.
 *
 * NEVER THROWS ON MAIL STATE. A promotion that has vanished, a bucket that was
 * deleted since the aim was saved, an address list that turned out to be empty — each
 * is an answer in the report rather than a 500, because the caller is an admin looking
 * at a queue count and the programme row is already saved. A malformed request is
 * still the route's problem, and it refuses before getting here.
 * ════════════════════════════════════════════════════════════════════════════
 */

/**
 * How many letters one call may queue.
 *
 * A CAP RATHER THAN A PAGING STRATEGY, and the number is the audience editor's own
 * (`audiences/repo.ts#MAX_MEMBERS`) on the reasoning that a campaign bigger than that
 * is an announcement rather than a promotion and belongs in `email_broadcasts`, which
 * has the queue UI for it. The remainder is reported as `over` instead of being
 * silently dropped, so an operator can archive the bucket down to a size they meant.
 */
export const PROMOTION_LETTER_LIMIT = 500;

/** Why nothing was queued, as a machine token. Each form owns its sentence. */
export type LetterRefusal =
  /** No such programme. */
  | 'no_promotion'
  /** Letters are switched off for it — `notify_email` is the operator's intent, and a
   *  send that ignored it would make the toggle a decoration. */
  | 'letters_off'
  /** No code attached, so the letter has nothing to hand over and `{{offer_code}}` would
   *  read as an empty box. Normal for a reward-only programme. */
  | 'no_code'
  /** An archived programme is not starting a new campaign. */
  | 'archived'
  /** Aimed at nobody and granted to nobody: there is no letter to write. */
  | 'nobody';

export interface LetterReport {
  /** Intents written by this call. Zero with `refused === null` means every address had
   *  already been written to — the dedupe key, not a failure. */
  queued: number;
  /** Addresses covered that already had a letter queued from an earlier call. */
  repeated: number;
  /** Of `queued` + `repeated`: how many came from the approved member list. */
  members: number;
  /** …and how many from the aimed bucket. An address in both counts once, in `members`. */
  aimed: number;
  /** Covered but never looked at, because the cap was reached first. */
  over: number;
  /** Set when the call could not queue anything at all. */
  refused: LetterRefusal | null;
}

/** The dedupe key, in one place: `'<kind>:<promotion_id>:<address>'`.
 *  Mirror of the SQL expression that writes it, exactly as `dedupeKeyFor` is for a
 *  return letter — a key spelled two ways stops deduplicating the day one gains a space. */
export function letterKeyFor(promotionId: string, email: string): string {
  return `promotion_letter:${promotionId}:${email}`;
}

/** The standing sentence when the operator left the note blank. A letter with an
 *  empty paragraph where a person meant to write one reads as a bug. */
const DEFAULT_NOTE = 'Nothing else to add — the code is applied automatically at checkout.';

/** `2026-12-20`, not a locale string: `shop/orders/mailer.ts#formatDate` gives the
 *  reason, and it is sharper here, where the date IS the promise. */
function formatDate(ms: number | null): string {
  return ms === null ? '' : new Date(ms).toISOString().slice(0, 10);
}

/** The headline the letter sells. `description` is the operator's own sentence and is
 *  used when there is one; the fallbacks are the three purposes' standing wording, so
 *  a campaign created in a hurry still reads as a person wrote it. */
function offerWords(p: Promotion): string {
  const described = p.description?.trim();
  if (described) return described;
  if (p.purpose === 'educator') return 'Educator pricing, opened to you';
  if (p.purpose === 'affiliate') return 'Your affiliate discount, ready to use';
  return 'An offer we have opened to you';
}

/** The code the letter prints. `null` means there is nothing to hand over, which makes
 *  the letter a lie, so the caller refuses rather than sending it. */
function letterCode(p: Promotion): string | null {
  return p.offerCode?.trim() || null;
}

export interface RecipientList {
  /** Folded, deduped, sorted, suppressed, capped. */
  emails: string[];
  members: number;
  aimed: number;
  over: number;
}

/**
 * Everybody this programme should write to, right now.
 *
 * THE AUDIENCE IS READ LIVE, so the list is whoever matches today rather than whoever
 * matched when the aim was saved — the same rule that makes an aimed programme need no
 * maintenance at checkout. The two halves are queried separately and unioned here
 * because they are governed by different tables; the ORDER BY on the grant query makes
 * the cap deterministic when the combined list is longer than it.
 */
export async function promotionRecipients(
  db: Db,
  promotion: Promotion,
  limit: number = PROMOTION_LETTER_LIMIT,
): Promise<RecipientList> {
  const granted = await db.execute(sql`
    SELECT g.customer_email AS addr
      FROM marketing_promotion_grants g
     WHERE g.promotion_id = ${promotion.id} AND g.status = 'approved'
       AND ${notUnsubscribed(sql`g.customer_email`)}
     ORDER BY g.customer_email
     LIMIT ${limit}`);
  /* `marketing_promotion_grants_email_ck` already demands a folded address, so the
     only work left is the defensive lower-case: a row written before that CHECK and a
     bucket member stored with different casing must not become two letters. */
  const members = granted.rows.map((row) => String(row.addr).toLowerCase()).filter((a) => a !== '');

  const aimed = promotion.audienceId === null
    ? []
    : await audienceEmails(db, promotion.audienceId, limit);

  const memberSet = new Set(members);
  const fresh = aimed.filter((addr) => !memberSet.has(addr));
  const covered = [...members, ...fresh];
  const emails = covered.slice(0, limit);

  return {
    emails,
    members: emails.filter((addr) => memberSet.has(addr)).length,
    aimed: emails.length - emails.filter((addr) => memberSet.has(addr)).length,
    over: covered.length - emails.length,
  };
}

/**
 * Queue one programme's letters.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ONE STATEMENT FOR THE WHOLE CAMPAIGN, which is the `db.transaction` rule this
 * subsystem inherits rather than a performance taste: the letters and the
 * `notified_at` stamp have to be one fact. A pass that queued four hundred rows and
 * then died before the stamp would leave a programme that looks un-notified and a
 * second press that — thanks to `dedupe_key` — correctly writes nothing, so the
 * operator sees `queued: 0` and cannot tell "already sent" from "never sent". The
 * report carries both halves precisely to keep that reading available.
 *
 * `dedupe_key` IS THE IDEMPOTENCY, and it is the address rather than a person id
 * because that is what a letter is addressed to. Two presses of the button, a retried
 * request, and a re-aim that lands on somebody already written to all resolve to the
 * same key, and `ON CONFLICT DO NOTHING` makes each of them a no-op for THAT PERSON —
 * including a new grant approved after the first send, which is the case an operator
 * pressing again actually cares about.
 *
 * `revision` DOES NOT MOVE. Neither does `updated_at`. This is not an edit to the
 * programme's terms, and bumping a CAS token because mail went out would 409 the
 * detail form that has been open the whole time the operator was deciding to press it.
 * ════════════════════════════════════════════════════════════════════════════
 */
export async function queuePromotionLetters(
  db: Db,
  promotionId: string,
  opts: { now: number; shopUrl: string; limit?: number },
): Promise<LetterReport> {
  const empty: LetterReport = {
    queued: 0,
    repeated: 0,
    members: 0,
    aimed: 0,
    over: 0,
    refused: null,
  };
  const promotion = await getPromotion(db, promotionId);
  if (!promotion) return { ...empty, refused: 'no_promotion' };
  if (promotion.status === 'archived') return { ...empty, refused: 'archived' };
  if (promotion.notifyEmail !== true) return { ...empty, refused: 'letters_off' };
  if (letterCode(promotion) === null) return { ...empty, refused: 'no_code' };

  const list = await promotionRecipients(db, promotion, opts.limit ?? PROMOTION_LETTER_LIMIT);
  if (list.emails.length === 0) return { ...empty, over: list.over, refused: 'nobody' };

  const rendered = await renderSystem(db, 'promotion.offer', list.emails[0], {
    promotion_name: promotion.name,
    offer_code: letterCode(promotion) as string,
    offer_words: offerWords(promotion),
    /* A programme with no end date has no expiry to promise, and an empty placeholder
       would read as "until ." in the subject line — the template's own wording covers
       the open-ended case rather than a fabricated date. */
    expiry_date: formatDate(promotion.endsAt) || 'as long as this programme runs',
    shop_url: opts.shopUrl,
    letter_note: promotion.letterNote?.trim() || DEFAULT_NOTE,
  });

  const rows = list.emails.map((addr) =>
    sql`(${newId(ID.emailIntent)}::text, ${addr}::text)`,
  );

  const res = await db.execute(sql`
    WITH made AS (
      INSERT INTO marketing_email_intents
        (id, kind, promotion_id, dedupe_key, to_email, subject, "text", html, created_at)
      SELECT v.id, 'promotion_letter', ${promotionId},
             'promotion_letter:' || ${promotionId} || ':' || v.addr,
             v.addr, ${rendered.subject}, ${rendered.text}, ${rendered.html}, ${opts.now}
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, addr)
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING 1
    ),
    stamped AS (
      UPDATE marketing_promotions SET notified_at = ${opts.now}
       WHERE id = ${promotionId} AND EXISTS (SELECT 1 FROM made)
      RETURNING id
    )
    SELECT (SELECT count(*)::int FROM made) AS queued,
           (SELECT count(*)::int FROM stamped) AS stamped`);

  const queued = Number(res.rows[0]?.queued ?? 0);
  return {
    queued,
    repeated: list.emails.length - queued,
    members: list.members,
    aimed: list.aimed,
    over: list.over,
    refused: null,
  };
}
