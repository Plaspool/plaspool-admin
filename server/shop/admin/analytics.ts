import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { eraBounds, type Era } from '../era';
import {
  DISCOUNTED, SOLD_COLUMNS, picksLines, readSold, soldCte, soldWhere, sourceWhere,
  type SalesFilter, type SoldFigures,
} from './sold';
import { ANALYTICS_ALL, ANALYTICS_UNCATEGORISED } from './analytics-keys';

export { ANALYTICS_ALL, ANALYTICS_UNCATEGORISED };

/**
 * SERVER-SIDE ANALYTICS (owner's 2026-08-31 batch) — the aggregates the v2
 * Analytics screen used to fake by paging `GET /admin/orders` client-side
 * (its own header carried the TODO this file closes: "real server-side
 * aggregates, a date-range picker — backend work").
 *
 * FOUR STATEMENTS, ONE INSTANT. Like `shopStats`, `now` is read once by the
 * route and every window is measured from it; `generatedAt` echoes it so a
 * reader can reconstruct each boundary from the body alone.
 *
 * DAYS ARE WAT, BY FIXED OFFSET. Charts bucket by calendar day, and a
 * calendar needs a timezone; the store is Nigerian and West Africa Time has
 * been UTC+1 without daylight saving since 1919, so the bucket is
 * `paid_at + 1h`, formatted as a UTC date. A named-zone conversion
 * (AT TIME ZONE 'Africa/Lagos') would say the same thing while betting every
 * test run on the WASM build shipping a full tz database — the fixed offset
 * is the same answer with no bet. If the store ever moves timezones, this
 * constant is the whole migration.
 *
 * MEASURED OVER paid_at, exactly as `shopStats.revenue` is (money that never
 * arrived is not revenue).
 *
 * SALES ARE ITEM PRICES, AND THE REST IS NAMED SEPARATELY (owner, 2026-09-06).
 * The screen used to print `grand_total - refunded_total` under "Sales", so a
 * 28,000 order with 3,000 delivery read as 31,000 of sales. Every money
 * figure is now split the way the order itself is frozen:
 *
 *   sales      sum(subtotal)       - item prices, after bulk discounts, before
 *                                    everything else. THE headline.
 *   addOns     sum(add_on_total)   - extras charged beside the items.
 *   discounts  sum(grand - subtotal - addOns - shipping - tax) - codes and points; the
 *                                    order row has no adjustment column, so it
 *                                    is read off the gap. <= 0, and exact,
 *                                    because grandTotal = subtotal +
 *                                    adjustmentTotal + shippingTotal + taxTotal
 *                                    is the engine's own identity
 *                                    (`shared/commerce/ports.ts`).
 *   delivery   sum(shipping_total)
 *   deliveryWaived sum(shipping_waived) - delivery a `free_shipping` code gave
 *                                    up, so the quote before it is delivery +
 *                                    this. It sits in neither `discounts` (which
 *                                    reads the POST-waiver shipping_total) nor
 *                                    `delivery`.
 *   tax        sum(tax_total)
 *   charged    sum(grand_total)     - what customers actually paid.
 *   refunded   sum(refunded_total)  - order-level money that cannot honestly
 *                                    be pinned to items or delivery, so it nets
 *                                    ONLY the bottom line and never `sales`.
 *   net        charged - refunded   - collected after refunds; a fully refunded
 *                                    order nets to zero rather than vanishing.
 */

export const WAT_OFFSET_MS = 60 * 60 * 1000;

/** The ranges the picker offers. A set, not a free integer: every value here
 * is a scan bound, and "3650" typed for "365" would be a full-table scan
 * served with a straight face. */
export const ANALYTICS_RANGES = ['7', '30', '90', '365'] as const;

