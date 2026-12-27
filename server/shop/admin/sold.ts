import { sql, type SQL } from 'drizzle-orm';
import { ANALYTICS_ALL, ANALYTICS_UNCATEGORISED } from './analytics-keys';

export interface SalesFilter {
  category?: string | null;
  product?: string | null;
  source?: 'online' | 'manual' | null;
  /** `with`, `without`, `points`, `other`, or `code:<CODE>`. */
  discount?: string | null;
}

export const sourceWhere = (f: SalesFilter): SQL =>
  f.source ? sql`AND o.source = ${f.source}` : sql``;

/** What came off an order beyond its bulk prices: codes, promotions, points, manual. */
const ORDER_OFF = `GREATEST(o.subtotal + o.add_on_total + o.shipping_total + o.tax_total - o.grand_total, 0)`;

/**
 * Every line sold, with its share (`off`) of the order's discount. A discount that
 * covers only some categories or tags lands only on the lines it reduced; points and
 * hand-typed discounts are spread by value. `w` spreads delivery and tax and sums to
 * one per order.
 */
export function soldCte(from: number, to: number, f: SalesFilter, clock: 'paid' | 'placed' = 'paid'): SQL {
  const at = sql.raw(clock === 'paid' ? 'o.paid_at' : 'o.placed_at');
  return sql`sold AS (
    SELECT z.*, z.code_part + z.rest_part AS off
      FROM (
        SELECT y.*,
               CASE WHEN y.elig_goods > 0 THEN y.code_off * y.elig_total / y.elig_goods
                    ELSE y.code_off * y.w END AS code_part,
               (y.order_off - y.code_off) * y.w AS rest_part
          FROM (
            SELECT x.*,
                   sum(x.elig_total) OVER (PARTITION BY x.order_id) AS elig_goods,
                   CASE WHEN sum(x.line_total) OVER (PARTITION BY x.order_id) <> 0
                        THEN x.line_total::numeric / sum(x.line_total) OVER (PARTITION BY x.order_id)
                        ELSE x.qty::numeric / NULLIF(sum(x.qty) OVER (PARTITION BY x.order_id), 0) END AS w
              FROM (
                SELECT l.id AS line_id, l.order_id, l.variant_id, l.sku, l.title, l.qty, l.line_total,
                       COALESCE(l.unit_cost_minor, v.cost_minor) AS unit_cost,
                       l.unit_cost_minor IS NULL AS cost_is_todays,
                       COALESCE(l.category_name, NULLIF(p.category, '')) AS cat_name,
                       COALESCE(lower(COALESCE(l.category_name, NULLIF(p.category, ''))), ${ANALYTICS_UNCATEGORISED}) AS cat,
                       l.category_name IS NULL AND NULLIF(p.category, '') IS NOT NULL AS cat_is_todays,
                       o.order_number, o.status, o.source, o.sales_channel, o.payment_method,
                       o.paid_at, o.placed_at, lower(o.email) AS email,
                       o.shipping_total, o.shipping_waived, o.tax_total, o.add_on_total, o.refunded_total,
                       o.discount_code, o.redemption_points,
                       ${sql.raw(ORDER_OFF)}::numeric AS order_off,
                       (CASE WHEN o.discount_code IS NULL OR dc.kind = 'free_shipping' THEN 0
                             ELSE LEAST(COALESCE(o.discount_amount_minor, 0), ${sql.raw(ORDER_OFF)}) END)::numeric AS code_off,
                       (CASE WHEN (COALESCE(cardinality(dc.scope_categories), 0) = 0
                                   OR lower(COALESCE(l.category_name, p.category, '')) IN (SELECT lower(s) FROM unnest(dc.scope_categories) s))
                              AND (COALESCE(cardinality(dc.scope_tags), 0) = 0
                                   OR EXISTS (SELECT 1 FROM unnest(dc.scope_tags) s JOIN unnest(p.tags) t ON lower(s) = lower(t)))
                              AND (dc.combo IS NULL OR EXISTS (
                                   SELECT 1 FROM jsonb_array_elements(dc.combo->'parts') part
                                    WHERE (jsonb_array_length(part->'categories') = 0
                                           OR lower(COALESCE(l.category_name, p.category, '')) IN (
                                              SELECT lower(s) FROM jsonb_array_elements_text(part->'categories') s))
                                      AND (jsonb_array_length(part->'tags') = 0
                                           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(part->'tags') s
                                                        JOIN unnest(p.tags) t ON lower(s) = lower(t)))))
                             THEN l.line_total ELSE 0 END)::numeric AS elig_total
                  FROM shop_order_lines l
                  JOIN shop_orders o ON o.id = l.order_id
                  LEFT JOIN shop_variants v ON v.id = l.variant_id
                  LEFT JOIN shop_products p ON p.id = v.product_id
                  LEFT JOIN marketing_discount_codes dc ON dc.code = o.discount_code
                 WHERE ${at} IS NOT NULL AND ${at} >= ${from} AND ${at} < ${to} ${sourceWhere(f)}
              ) x
          ) y
      ) z
  )`;
}

