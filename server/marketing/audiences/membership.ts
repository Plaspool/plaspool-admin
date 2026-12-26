import { sql } from 'drizzle-orm';
import { MAX_QUERY_LENGTH } from '../ledger/repo';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import type { AudienceKind } from '../schema';
import type { AudienceReach } from '../../../shared/marketing/launch';

export interface AudienceViewer {
  /** NULLABLE, because that is what a checkout has: an aimed programme has to be judged
   *  for a guest who typed an email and has no account, and for a signed-in shopper whose
   *  cart predates the contact step. The rules that genuinely need a session refuse a null
   *  account on their own; the caller should not have to pre-decide which bucket it is
   *  asking about. */
  readonly customerId: string | null;
  readonly email: string | null;
}

export function viewerOf(
  customer: { id: string; email: string | null } | null,
): AudienceViewer | null {
  return customer === null ? null : { customerId: customer.id, email: customer.email };
}

const TRIM_CODES = [32, 9, 13, 10, 160] as const;

const TRIM_SET = TRIM_CODES.map((code) => `chr(${code})`).join(' || ');
const TRIM_RE = ((set) => new RegExp(`^[${set}]+|[${set}]+$`, 'g'))(
  TRIM_CODES.map((code) => String.fromCharCode(code)).join(''),
);

const ORDER_ADDRESS = sql.raw(`lower(btrim(o.email, ${TRIM_SET}))`);
const BASKET_ADDRESS = sql.raw(`lower(btrim(k.email, ${TRIM_SET}))`);

/** The same fold as those two, for the set query's other columns. One spelling of
 *  "what an address looks like when it is compared" is the whole reason
 *  `email_subscribers.email` has a CHECK that it is already lower-cased. */
const FOLD = (column: string) => sql.raw(`lower(btrim(${column}, ${TRIM_SET}))`);

/**
 * The standing opt-out, as a fragment over any folded-address expression.
 *
 * EXPORTED BECAUSE EVERY RECIPIENT QUERY IN THIS SUBSYSTEM OWES THE SAME ANSWER. A
 * campaign letter and a newsletter that disagree about who has unsubscribed is not a
 * difference of opinion — it is the person who clicked "unsubscribe" and hears from the
 * shop anyway, which is the one mail failure a school newsletter also happens to be
 * arguing about. `email_subscribers.email` is unique and stored lower-cased, so a plain
 * equality against a folded address is the whole join.
 */