/** The money split every window and every day carries. Minor units. */
export interface AnalyticsMoney {
  /** Item prices only: sum of subtotals, gross of refunds. */
  sales: number;
  addOns?: number;
  /** Codes and points, <= 0. */
  discounts: number;
  delivery: number;
  deliveryWaived?: number;
  tax: number;
  /** Sum of grand totals: sales + addOns + discounts + delivery + tax. */
  charged: number;
  refunded: number;
  /** charged - refunded. */
  net: number;
}

export interface AnalyticsDay extends AnalyticsMoney {
  /** YYYY-MM-DD in WAT. Days with no paid order are absent — the client
   * draws the gap, exactly as the old inline chart did. */
  day: string;
  orders: number;
  /**
   * The part of this day that was RECORDED BY HAND (migration 1110). The
   * fields above stay the day's WHOLE, so a chart that ignores this one is
   * still correct, and the online half is always `charged - manual.charged`
   * — there is no third bucket for a reader to forget.
   */
  manual: { charged: number; orders: number };
}

/** Online against manual over the window. A source that sold nothing is absent. */
export interface AnalyticsSourceRow extends AnalyticsMoney {
  source: 'online' | 'manual';
  orders: number;
  items: number;
}

/**
 * Manual sales cut by one of the two things the owner types when recording one:
 * where it came from (`sales_channel`) and how it was paid (`payment_method`).
 * `key` is NULL for "not recorded", which is an ordinary answer rather than a
 * gap — both fields are optional on the form, and only `payment_method` is
 * required by the database.
 */
export interface AnalyticsBreakdownRow {
  key: string | null;
  orders: number;
  charged: number;
}

export interface AnalyticsStatusRow {
  status: string;
  count: number;
}

/**
 * Profit counts only units whose cost is known, and is always AFTER discounts:
 * `costedGross - costedDiscount - cost`. A line sold before costs were saved uses
 * today's cost and is counted in `estimatedUnits`.
 */
export interface AnalyticsProductRow extends SoldFigures {
  variantId: string;
  sku: string;
  title: string;
}

export interface AnalyticsProfit extends SoldFigures {
  sales: number;
  /** Costed sales before discounts. */
  costedSales: number;
  /** costedGross - costedDiscount - cost. */
  profit: number;
}

/** One side of "sold with a discount" against "sold at full price". */
export interface AnalyticsDiscountSide extends SoldFigures {
  orders: number;
}

export interface AnalyticsDiscountOption {
  key: string;
  name: string;
  orders: number;
}

/**
 * Sales split by the category the product belonged to when it sold
 * (migration 1380). Item money only — delivery, VAT and refunds live on the
 * order and cannot be pinned to a category, and the rows therefore do not sum
 * to `totals.sales`, which is read off `subtotal`.
 *
 * `fallbackUnits` counts the units whose line predates the snapshot and is
 * being reported under the product's category TODAY.
 */
export interface AnalyticsCategoryRow extends SoldFigures {
  /** Lowercased category name; NULL for uncategorised. */
  key: string | null;
  name: string | null;
  fallbackUnits: number;
}

export interface ShopAnalytics {
  generatedAt: number;
  days: number;
  /** The category the whole body was scoped to, or null for the whole store. */
  categoryFilter?: string | null;
  /** Display name for `categoryFilter`; null for Uncategorised. */
  categoryName?: string | null;
  /** True when a category filter reordered the order-level money by allocation. */
  moneyAllocated?: boolean;
  totals: AnalyticsMoney & {
    orders: number;
    items: number;
    /** Sales (item prices) over orders, minor units, 0 when there were none. */
    averageOrder: number;
  };
  /** Item sales against what those items cost. Before delivery, tax and refunds. */
  profit: AnalyticsProfit;
  /** The same length of time just before this one; null when it starts before the era. */
  previous: { sales: number; orders: number; averageOrder: number; items: number; discount: number; profit: number; costed: boolean } | null;
  discountSplit: { with: AnalyticsDiscountSide; without: AnalyticsDiscountSide };
  /** Every discount used in the window, for the filter. */
  discountOptions: AnalyticsDiscountOption[];
  revenueByDay: AnalyticsDay[];
  ordersByStatus: AnalyticsStatusRow[];
  /**
   * WHERE THE SALES CAME FROM: the storefront, or the owner's own record of a
   * sale made elsewhere. Same window and same `paid_at` predicate as `totals`,
   * so the rows add up to the headline exactly — a split that did not would be
   * worse than no split at all.
   */
  bySource: AnalyticsSourceRow[];
  /** Manual sales only, by where they came from and by how they were paid. */
  manualByChannel: AnalyticsBreakdownRow[];
  manualByMethod: AnalyticsBreakdownRow[];
  /** Every seller in the window, best first, capped far above any real
   * catalog — the table subpage wants the whole list, not a top-10. */
  topProducts: AnalyticsProductRow[];
  /** Item sales by the category frozen on each line, best first. */
  byCategory: AnalyticsCategoryRow[];
}