/** A line that got money off, or whose order got free delivery. */
export const DISCOUNTED = sql.raw('(off > 0 OR shipping_waived > 0)');

function discountMatch(key: string): SQL {
  if (key === 'with') return DISCOUNTED;
  if (key === 'without') return sql`NOT ${DISCOUNTED}`;
  if (key === 'points') return sql`(redemption_points IS NOT NULL AND rest_part > 0)`;
  if (key === 'other') return sql`(redemption_points IS NULL AND rest_part > 0)`;
  return sql`(discount_code = ${key.replace(/^code:/, '')} AND (code_part > 0 OR shipping_waived > 0))`;
}

const active = (value?: string | null): value is string => Boolean(value) && value !== ANALYTICS_ALL;

/** True when a filter picks out lines, so order money has to be shared between them. */
export const picksLines = (f: SalesFilter): boolean =>
  active(f.category) || active(f.product) || active(f.discount);

export function soldWhere(f: SalesFilter, skip?: 'category' | 'discount'): SQL {
  const parts: SQL[] = [sql`TRUE`];
  if (skip !== 'category' && active(f.category)) parts.push(sql`cat = ${f.category}`);
  if (active(f.product)) parts.push(sql`variant_id = ${f.product}`);
  if (skip !== 'discount' && active(f.discount)) parts.push(discountMatch(f.discount));
  return sql.join(parts, sql` AND `);
}

/** Units, sales, discounts and cost over `sold`. Cost only counts where it is known. */
export const SOLD_COLUMNS = sql.raw(`
  COALESCE(sum(qty), 0)::int AS units,
  COALESCE(sum(line_total), 0)::bigint AS gross,
  COALESCE(round(sum(off)), 0)::bigint AS discount,
  COALESCE(sum(qty) FILTER (WHERE unit_cost IS NOT NULL), 0)::int AS costed_units,
  COALESCE(sum(line_total) FILTER (WHERE unit_cost IS NOT NULL), 0)::bigint AS costed_gross,
  COALESCE(round(sum(off) FILTER (WHERE unit_cost IS NOT NULL)), 0)::bigint AS costed_discount,
  COALESCE(sum(qty::bigint * unit_cost), 0)::bigint AS cost,
  COALESCE(sum(qty) FILTER (WHERE cost_is_todays AND unit_cost IS NOT NULL), 0)::int AS estimated_units`);

export interface SoldFigures {
  units: number;
  /** Item prices before any discount. */
  gross: number;
  /** What came off, positive. */
  discount: number;
  costedUnits: number;
  costedGross: number;
  costedDiscount: number;
  cost: number;
  estimatedUnits: number;
}

export function readSold(row: Record<string, unknown> = {}): SoldFigures {
  const n = (key: string) => Number(row[key] ?? 0);
  return {
    units: n('units'),
    gross: n('gross'),
    discount: n('discount'),
    costedUnits: n('costed_units'),
    costedGross: n('costed_gross'),
    costedDiscount: n('costed_discount'),
    cost: n('cost'),
    estimatedUnits: n('estimated_units'),
  };
}
