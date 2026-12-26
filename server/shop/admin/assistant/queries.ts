import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../../db/client';
import type { Era } from '../../era';
import { eraScope } from '../../era';
import { SOLD_CHARGED } from '../analytics';
import { SOLD_COLUMNS, readSold, soldCte, soldWhere, type SalesFilter } from '../sold';

type Range = { from: number; to: number };
const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
const CHARGED = sql.raw(SOLD_CHARGED);
const SPENT = sql.raw(`${SOLD_CHARGED} - refunded_total * w`);
/** `product` is part of a name here, where the page's own filter takes a variant id. */
const linesFor = ({ product, ...filter }: SalesFilter): SQL =>
  sql`${soldWhere(filter)} ${product ? sql`AND (title ILIKE ${like(product)} OR lower(sku) = lower(${product}))` : sql``}`;
const n = (v: unknown) => Number(v ?? 0);

/** Every paid order's customer, told apart by email. A sale recorded with no email belongs to nobody. */
export async function customerTotals(db: Db, a: { range: Range; era: Era; product?: string } & SalesFilter) {
  const res = await db.execute(sql`
    WITH ${soldCte(a.range.from, a.range.to, a)},
    per AS (
      SELECT email, count(DISTINCT order_id)::int AS orders, sum(${SPENT}) AS spent
        FROM sold WHERE ${linesFor(a)} GROUP BY email
    ),
    firsts AS (
      SELECT lower(o.email) AS email, min(o.paid_at) AS first_at
        FROM shop_orders o WHERE o.paid_at IS NOT NULL AND ${eraScope('o.paid_at', a.era)} GROUP BY 1
    )
    SELECT count(*) FILTER (WHERE p.email <> '')::int AS customers,
           count(*) FILTER (WHERE p.email <> '' AND f.first_at >= ${a.range.from})::int AS fresh,
           count(*) FILTER (WHERE p.email <> '' AND p.orders > 1)::int AS repeats,
           COALESCE(sum(p.orders) FILTER (WHERE p.email <> ''), 0)::int AS orders,
           COALESCE(round(sum(p.spent) FILTER (WHERE p.email <> '')), 0)::bigint AS spent,
           COALESCE(sum(p.orders) FILTER (WHERE p.email = ''), 0)::int AS nameless,
           (SELECT count(*) FROM firsts WHERE email <> '')::int AS ever
      FROM per p LEFT JOIN firsts f ON f.email = p.email`);
  const r = res.rows[0] ?? {};
  return { customers: n(r.customers), fresh: n(r.fresh), repeats: n(r.repeats), orders: n(r.orders), spent: n(r.spent), nameless: n(r.nameless), ever: n(r.ever) };
}

const CUSTOMER_ORDER = { spent: sql.raw('spent DESC, orders DESC'), orders: sql.raw('orders DESC, spent DESC'), recent: sql.raw('last_at DESC') };

export async function customerList(
  db: Db,
  a: { range: Range; by: keyof typeof CUSTOMER_ORDER; limit: number; search?: string; product?: string } & SalesFilter,
) {
  const res = await db.execute(sql`
    WITH ${soldCte(a.range.from, a.range.to, a)},
    people AS (
      SELECT s.email,
             COALESCE(max(NULLIF(trim(o.shipping_address->>'name'), '')), max(c.display_name)) AS name,
             count(DISTINCT s.order_id)::int AS orders, sum(s.qty)::int AS items,
             round(sum(s.line_total - s.off + (s.add_on_total + s.shipping_total + s.tax_total - s.refunded_total) * s.w))::bigint AS spent,
             max(s.paid_at) AS last_at,
             (array_agg(DISTINCT s.title))[1:6] AS bought
        FROM (SELECT * FROM sold WHERE email <> '' AND ${linesFor(a)}) s
        JOIN shop_orders o ON o.id = s.order_id
        LEFT JOIN shop_customers c ON c.email IS NOT NULL AND lower(c.email) = s.email
       GROUP BY s.email
    )
    SELECT *, count(*) OVER ()::int AS matches FROM people
     ${a.search ? sql`WHERE name ILIKE ${like(a.search)} OR email ILIKE ${like(a.search)}` : sql``}
     ORDER BY ${CUSTOMER_ORDER[a.by]}, email ASC LIMIT ${a.limit}`);
  return {
    matches: n(res.rows[0]?.matches),
    people: res.rows.map((r) => ({
      email: String(r.email),
      name: r.name == null ? null : String(r.name),
      orders: n(r.orders),
      items: n(r.items),
      spent: n(r.spent),
      lastAt: n(r.last_at),
      bought: (r.bought as string[] | null) ?? [],
    })),
  };
}