export function notUnsubscribed(addr: SQL): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM email_subscribers s
                          WHERE s.email = (${addr}) AND s.unsubscribed_at IS NOT NULL)`;
}

/** NAMED ONCE because two readers have to agree on it: the per-viewer test below and
 *  the set query at the foot of this file. A refund that stops counting as a purchase
 *  cannot be decided twice. */
const ORDERED = sql`o.status IN ('paid', 'fulfilled', 'partially_refunded')`;
const OPEN_BASKET = sql`k.status = 'open' AND l.qty > 0`;

function foldOrNull(value: string | null): string | null {
  if (value === null) return null;
  const folded = value.trim().toLowerCase();
  if (folded === '' || folded.length > MAX_QUERY_LENGTH) return null;
  return folded;
}

function foldToColumn(value: string): string {
  return value.replace(TRIM_RE, '').toLowerCase();
}

/**
 * THE ONE DEFINITION OF "is this person inside the bucket named by `audienceId`".
 *
 * ════════════════════════════════════════════════════════════════════════════
 * EXPORTED AS SQL AND NOT AS A BOOLEAN, and that shape is the whole point. A caller
 * that already has rows in front of it — the checkout's promotion read, which must
 * ask this of every aimed programme in one statement — can drop the fragment into
 * its own WHERE. A caller with one bucket to test calls `inAudience` below, which is
 * this same expression with a SELECT around it. Two implementations of who counts
 * would be two truths about who sees a campaign, which is how an educator-only offer
 * ends up priced for everybody.
 *
 * IT IS AN EXISTS OVER THE ROW, NOT A READ OF IT. The alias `a` is internal to the
 * subquery, so the caller's own table names cannot collide with it and the fragment
 * can appear more than once in one statement.
 *
 * BEHAVIOUR RULES ARE LIVE, NEVER SNAPSHOT. `marketing_audience_members` is the only
 * stored half of this; every other kind is judged against the shop's tables at the
 * instant of asking, so a customer who pays today is in `has_ordered` on the next
 * request without anybody reconciling a list. That is what makes an aimed programme
 * need no maintenance, and it is also why `has_basket_not_ordered` can only be
 * answered here and never by a member count on the admin's bucket screen.
 *
 * AN ADDRESS IS ENOUGH FOR THE ADDRESS-RULED KINDS. `has_ordered` and `has_basket`
 * both match on account OR on the address carried by the order or the basket, because
 * a guest who has paid before is a returning customer to the shop even when no session
 * resolves them — and the bucket's own help text has always promised exactly this
 * ("matched by account, or by an address that already appears on one"). The rules that
 * genuinely need a session (`signed_in`, `signed_in_not_educator`) still refuse an
 * address alone, because "signed in" is not a claim an email can make.
 * ════════════════════════════════════════════════════════════════════════════
 */
export function audienceMatch(audienceId: SQL, viewer: AudienceViewer | null): SQL {
  const id = viewer?.customerId ?? null;
  const raw = viewer?.email ?? null;
  const email = foldOrNull(raw);
  const address = raw === null || email === null ? null : foldToColumn(raw);

  const signedIn = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_customers c WHERE c.id = ${id})`;

  const notEducator = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_customers c
                   WHERE c.id = ${id} AND c.is_educator = FALSE)`;

  const subscribed = email === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM email_subscribers s
                   WHERE s.email = ${email} AND s.unsubscribed_at IS NULL)`;

  const notSubscribed = email === null
    ? sql`false`
    : sql`NOT EXISTS (SELECT 1 FROM email_subscribers s
                       WHERE s.email = ${email} AND s.unsubscribed_at IS NULL)`;

  /* The open basket, by account or by the address typed at the contact step. A guest
     who has filled a basket and left is the person this rule exists to reach, and
     `shop_carts.email` is the only thing that names them. */
  const hasBasket =
    id === null && address === null
      ? sql`false`
      : sql`EXISTS (SELECT 1 FROM shop_carts k
                      JOIN shop_cart_lines l ON l.cart_id = k.id
                     WHERE ${OPEN_BASKET}
                       AND (${id === null ? sql`false` : sql`k.customer_id = ${id}`}
                            OR ${address === null ? sql`false` : sql`${BASKET_ADDRESS} = ${address}`}))`;

  const hasOrdered =
    id === null && address === null
      ? sql`false`
      : sql`EXISTS (SELECT 1 FROM shop_orders o
                     WHERE ${ORDERED}
                       AND (${id === null ? sql`false` : sql`o.customer_id = ${id}`}
                            OR ${address === null ? sql`false` : sql`${ORDER_ADDRESS} = ${address}`}))`;

  const member = email === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM marketing_audience_members m
                   WHERE m.audience_id = a.id AND m.email = ${email})`;

  return sql`EXISTS (
    SELECT 1
      FROM marketing_audiences a
     WHERE a.id = ${audienceId}
       AND (
                a.kind = 'everyone'
             OR (a.kind = 'signed_in'              AND ${signedIn})
             OR (a.kind = 'signed_in_not_educator' AND ${notEducator})
             OR (a.kind = 'subscribed'             AND ${subscribed})
             OR (a.kind = 'not_subscribed'         AND ${notSubscribed})
             OR (a.kind = 'has_basket'             AND ${hasBasket})
             OR (a.kind = 'has_ordered'            AND ${hasOrdered})
             OR (a.kind = 'has_basket_not_ordered' AND ${hasBasket} AND NOT ${hasOrdered})
             OR ${member}
           )
   )`;
}

/** One bucket, one person, yes or no — `audienceMatch` with a SELECT around it. */
export async function inAudience(
  db: Db,
  audienceId: string,
  viewer: AudienceViewer | null,
): Promise<boolean> {
  const res = await db.execute(sql`SELECT 1 WHERE ${audienceMatch(sql`${audienceId}`, viewer)}`);
  return res.rows.length > 0;
}

/**
 * The eight kinds as SETS, keyed by the union so a ninth kind is a compile error here
 * in the same way `KIND_COPY` makes one in the admin UI.
 *
 * EACH BRANCH IS ONE COLUMN, `addr`, so the caller can `UNION` the bucket's named
 * members onto it without reparenthesising anything: membership is an OR outside the
 * kind switch in `audienceMatch` too, which is what lets a hand-typed list work for a
 * behavioural bucket.
 */
const RULES: Record<AudienceKind, SQL> = {
  /* "Everyone" as a letter means every address the shop has ever been given leave to
     write to, and the outer query still removes anyone who opted out afterwards. */
  everyone: sql`
    SELECT ${FOLD('c.email')} AS addr FROM shop_customers c
     WHERE c.email IS NOT NULL
    UNION
    SELECT ${FOLD('o.email')} FROM shop_orders o WHERE o.email IS NOT NULL
    UNION
    SELECT ${FOLD('k.email')} FROM shop_carts k WHERE k.email IS NOT NULL
    UNION
    SELECT s.email FROM email_subscribers s`,
  signed_in: sql`
    SELECT ${FOLD('c.email')} AS addr FROM shop_customers c
     WHERE c.email IS NOT NULL`,
  signed_in_not_educator: sql`
    SELECT ${FOLD('c.email')} AS addr FROM shop_customers c
     WHERE c.email IS NOT NULL AND c.is_educator = FALSE`,
  subscribed: sql`
    SELECT s.email AS addr FROM email_subscribers s
     WHERE s.unsubscribed_at IS NULL`,
  not_subscribed: sql`
    SELECT addr FROM (
      SELECT ${FOLD('c.email')} AS addr FROM shop_customers c WHERE c.email IS NOT NULL
      UNION
      SELECT ${FOLD('o.email')} FROM shop_orders o WHERE o.email IS NOT NULL
      UNION
      SELECT ${FOLD('k.email')} FROM shop_carts k WHERE k.email IS NOT NULL
    ) n
     WHERE NOT EXISTS (SELECT 1 FROM email_subscribers s
                        WHERE s.email = n.addr AND s.unsubscribed_at IS NULL)`,
  has_basket: sql`
    SELECT ${FOLD('k.email')} AS addr FROM shop_carts k
      JOIN shop_cart_lines l ON l.cart_id = k.id
     WHERE ${OPEN_BASKET} AND k.email IS NOT NULL
    UNION
    SELECT ${FOLD('c.email')} FROM shop_customers c
     WHERE c.email IS NOT NULL
       AND EXISTS (SELECT 1 FROM shop_carts k
                     JOIN shop_cart_lines l ON l.cart_id = k.id
                    WHERE k.customer_id = c.id AND ${OPEN_BASKET})`,
  has_ordered: sql`
    SELECT ${FOLD('o.email')} AS addr FROM shop_orders o
     WHERE ${ORDERED} AND o.email IS NOT NULL
    UNION
    SELECT ${FOLD('c.email')} FROM shop_customers c
     WHERE c.email IS NOT NULL
       AND EXISTS (SELECT 1 FROM shop_orders o
                    WHERE o.customer_id = c.id AND ${ORDERED})`,
  /* The basket that never converted, which is the one bucket worth a letter and the
     only one that needs a subtraction: an address that has since ordered has already
     taken the offer, and writing to it about a first purchase would be wrong. */
  has_basket_not_ordered: sql`
    SELECT addr FROM (
      SELECT ${FOLD('k.email')} AS addr FROM shop_carts k
        JOIN shop_cart_lines l ON l.cart_id = k.id
       WHERE ${OPEN_BASKET} AND k.email IS NOT NULL
      UNION
      SELECT ${FOLD('c.email')} FROM shop_customers c
       WHERE c.email IS NOT NULL
         AND EXISTS (SELECT 1 FROM shop_carts k
                       JOIN shop_cart_lines l ON l.cart_id = k.id
                      WHERE k.customer_id = c.id AND ${OPEN_BASKET})
    ) b
     WHERE NOT EXISTS (SELECT 1 FROM shop_orders o
                        WHERE ${ORDERED}
                          AND (${FOLD('o.email')} = b.addr
                               OR EXISTS (SELECT 1 FROM shop_customers c
                                           WHERE c.id = o.customer_id
                                             AND ${FOLD('c.email')} = b.addr)))`,
};

/**
 * The same definition, asked as a SET: the addresses inside one bucket.
 *
 * ════════════════════════════════════════════════════════════════════════
 * THIS FILE OWNS BOTH HALVES, and that is the reason a campaign letter lives
 * twelve files away rather than growing its own recipient query. `audienceMatch`
 * answers "is this shopper covered" for the checkout and the banner bar; a letter
 * needs "who is covered". Two spellings of the eight rules would mean a customer
 * could see a popup announcing an offer and never receive it, or receive a letter
 * for a bucket the popup said they were outside — and neither disagreement is
 * visible to anybody until a support conversation quotes both.
 *
 * THE RULES STAY LIVE. Every branch below reads the shop's tables at the instant of
 * the question, so the letter list is the same truth the storefront renders rather
 * than a snapshot somebody has to reconcile.
 *
 * ONE ADDRESS IS ENOUGH, which is the point of the order and basket branches: a
 * guest who has paid before but never made an account is a returning customer to a
 * campaign, and `shop_orders.email` is the only thing that names them. This is
 * precisely the widening `AudienceViewer.customerId` was made nullable for.
 *
 * THE GAP, STATED RATHER THAN HIDDEN. `audienceMatch` also admits a signed-in
 * customer whose ORDER carries a different address; the reverse is not true here —
 * a customer row is only reported when the shop has a written address for them, and
 * there is nothing to mail otherwise. The disagreement is one-directional on
 * purpose: under-mailing an account is recoverable by that person visiting the
 * storefront, where the banner still shows, while mailing an address the shop
 * invented is not.
 *
 * SUPPRESSION IS NOT OPTIONAL. Every result excludes an address that has
 * unsubscribed, INCLUDING the bucket's own named members — an operator's list is not
 * a stronger claim than a reader's opt-out. `not_subscribed` additionally excludes
 * addresses still on the list, because for that bucket "on the list" is the whole
 * reason it is refused.
 * ════════════════════════════════════════════════════════════════════════
 */
/** How many people each rule, and each saved audience, reaches right now. */
export async function audienceReach(db: Db): Promise<AudienceReach> {
  const kinds = Object.keys(RULES) as AudienceKind[];
  const counted = await db.execute(sql`
    SELECT ${sql.join(
      kinds.map(
        (kind) =>
          sql`(SELECT count(DISTINCT t.addr)::int FROM ( ${RULES[kind]} ) t
                WHERE t.addr IS NOT NULL AND t.addr <> '') AS ${sql.raw(kind)}`,
      ),
      sql`, `,
    )}`);
  const byKind = Object.fromEntries(kinds.map((kind) => [kind, Number(counted.rows[0]?.[kind] ?? 0)]));

  const saved = await db.execute(sql`
    SELECT a.id, a.kind, EXISTS (SELECT 1 FROM marketing_audience_members m
                                  WHERE m.audience_id = a.id) AS extra
      FROM marketing_audiences a`);
  const audiences = Object.fromEntries(
    await Promise.all(
      saved.rows.map(async (row): Promise<[string, number]> => {
        const id = String(row.id);
        const kind = row.kind as AudienceKind;
        const base = byKind[kind] ?? 0;
        if (!row.extra) return [id, base];
        const added = await db.execute(sql`
          SELECT count(*)::int AS n FROM marketing_audience_members m
           WHERE m.audience_id = ${id}
             AND NOT EXISTS (SELECT 1 FROM ( ${RULES[kind]} ) t WHERE t.addr = m.email)`);
        return [id, base + Number(added.rows[0]?.n ?? 0)];
      }),
    ),
  );
  return { kinds: byKind, audiences };
}

/** The audience and the approved members of one promotion, each person once. */
export async function promotionReach(db: Db, promotionId: string): Promise<number> {
  const head = await db.execute(sql`
    SELECT a.id, a.kind FROM marketing_promotions p
      LEFT JOIN marketing_audiences a ON a.id = p.audience_id
     WHERE p.id = ${promotionId}`);
  const kind = head.rows[0]?.kind as AudienceKind | null | undefined;
  const res = await db.execute(sql`
    SELECT count(DISTINCT t.addr)::int AS n FROM (
      SELECT g.customer_email AS addr FROM marketing_promotion_grants g
       WHERE g.promotion_id = ${promotionId} AND g.status = 'approved'
      ${kind ? sql`UNION SELECT r.addr FROM ( ${RULES[kind]} ) r
                   UNION SELECT m.email FROM marketing_audience_members m
                          WHERE m.audience_id = ${String(head.rows[0]?.id)}` : sql``}
    ) t WHERE t.addr IS NOT NULL AND t.addr <> ''`);
  return Number(res.rows[0]?.n ?? 0);
}

export async function audienceEmails(
  db: Db,
  audienceId: string,
  limit: number,
): Promise<string[]> {
  const head = await db.execute(sql`SELECT kind FROM marketing_audiences WHERE id = ${audienceId}`);
  const kind = head.rows[0]?.kind as AudienceKind | undefined;
  /* A bucket that has been deleted has no rules left to apply. Its members are gone
     with it (the delete prunes them), so the honest answer is the empty list — the
     caller still mails its approved grant holders. */
  if (kind === undefined) return [];

  const res = await db.execute(sql`
    SELECT t.addr
      FROM ( ${RULES[kind]}
             UNION
             SELECT ${FOLD('m.email')} AS addr
               FROM marketing_audience_members m
              WHERE m.audience_id = ${audienceId}
           ) t
     WHERE t.addr IS NOT NULL AND t.addr <> ''
       AND ${notUnsubscribed(sql`t.addr`)}
     ORDER BY t.addr
     LIMIT ${limit}`);
  return res.rows.map((row) => String(row.addr));
}