export const TOP_PRODUCTS_CAP = 200;


const DAY_MS = 24 * 60 * 60 * 1000;

/** paid_at, shifted to WAT and named as a calendar day. */
const WAT_DAY = sql.raw(
  `to_char(to_timestamp((o.paid_at + 3600000) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
);

/**
 * The money split as SQL over shop_orders o — field name to expression. ONE
 * map for this file's day series and window total AND for `shopStats`'s
 * revenue windows (the Home tiles), so no two screens can disagree about
 * what "sales" or "a discount" is.
 */
export const MONEY_EXPRESSIONS = {
  sales: 'o.subtotal',
  addOns: 'o.add_on_total',
  discounts: 'o.grand_total - o.subtotal - o.add_on_total - o.shipping_total - o.tax_total',
  delivery: 'o.shipping_total',
  deliveryWaived: 'o.shipping_waived',
  tax: 'o.tax_total',
  charged: 'o.grand_total',
  refunded: 'o.refunded_total',
  net: 'o.grand_total - o.refunded_total',
} as const satisfies Record<keyof AnalyticsMoney, string>;

export const MONEY_FIELDS = Object.keys(MONEY_EXPRESSIONS) as (keyof AnalyticsMoney)[];

/** Each field summed over the rows in scope, named as itself. The alias is QUOTED:
 * unquoted, Postgres folds it to lower case and `readMoney` reads back 0. */
const MONEY_COLUMNS = sql.raw(
  MONEY_FIELDS.map((f) => `COALESCE(sum(${MONEY_EXPRESSIONS[f]}), 0)::bigint AS "${f}"`).join(
    ',\n             ',
  ),
);

/** Read the split off a row; `suffix` selects a window when one row carries
 * several (`sales_7d`, `net_24h`, …). */
export function readMoney(row: Record<string, unknown>, suffix = ''): AnalyticsMoney {
  const num = (f: keyof AnalyticsMoney) => Number(row[f + suffix] ?? 0);
  return {
    sales: num('sales'),
    addOns: num('addOns'),
    discounts: num('discounts'),
    delivery: num('delivery'),
    deliveryWaived: num('deliveryWaived'),
    tax: num('tax'),
    charged: num('charged'),
    refunded: num('refunded'),
    net: num('net'),
  };
}

/** The money split over `sold` lines: item money exact, order money shared by `w`. */
const SOLD_MONEY = sql.raw(`
  COALESCE(sum(line_total), 0)::bigint AS "sales",
  COALESCE(round(sum(add_on_total * w)), 0)::bigint AS "addOns",
  COALESCE(round(-sum(off)), 0)::bigint AS "discounts",
  COALESCE(round(sum(shipping_total * w)), 0)::bigint AS "delivery",
  COALESCE(round(sum(shipping_waived * w)), 0)::bigint AS "deliveryWaived",
  COALESCE(round(sum(tax_total * w)), 0)::bigint AS "tax",
  COALESCE(round(sum(line_total - off + (add_on_total + shipping_total + tax_total) * w)), 0)::bigint AS "charged",
  COALESCE(round(sum(refunded_total * w)), 0)::bigint AS "refunded",
  COALESCE(round(sum(line_total - off + (add_on_total + shipping_total + tax_total - refunded_total) * w)), 0)::bigint AS "net"`);
export const SOLD_CHARGED = 'line_total - off + (add_on_total + shipping_total + tax_total) * w';
const SOLD_DAY = sql.raw(
  `to_char(to_timestamp((paid_at + 3600000) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
);

export interface AnalyticsSpan {
  now: number;
  days: number;
  era: Era;
  /** Exact instants, `[from, to)`, in place of `days`. */
  range?: { from: number; to: number };
}

/** The window a filter asks for, kept inside the era on screen. */
export function analyticsWindow(a: AnalyticsSpan) {
  const bounds = eraBounds(a.era, a.now);
  return {
    from: Math.max(a.range?.from ?? a.now - a.days * DAY_MS, bounds.from),
    to: Math.min(a.range?.to ?? bounds.to, bounds.to),
    eraFrom: bounds.from,
  };
}

const profitOf = (s: SoldFigures) => s.costedGross - s.costedDiscount - s.cost;

export async function shopAnalytics(
  db: Db,
  a: AnalyticsSpan & SalesFilter,
): Promise<ShopAnalytics> {
  const { from, to, eraFrom } = analyticsWindow(a);
  const byLine = picksLines(a);
  const where = soldWhere(a);
  const sold = soldCte(from, to, a);
  const src = sourceWhere(a);
  const paid = sql`o.paid_at IS NOT NULL AND o.paid_at >= ${from} AND o.paid_at < ${to} ${src}`;

  const totalsIn = (start: number, end: number) =>
    byLine
      ? db.execute(sql`
          WITH ${soldCte(start, end, a)}
          SELECT ${SOLD_MONEY}, count(DISTINCT order_id)::int AS orders FROM sold WHERE ${where}`)
      : db.execute(sql`
          SELECT ${MONEY_COLUMNS}, count(*)::int AS orders FROM shop_orders o
           WHERE o.paid_at IS NOT NULL AND o.paid_at >= ${start} AND o.paid_at < ${end} ${src}`);
  const figuresIn = (start: number, end: number) =>
    db.execute(sql`WITH ${soldCte(start, end, a)} SELECT ${SOLD_COLUMNS} FROM sold WHERE ${where}`);
  const manualBy = (column: 'sales_channel' | 'payment_method') =>
    db.execute(sql`
      WITH ${sold}
      SELECT ${sql.raw(column)} AS key, count(DISTINCT order_id)::int AS orders,
             COALESCE(round(sum(${sql.raw(SOLD_CHARGED)})), 0)::bigint AS charged
        FROM sold WHERE source = 'manual' AND ${where}
       GROUP BY 1 ORDER BY charged DESC, 1 ASC`);

  const start = a.range?.from ?? a.now - a.days * DAY_MS;
  const before = start - (a.range ? a.range.to - a.range.from : a.days * DAY_MS);
  const comparable = before >= eraFrom && start < to;

  const [
    byDay, byStatus, totals, figures, products, bySource, byChannel, byMethod,
    byCategory, split, options, prevTotals, prevFigures,
  ] = await Promise.all([
    byLine
      ? db.execute(sql`
          WITH ${sold}
          SELECT ${SOLD_DAY} AS day, ${SOLD_MONEY}, count(DISTINCT order_id)::int AS orders,
                 COALESCE(round(sum(${sql.raw(SOLD_CHARGED)}) FILTER (WHERE source = 'manual')), 0)::bigint AS manual_charged,
                 count(DISTINCT order_id) FILTER (WHERE source = 'manual')::int AS manual_orders
            FROM sold WHERE ${where} GROUP BY 1 ORDER BY 1 ASC`)
      : db.execute(sql`
          SELECT ${WAT_DAY} AS day, ${MONEY_COLUMNS}, count(*)::int AS orders,
                 COALESCE(sum(o.grand_total) FILTER (WHERE o.source = 'manual'), 0)::bigint AS manual_charged,
                 count(*) FILTER (WHERE o.source = 'manual')::int AS manual_orders
            FROM shop_orders o WHERE ${paid} GROUP BY 1 ORDER BY 1 ASC`),
    /* Every order placed in the window, paid or not. */
    byLine
      ? db.execute(sql`
          WITH ${soldCte(from, to, a, 'placed')}
          SELECT status, count(DISTINCT order_id)::int AS count FROM sold WHERE ${where}
           GROUP BY status ORDER BY status ASC`)
      : db.execute(sql`
          SELECT o.status, count(*)::int AS count FROM shop_orders o
           WHERE o.placed_at >= ${from} AND o.placed_at < ${to} ${src}
           GROUP BY o.status ORDER BY o.status ASC`),
    totalsIn(from, to),
    figuresIn(from, to),
    db.execute(sql`
      WITH ${sold}
      SELECT variant_id, sku, max(title) AS title, ${SOLD_COLUMNS}
        FROM sold WHERE ${where}
       GROUP BY variant_id, sku ORDER BY gross DESC, units DESC, sku ASC LIMIT ${TOP_PRODUCTS_CAP}`),
    byLine
      ? db.execute(sql`
          WITH ${sold}
          SELECT source, ${SOLD_MONEY}, count(DISTINCT order_id)::int AS orders, sum(qty)::int AS items
            FROM sold WHERE ${where} GROUP BY source ORDER BY source ASC`)
      : db.execute(sql`
          SELECT o.source, ${MONEY_COLUMNS}, count(*)::int AS orders,
                 COALESCE(sum((SELECT sum(l.qty) FROM shop_order_lines l WHERE l.order_id = o.id)), 0)::int AS items
            FROM shop_orders o WHERE ${paid} GROUP BY o.source ORDER BY o.source ASC`),
    manualBy('sales_channel'),
    manualBy('payment_method'),
    /* Ignores the category filter, which is what keeps the picker full. */
    db.execute(sql`
      WITH ${sold}
      SELECT NULLIF(cat, ${ANALYTICS_UNCATEGORISED}) AS key, COALESCE(max(sc.name), max(cat_name)) AS name,
             ${SOLD_COLUMNS},
             COALESCE(sum(qty) FILTER (WHERE cat_is_todays), 0)::int AS fallback_units
        FROM sold LEFT JOIN shop_categories sc ON lower(sc.name) = cat
       WHERE ${soldWhere(a, 'category')}
       GROUP BY cat ORDER BY gross DESC, name ASC NULLS LAST`),
    db.execute(sql`
      WITH ${sold}
      SELECT ${DISCOUNTED} AS discounted, count(DISTINCT order_id)::int AS orders, ${SOLD_COLUMNS}
        FROM sold WHERE ${where} GROUP BY 1`),
    db.execute(sql`
      WITH ${sold}, used AS (${discountParts(soldWhere(a, 'discount'))})
      SELECT u.key, max(mp.name) AS promotion, count(DISTINCT u.order_id)::int AS orders
        FROM used u
        LEFT JOIN marketing_discount_codes dc ON u.key = 'code:' || dc.code
        LEFT JOIN marketing_promotions mp ON mp.id = dc.promotion_id
       GROUP BY u.key ORDER BY orders DESC, u.key ASC`),
    comparable ? totalsIn(before, start) : null,
    comparable ? figuresIn(before, start) : null,
  ]);

  const totalRow = totals.rows[0] ?? {};
  const money = readMoney(totalRow);
  const orders = Number(totalRow.orders ?? 0);
  const all = readSold(figures.rows[0]);
  const average = (sales: number, count: number) => (count === 0 ? 0 : Math.round(sales / count));

  const categories = byCategory.rows.map((row) => ({
    key: row.key == null ? null : String(row.key),
    name: row.name == null ? null : String(row.name),
    ...readSold(row),
    fallbackUnits: Number(row.fallback_units ?? 0),
  }));
  const side = (discounted: boolean): AnalyticsDiscountSide => {
    const row = split.rows.find((r) => (r.discounted === true) === discounted);
    return { orders: Number(row?.orders ?? 0), ...readSold(row) };
  };
  const cat = a.category && a.category !== ANALYTICS_ALL ? a.category : null;

  let previous: ShopAnalytics['previous'] = null;
  if (prevTotals && prevFigures) {
    const row = prevTotals.rows[0] ?? {};
    const was = readMoney(row);
    const sum = readSold(prevFigures.rows[0]);
    const count = Number(row.orders ?? 0);
    previous = {
      sales: was.sales,
      orders: count,
      averageOrder: average(was.sales, count),
      items: sum.units,
      discount: Math.abs(was.discounts),
      profit: profitOf(sum),
      costed: sum.costedUnits > 0,
    };
  }

  return {
    generatedAt: a.now,
    days: a.days,
    categoryFilter: cat,
    categoryName: categories.find((c) => (c.key ?? ANALYTICS_UNCATEGORISED) === cat)?.name ?? null,
    moneyAllocated: byLine,
    totals: { ...money, orders, items: all.units, averageOrder: average(money.sales, orders) },
    profit: { ...all, sales: all.gross, costedSales: all.costedGross, profit: profitOf(all) },
    previous,
    discountSplit: { with: side(true), without: side(false) },
    discountOptions: options.rows.map((row) => ({
      key: String(row.key),
      name: discountName(String(row.key), row.promotion),
      orders: Number(row.orders),
    })),
    revenueByDay: byDay.rows.map((row) => ({
      day: String(row.day),
      ...readMoney(row),
      orders: Number(row.orders),
      manual: { charged: Number(row.manual_charged ?? 0), orders: Number(row.manual_orders ?? 0) },
    })),
    ordersByStatus: byStatus.rows.map((row) => ({ status: String(row.status), count: Number(row.count) })),
    bySource: bySource.rows.map((row) => ({
      source: row.source === 'manual' ? ('manual' as const) : ('online' as const),
      ...readMoney(row),
      orders: Number(row.orders),
      items: Number(row.items ?? 0),
    })),
    manualByChannel: byChannel.rows.map(readBreakdown),
    manualByMethod: byMethod.rows.map(readBreakdown),
    topProducts: products.rows.map((row) => ({
      variantId: String(row.variant_id),
      sku: String(row.sku),
      title: String(row.title),
      ...readSold(row),
    })),
    byCategory: categories,
  };
}

/** One row per line per discount on it, so a code and points on one order stay apart. */
export function discountParts(where: SQL): SQL {
  return sql`
    SELECT s.*, d.key, d.part
      FROM sold s
     CROSS JOIN LATERAL (VALUES
       ('code:' || s.discount_code, s.code_part, s.discount_code IS NOT NULL AND (s.code_part > 0 OR s.shipping_waived > 0)),
       (CASE WHEN s.redemption_points IS NOT NULL THEN 'points' ELSE 'other' END, s.rest_part, s.rest_part > 0)
     ) AS d(key, part, used)
     WHERE d.used AND ${where}`;
}

export function discountName(key: string, promotion: unknown): string {
  if (key === 'points') return 'Points';
  if (key === 'other') return 'Given by hand';
  return promotion ? String(promotion) : key.replace(/^code:/, '');
}

/** One `(key, orders, charged)` row; a NULL key means the owner left it blank. */
function readBreakdown(row: Record<string, unknown>): AnalyticsBreakdownRow {
  return {
    key: row.key == null ? null : String(row.key),
    orders: Number(row.orders ?? 0),
    charged: Number(row.charged ?? 0),
  };
}
