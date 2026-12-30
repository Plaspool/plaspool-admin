import { sql, type SQL } from 'drizzle-orm';
import { toEpochMs } from '../../db/client';
import type { Db } from '../../db/client';
import { encodeCursor, pageLimit, rejectNul, requireCursor } from '../../repo/cursor';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { loadTemplates } from '../../email/system-templates';
import { ID, newId } from '../orders/ids';
import { renderReviewInvite } from '../orders/mailer';
import { readOrder, type OrderStatus } from '../orders/repo/orders';
import { storefrontOrigin } from '../storefront-url';

/**
 * Buyers: one row per folded email address, guest checkouts included. A manual
 * sale recorded with no email belongs to nobody here.
 */

export const BUYER_SORTS = {
  newest: { by: sql.raw('last_order_at'), key: 'lastOrderAt', desc: true },
  oldest: { by: sql.raw('last_order_at'), key: 'lastOrderAt', desc: false },
  orders_high: { by: sql.raw('order_count'), key: 'orderCount', desc: true },
  orders_low: { by: sql.raw('order_count'), key: 'orderCount', desc: false },
  spent_high: { by: sql.raw('total_spent'), key: 'totalSpent', desc: true },
  spent_low: { by: sql.raw('total_spent'), key: 'totalSpent', desc: false },
  name_az: { by: sql.raw('sort_name'), key: 'sortName', desc: false },
  name_za: { by: sql.raw('sort_name'), key: 'sortName', desc: true },
} as const;
export type BuyerSort = keyof typeof BUYER_SORTS;

/** `none`: nothing has reached them yet, so there is nothing to review. */
export type ReviewState = 'left' | 'waiting' | 'none';

/** Days between two review emails to the same person. */
export const REVIEW_NUDGE_DAYS = 7;
const DAY = 86_400_000;

export interface Buyer {
  email: string;
  customerId: string | null;
  displayName: string | null;
  orderCount: number;
  paidCount: number;
  totalSpent: number;
  currency: string;
  lastOrderAt: number;
  lastOrderId: string;
  lastOrderNumber: string;
  lastOrderStatus: OrderStatus;
  reviewCount: number;
  reviewState: ReviewState;
  /** When a review email last went to them. */
  reviewAskedAt: number | null;
}

export interface BuyerQuery {
  cursor?: string;
  limit?: number;
  sort?: BuyerSort;
  query?: string;
  reviews?: ReviewState;
}

export interface BuyerPage {
  items: Buyer[];
  nextCursor: string | null;
}

/** An order the customer has been sent, so its items can be reviewed. */
const SENT = sql.raw(`o.fulfilled_at IS NOT NULL AND o.status IN ('fulfilled', 'partially_refunded')`);

const buyers = (only?: string): SQL => sql`
  grouped AS (
    SELECT lower(o.email) AS email,
           max(c.id) AS customer_id,
           COALESCE(max(NULLIF(trim(c.display_name), '')),
                    (array_agg(NULLIF(trim(o.shipping_address->>'name'), '') ORDER BY o.placed_at DESC)
                      FILTER (WHERE NULLIF(trim(o.shipping_address->>'name'), '') IS NOT NULL))[1]) AS display_name,
           count(*)::int AS order_count,
           count(o.paid_at)::int AS paid_count,
           COALESCE(sum(o.grand_total - o.refunded_total)
                    FILTER (WHERE o.paid_at IS NOT NULL), 0)::bigint AS total_spent,
           max(o.placed_at) AS last_order_at,
           (array_agg(o.id           ORDER BY o.placed_at DESC, o.id ASC))[1] AS last_order_id,
           (array_agg(o.order_number ORDER BY o.placed_at DESC, o.id ASC))[1] AS last_order_number,
           (array_agg(o.status       ORDER BY o.placed_at DESC, o.id ASC))[1] AS last_order_status,
           (array_agg(o.currency     ORDER BY o.placed_at DESC, o.id ASC))[1] AS currency,
           bool_or(${SENT}) AS was_sent
      FROM shop_orders o
      LEFT JOIN shop_customers c ON c.email IS NOT NULL AND lower(c.email) = lower(o.email)
     WHERE o.email <> '' ${only === undefined ? sql`` : sql`AND lower(o.email) = ${only}`}
     GROUP BY lower(o.email)
  ), wrote AS (
    SELECT g.email, count(DISTINCT r.id)::int AS review_count
      FROM grouped g
      JOIN shop_reviews r ON lower(r.author_email) = g.email OR r.customer_id = g.customer_id
     GROUP BY g.email
  ), buyers AS (
    SELECT g.*, lower(COALESCE(g.display_name, g.email)) AS sort_name,
           COALESCE(w.review_count, 0) AS review_count,
           CASE WHEN w.review_count > 0 THEN 'left' WHEN g.was_sent THEN 'waiting' ELSE 'none' END AS review_state
      FROM grouped g LEFT JOIN wrote w ON w.email = g.email
  )`;