const LOCAL = `to_timestamp((s.paid_at + 3600000) / 1000.0) AT TIME ZONE 'UTC'`;
const place = (key: string) => `initcap(NULLIF(trim(o.shipping_address->>'${key}'), ''))`;
export const DIMENSIONS = {
  product: 's.title',
  category: 's.cat_name',
  state: place('region'),
  city: place('city'),
  country: `upper(NULLIF(trim(o.shipping_address->>'countryCode'), ''))`,
  source: 's.source',
  sales_channel: 's.sales_channel',
  payment_method: 's.payment_method',
  hour: `to_char(${LOCAL}, 'HH24')`,
  weekday: `to_char(${LOCAL}, 'ID')`,
  week: `to_char(date_trunc('week', ${LOCAL}), 'YYYY-MM-DD')`,
  month: `to_char(${LOCAL}, 'YYYY-MM')`,
} as const;
export type Dimension = keyof typeof DIMENSIONS;

/** Sales grouped by one thing. Item money is exact; delivery and VAT are shared across an order's items. */
export async function breakdown(db: Db, a: { range: Range; by: Dimension; product?: string } & SalesFilter) {
  const res = await db.execute(sql`
    WITH ${soldCte(a.range.from, a.range.to, a)},
    cut AS (
      SELECT s.*, ${sql.raw(DIMENSIONS[a.by])} AS key
        FROM (SELECT * FROM sold WHERE ${linesFor(a)}) s
        JOIN shop_orders o ON o.id = s.order_id
    )
    SELECT ${a.by === 'category' ? sql`lower(key)` : sql`key`} AS grp, max(key) AS key,
           count(DISTINCT order_id)::int AS orders, count(DISTINCT NULLIF(email, ''))::int AS customers,
           COALESCE(round(sum(${CHARGED})), 0)::bigint AS charged, ${SOLD_COLUMNS}
      FROM cut GROUP BY 1`);
  return res.rows.map((r) => ({
    key: r.key == null ? null : String(r.key),
    orders: n(r.orders),
    customers: n(r.customers),
    charged: n(r.charged),
    ...readSold(r),
  }));
}

export async function orderList(db: Db, a: { range: Range; largest: boolean; limit: number; source?: string }) {
  const res = await db.execute(sql`
    SELECT o.id, o.order_number, o.status, o.paid_at, o.grand_total, o.refunded_total,
           COALESCE(NULLIF(trim(o.shipping_address->>'name'), ''), NULLIF(o.email, '')) AS customer,
           (SELECT COALESCE(sum(l.qty), 0) FROM shop_order_lines l WHERE l.order_id = o.id)::int AS items
      FROM shop_orders o
     WHERE o.paid_at >= ${a.range.from} AND o.paid_at < ${a.range.to} ${a.source ? sql`AND o.source = ${a.source}` : sql``}
     ORDER BY ${sql.raw(a.largest ? 'o.grand_total DESC, o.paid_at DESC' : 'o.paid_at DESC')}, o.id ASC
     LIMIT ${a.limit}`);
  return res.rows.map((r) => ({
    number: String(r.order_number),
    status: String(r.status),
    paidAt: n(r.paid_at),
    paid: n(r.grand_total),
    refunded: n(r.refunded_total),
    customer: r.customer == null ? null : String(r.customer),
    items: n(r.items),
  }));
}

/** Shop orders only: a sale recorded by hand is marked sent the moment it is written down. */
export async function sendingSpeed(db: Db, range: Range) {
  const res = await db.execute(sql`
    SELECT count(*) FILTER (WHERE o.fulfilled_at IS NOT NULL)::int AS sent,
           count(*) FILTER (WHERE o.fulfilled_at IS NULL AND o.status = 'paid')::int AS waiting,
           avg(o.fulfilled_at - o.paid_at) FILTER (WHERE o.fulfilled_at >= o.paid_at)::float8 AS average_ms
      FROM shop_orders o
     WHERE o.source = 'online' AND o.paid_at >= ${range.from} AND o.paid_at < ${range.to}`);
  const r = res.rows[0] ?? {};
  return { sent: n(r.sent), waiting: n(r.waiting), averageMs: r.average_ms == null ? null : n(r.average_ms) };
}

export async function stockList(db: Db, a: { range: Range; category?: string | null; search?: string }) {
  const res = await db.execute(sql`
    SELECT v.id, v.sku, p.title, v.option_values, i.on_hand - i.reserved AS available, i.on_hand, v.cost_minor,
           COALESCE((SELECT sum(l.qty) FROM shop_order_lines l JOIN shop_orders o ON o.id = l.order_id
                      WHERE l.variant_id = v.id AND o.paid_at >= ${a.range.from} AND o.paid_at < ${a.range.to}), 0)::int AS sold
      FROM shop_inventory i
      JOIN shop_variants v ON v.id = i.variant_id
      JOIN shop_products p ON p.id = v.product_id
     WHERE p.deleted_at IS NULL
       ${a.category ? sql`AND lower(p.category) = ${a.category}` : sql``}
       ${a.search ? sql`AND (p.title ILIKE ${like(a.search)} OR lower(v.sku) = lower(${a.search}))` : sql``}`);
  return res.rows.map((r) => {
    const options = Object.values((r.option_values ?? {}) as Record<string, string>).filter(Boolean).join(', ');
    return {
      name: options ? `${String(r.title)} (${options})` : String(r.title),
      available: n(r.available),
      onHand: n(r.on_hand),
      cost: r.cost_minor == null ? null : n(r.cost_minor),
      sold: n(r.sold),
    };
  });
}
