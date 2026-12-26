import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import type { Era } from '../era';
import { analyticsWindow, discountName, discountParts, type AnalyticsDiscountSide, type AnalyticsProductRow } from './analytics';
import { DISCOUNTED, SOLD_COLUMNS, readSold, soldCte, soldWhere, type SalesFilter } from './sold';

type Scope = { now: number; days: number; era: Era } & SalesFilter;

export interface DiscountRow extends AnalyticsDiscountSide {
  key: string;
  name: string;
  code: string | null;
  kind: 'percent' | 'fixed_amount' | 'free_shipping' | null;
  percentBps: number | null;
  customers: number;
  /** What this discount alone took off the items. */
  given: number;
  deliveryWaived: number;
  lastUsedAt: number;
}

export async function discountAnalytics(db: Db, a: Scope) {
  const { from, to } = analyticsWindow(a);
  const sold = soldCte(from, to, a);
  const where = soldWhere(a);
  const [rows, products, days] = await Promise.all([
    db.execute(sql`
      WITH ${sold}, used AS (${discountParts(where)})
      SELECT u.*, dc.code, dc.kind, dc.percent_bps, mp.name AS promotion
        FROM (
          SELECT key, count(DISTINCT order_id)::int AS orders, count(DISTINCT email)::int AS customers,
                 round(sum(part))::bigint AS given,
                 COALESCE(round(sum(shipping_waived * w) FILTER (WHERE key LIKE 'code:%')), 0)::bigint AS waived,
                 max(paid_at) AS last_used, ${SOLD_COLUMNS}
            FROM used GROUP BY key
        ) u
        LEFT JOIN marketing_discount_codes dc ON u.key = 'code:' || dc.code
        LEFT JOIN marketing_promotions mp ON mp.id = dc.promotion_id
       ORDER BY u.given + u.waived DESC, u.key ASC`),
    db.execute(sql`
      WITH ${sold}
      SELECT variant_id, sku, max(title) AS title, ${SOLD_COLUMNS}
        FROM sold WHERE off > 0 AND ${where}
       GROUP BY variant_id, sku ORDER BY discount DESC, sku ASC LIMIT 50`),
    db.execute(sql`
      WITH ${sold}
      SELECT to_char(to_timestamp((paid_at + 3600000) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
             COALESCE(round(sum(off)), 0)::bigint AS discount,
             count(DISTINCT order_id)::int AS orders
        FROM sold WHERE ${DISCOUNTED} AND ${where} GROUP BY 1 ORDER BY 1`),
  ]);
  return {
    generatedAt: a.now,
    days: a.days,
    discounts: rows.rows.map((r): DiscountRow => ({
      key: String(r.key),
      name: discountName(String(r.key), r.promotion),
      code: r.code == null ? null : String(r.code),
      kind: (r.kind as DiscountRow['kind']) ?? null,
      percentBps: r.percent_bps == null ? null : Number(r.percent_bps),
      orders: Number(r.orders),
      customers: Number(r.customers),
      given: Number(r.given),
      deliveryWaived: Number(r.waived),
      lastUsedAt: Number(r.last_used),
      ...readSold(r),
    })),
    products: products.rows.map((r): AnalyticsProductRow => ({
      variantId: String(r.variant_id),
      sku: String(r.sku),
      title: String(r.title),
      ...readSold(r),
    })),
    byDay: days.rows.map((r) => ({ day: String(r.day), discount: Number(r.discount), orders: Number(r.orders) })),
  };
}

/** The latest sales behind the figures, one row per item on an order. */
export async function recentSales(db: Db, a: Scope) {
  const { from, to } = analyticsWindow(a);
  const res = await db.execute(sql`
    WITH ${soldCte(from, to, a)}
    SELECT s.*, mp.name AS promotion
      FROM (SELECT * FROM sold WHERE ${soldWhere(a)} ORDER BY paid_at DESC, line_id ASC LIMIT 50) s
      LEFT JOIN marketing_discount_codes dc ON dc.code = s.discount_code
      LEFT JOIN marketing_promotions mp ON mp.id = dc.promotion_id
     ORDER BY s.paid_at DESC, s.line_id ASC`);
  return {
    sales: res.rows.map((r) => {
      const names: string[] = [];
      if (r.discount_code != null && (Number(r.code_part) > 0 || Number(r.shipping_waived) > 0)) {
        names.push(discountName(`code:${String(r.discount_code)}`, r.promotion));
      }
      if (Number(r.rest_part) > 0) names.push(discountName(r.redemption_points == null ? 'other' : 'points', null));
      const off = Math.round(Number(r.off ?? 0));
      const cost = r.unit_cost == null ? null : Number(r.unit_cost) * Number(r.qty);
      return {
        id: String(r.line_id),
        orderId: String(r.order_id),
        orderNumber: String(r.order_number),
        title: String(r.title),
        paidAt: Number(r.paid_at),
        qty: Number(r.qty),
        gross: Number(r.line_total),
        discount: off,
        discountNames: names,
        profit: cost === null ? null : Number(r.line_total) - off - cost,
      };
    }),
  };
}