const ASKED_AT = sql.raw(`(SELECT max(m.created_at) FROM shop_order_email_intents m
  WHERE m.kind = 'review_invite' AND lower(m.to_email) = b.email)`);

function rowToBuyer(row: Record<string, unknown>): Buyer {
  return {
    email: String(row.email),
    customerId: row.customer_id == null ? null : String(row.customer_id),
    displayName: row.display_name == null ? null : String(row.display_name),
    orderCount: Number(row.order_count),
    paidCount: Number(row.paid_count),
    totalSpent: Number(row.total_spent),
    currency: String(row.currency),
    lastOrderAt: toEpochMs(row.last_order_at),
    lastOrderId: String(row.last_order_id),
    lastOrderNumber: String(row.last_order_number),
    lastOrderStatus: row.last_order_status as OrderStatus,
    reviewCount: Number(row.review_count),
    reviewState: row.review_state as ReviewState,
    reviewAskedAt: row.asked_at == null ? null : toEpochMs(row.asked_at),
  };
}

export async function listBuyers(db: Db, q: BuyerQuery): Promise<BuyerPage> {
  const size = pageLimit(q.limit);
  const name = q.sort ?? 'newest';
  const sort = BUYER_SORTS[name];
  const cursorKey = `buyer_${name}`;
  const where: SQL[] = [];

  if (q.cursor !== undefined) {
    const cursor = requireCursor(q.cursor, cursorKey);
    if (cursor.sortValues.length !== 1) throw new BadRequestError('cursor');
    const raw = cursor.sortValues[0];
    const at = sort.key === 'sortName' ? rejectNul(String(raw), 'cursor') : Number(raw);
    if (typeof at === 'number' && !Number.isFinite(at)) throw new BadRequestError('cursor');
    const email = rejectNul(cursor.id, 'cursor');
    where.push(sql`(${sort.by} ${sql.raw(sort.desc ? '<' : '>')} ${at}
                    OR (${sort.by} = ${at} AND email > ${email}))`);
  }
  const needle = q.query === undefined ? '' : rejectNul(q.query, 'query').trim().toLowerCase();
  if (needle !== '') {
    where.push(sql`(strpos(email, ${needle}) > 0
                    OR strpos(sort_name, ${needle}) > 0
                    OR EXISTS (SELECT 1 FROM shop_orders o
                                WHERE lower(o.email) = b.email
                                  AND strpos(lower(o.order_number), ${needle}) > 0))`);
  }
  if (q.reviews) where.push(sql`review_state = ${q.reviews}`);

  const res = await db.execute(sql`
    WITH ${buyers()}
    SELECT b.*, ${ASKED_AT} AS asked_at
      FROM buyers b
     ${where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
     ORDER BY ${sort.by} ${sql.raw(sort.desc ? 'DESC' : 'ASC')}, email ASC
     LIMIT ${size + 1}`);

  const page = res.rows.slice(0, size);
  const last = page[page.length - 1];
  const items = page.map(rowToBuyer);
  const value =
    last === undefined
      ? 0
      : sort.key === 'sortName'
        ? String(last.sort_name)
        : items[items.length - 1]![sort.key];
  return {
    items,
    nextCursor:
      res.rows.length > size && last ? encodeCursor(cursorKey, [value], String(last.email)) : null,
  };
}

export interface BuyerProfile {
  buyer: Buyer & { phone: string | null; city: string | null; region: string | null; firstOrderAt: number };
  /** The newest 50. */
  orders: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    placedAt: number;
    grandTotal: number;
    currency: string;
    lines: { title: string; options: string; qty: number; lineTotal: number; imageId: string | null }[];
  }[];
  reviews: {
    id: string;
    productSlug: string;
    productTitle: string | null;
    rating: number;
    body: string;
    status: string;
    createdAt: number;
  }[];
}

const fold = (email: string): string => rejectNul(email, 'email').trim().toLowerCase();

export async function buyerProfile(db: Db, rawEmail: string): Promise<BuyerProfile> {
  const email = fold(rawEmail);
  const found = await db.execute(sql`
    WITH ${buyers(email)}
    SELECT b.*, ${ASKED_AT} AS asked_at FROM buyers b`);
  const row = found.rows[0];
  if (!row) throw new NotFoundError(email);
  const buyer = rowToBuyer(row);

  const [orders, contact, reviews] = await Promise.all([
    db.execute(sql`
      SELECT o.id, o.order_number, o.status, o.placed_at, o.grand_total, o.currency,
             COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'title', l.title, 'options', l.option_values, 'qty', l.qty,
                'lineTotal', l.line_total, 'imageId', l.image_id) ORDER BY l.line_no)
                FROM shop_order_lines l WHERE l.order_id = o.id), '[]'::jsonb) AS lines
        FROM shop_orders o
       WHERE lower(o.email) = ${email}
       ORDER BY o.placed_at DESC, o.id
       LIMIT 50`),
    db.execute(sql`
      SELECT min(placed_at) OVER () AS first_at,
             NULLIF(trim(shipping_address->>'phone'), '') AS phone,
             NULLIF(trim(shipping_address->>'city'), '') AS city,
             NULLIF(trim(shipping_address->>'region'), '') AS region
        FROM shop_orders
       WHERE lower(email) = ${email}
       ORDER BY placed_at DESC
       LIMIT 1`),
    db.execute(sql`
      SELECT r.id, r.product_slug, r.rating, r.body, r.status, r.created_at,
             (SELECT p.title FROM shop_products p
               WHERE p.slug = r.product_slug ORDER BY p.created_at DESC LIMIT 1) AS product_title
        FROM shop_reviews r
       WHERE lower(r.author_email) = ${email} OR r.customer_id = ${buyer.customerId}::text
       ORDER BY r.created_at DESC
       LIMIT 50`),
  ]);
  const c = contact.rows[0] ?? {};
  const text = (v: unknown) => (v == null ? null : String(v));

  return {
    buyer: {
      ...buyer,
      phone: text(c.phone),
      city: text(c.city),
      region: text(c.region),
      firstOrderAt: toEpochMs(c.first_at),
    },
    orders: orders.rows.map((o) => ({
      id: String(o.id),
      orderNumber: String(o.order_number),
      status: o.status as OrderStatus,
      placedAt: toEpochMs(o.placed_at),
      grandTotal: Number(o.grand_total),
      currency: String(o.currency),
      lines: (
        (typeof o.lines === 'string' ? JSON.parse(o.lines) : o.lines) as Record<string, unknown>[]
      ).map((l) => ({
        title: String(l.title),
        options: Object.values((l.options ?? {}) as Record<string, string>).filter(Boolean).join(' · '),
        qty: Number(l.qty),
        lineTotal: Number(l.lineTotal),
        imageId: text(l.imageId),
      })),
    })),
    reviews: reviews.rows.map((r) => ({
      id: String(r.id),
      productSlug: String(r.product_slug),
      productTitle: text(r.product_title),
      rating: Number(r.rating),
      body: String(r.body),
      status: String(r.status),
      createdAt: toEpochMs(r.created_at),
    })),
  };
}

export type NudgeResult =
  | { sent: true; orderNumber: string; askedAt: number }
  | { sent: false; reason: 'already_reviewed' | 'nothing_sent' | 'asked_recently'; askedAt: number | null };

/** The same email a delivery sends, for the newest order they have been sent. */
export async function nudgeForReview(db: Db, rawEmail: string, now = Date.now()): Promise<NudgeResult> {
  const email = fold(rawEmail);
  const found = await db.execute(sql`
    WITH ${buyers(email)}
    SELECT b.*, ${ASKED_AT} AS asked_at,
           (SELECT o.id FROM shop_orders o WHERE lower(o.email) = b.email AND ${SENT}
             ORDER BY o.fulfilled_at DESC LIMIT 1) AS order_id
      FROM buyers b`);
  const row = found.rows[0];
  if (!row) throw new NotFoundError(email);
  const { reviewState, reviewAskedAt } = rowToBuyer(row);
  if (reviewState === 'left') return { sent: false, reason: 'already_reviewed', askedAt: reviewAskedAt };
  if (reviewState === 'none') return { sent: false, reason: 'nothing_sent', askedAt: reviewAskedAt };
  if (reviewAskedAt !== null && now - reviewAskedAt < REVIEW_NUDGE_DAYS * DAY) {
    return { sent: false, reason: 'asked_recently', askedAt: reviewAskedAt };
  }

  const read = await readOrder(db, String(row.order_id));
  if (!read) throw new NotFoundError(String(row.order_id));
  const { order, lines } = read;
  const origin = storefrontOrigin();
  const mail = renderReviewInvite(
    {
      orderNumber: order.orderNumber,
      email: order.email,
      currency: order.currency,
      grandTotal: order.grandTotal,
      placedAt: order.placedAt,
      lines: lines.map(({ title, sku, qty, lineTotal, imageId }) => ({ title, sku, qty, lineTotal, imageId })),
    },
    origin ? { origin } : null,
    await loadTemplates(db),
  );
  /* Keyed on the previous ask, so two people pressing at once send one email. */
  const wrote = await db.execute(sql`
    INSERT INTO shop_order_email_intents
      (id, order_id, kind, to_email, subject, body, html, created_at, dedupe_key)
    VALUES (${newId(ID.emailIntent)}, ${order.id}, 'review_invite', ${order.email},
            ${mail.subject}, ${mail.body}, ${mail.html ?? null}::text, ${now},
            ${`review_nudge:${email}:${reviewAskedAt ?? 0}`})
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING 1`);
  return wrote.rows.length > 0
    ? { sent: true, orderNumber: order.orderNumber, askedAt: now }
    : { sent: false, reason: 'asked_recently', askedAt: now };
}
