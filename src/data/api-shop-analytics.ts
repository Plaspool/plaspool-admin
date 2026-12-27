/**
 * The admin analytics read (owner's 2026-08-31 batch) — the server-side
 * aggregates the v2 Analytics screen used to fake by paging `GET /admin/orders`
 * client-side.
 *
 * A SEPARATE MODULE RATHER THAN A BLOCK IN `api-shop.ts`, for the reason that
 * file itself gives about `api.ts`: another session is editing it right now,
 * and a file two writers append to is a file that loses a block. Nothing here
 * is a different convention — `apiFetch` is the shared request function, so
 * `credentials: 'include'`, the error envelope and spec §8's status table are
 * the shared ones.
 *
 * Every path, shape and field below is copied from
 * `server/shop/admin/analytics.ts` and `server/shop/admin/routes.ts` rather
 * than remembered.
 */
import { apiFetch } from './api';

const BASE = '/shop/admin';

/**
 * The ranges the picker offers. The route's schema is `z.enum(['7','30','90',
 * '365'])`, not a free integer — every value is a scan bound server-side — so
 * the type spells the four values rather than saying `number` and letting a
 * fifth one become a 400 at runtime.
 */
export type AnalyticsDays = 7 | 30 | 90 | 365;

/** The server's default window, `Number(q.days ?? '30')` in the route. */
export const ANALYTICS_DEFAULT_DAYS: AnalyticsDays = 30;

/** The selector's neutral choice — the whole store, no filter on the wire. */
export const ANALYTICS_ALL = 'all';
/** Sentinel the client sends for the null-key (Uncategorised) bucket. */
export const ANALYTICS_UNCATEGORISED = '__uncategorised__';

/**
 * The money split every window and every day carries, minor units, over paid
 * orders. SALES ARE ITEM PRICES: the screen used to print the grand total
 * under "Sales", so delivery and VAT read as product revenue (owner,
 * 2026-09-06). Now `sales + discounts + delivery + tax = charged`, and
 * `charged - refunded = net`, exactly as the server sums them.
 */
export interface AnalyticsMoney {
  /** Item prices only — the order subtotals, after bulk discounts. */
  sales: number;
  /** Extras charged beside the items. */
  addOns?: number;
  /** Codes and points, zero or negative. */
  discounts: number;
  delivery: number;
  /** Delivery a `free_shipping` code gave up: the quote before it is
   *  `delivery + deliveryWaived`. Absent on a server older than migration 1400. */
  deliveryWaived?: number;
  tax: number;
  /** What customers actually paid: the grand totals. */
  charged: number;
  /** Order-level, so it nets ONLY `net` — never `sales`. */
  refunded: number;
  /** `charged - refunded`: collected after refunds. */
  net: number;
}

export interface AnalyticsDay extends AnalyticsMoney {
  /** YYYY-MM-DD in WAT (UTC+1, fixed — the server's own bucketing). Days with
   *  no paid order are ABSENT; a client drawing a calendar fills the gaps. */
  day: string;
  orders: number;
  /** The hand-recorded PART of this day. The money above stays the whole, so
   *  the online half is `charged - manual.charged` and never a third bucket. */
  manual: { charged: number; orders: number };
}

/** One source over the window. A source that sold nothing is absent. */
export interface AnalyticsSourceRow extends AnalyticsMoney {
  source: 'online' | 'manual';
  orders: number;
  items: number;
}

/** Manual sales cut by channel or by payment method; `key` null = not recorded. */
export interface AnalyticsBreakdownRow {
  key: string | null;
  orders: number;
  charged: number;
}

export interface AnalyticsStatusRow {
  status: string;
  /** Over `placed_at` — the pipeline strip, cancellations included. */
  count: number;
}

/** Profit is `costedGross - costedDiscount - cost`: only units with a known cost. */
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

export interface AnalyticsProductRow extends SoldFigures {
  variantId: string;
  sku: string;
  title: string;
}

export interface AnalyticsCategoryRow extends SoldFigures {
  key: string | null;
  name: string | null;
  fallbackUnits: number;
}

export type DiscountSide = SoldFigures & { orders: number };

export interface AnalyticsFilter {
  days: AnalyticsDays;
  category?: string;
  product?: string;
  source?: string;
  /** `with`, `without`, `points`, `other` or `code:<CODE>`. */
  discount?: string;
}

export interface DiscountRow extends DiscountSide {
  key: string;
  name: string;
  code: string | null;
  kind: 'percent' | 'fixed_amount' | 'free_shipping' | 'combo' | null;
  percentBps: number | null;
  customers: number;
  given: number;
  deliveryWaived: number;
  lastUsedAt: number;
}

export interface DiscountAnalytics {
  generatedAt: number;
  days: number;
  discounts: DiscountRow[];
  products: AnalyticsProductRow[];
  byDay: { day: string; discount: number; orders: number }[];
}

export interface SaleRow {
  id: string;
  orderId: string;
  orderNumber: string;
  title: string;
  paidAt: number;
  qty: number;
  gross: number;
  discount: number;
  discountNames: string[];
  profit: number | null;
}

export interface SurveySettings {
  enabled: boolean;
  question: string;
  options: string[];
  revision: number;
}

export interface HeardFrom {
  settings: SurveySettings;
  paid: number;
  answered: number;
  sources: { answer: string; people: number; orders: number; spent: number; returned: number }[];
  latest: { email: string | null; answer: string; detail: string | null; answeredAt: number }[];
}

export interface ShopAnalytics {
  /** The one instant every window below was measured from. */
  generatedAt: number;
  days: number;
  /** The category the body was scoped to; null/absent means the whole store. */
  categoryFilter?: string | null;
  /** Display name for `categoryFilter`; null when it is Uncategorised. */
  categoryName?: string | null;
  /** True when a category filter made the order-level money an allocation. */
  moneyAllocated?: boolean;
  totals: AnalyticsMoney & {
    orders: number;
    items: number;
    /** `sales` over orders, minor units, 0 when there were none. */
    averageOrder: number;
  };
  profit: SoldFigures;
  /** The same length of time just before; null when it starts before the era. */
  previous: {
    sales: number;
    orders: number;
    averageOrder: number;
    items: number;
    discount: number;
    profit: number;
    costed: boolean;
  } | null;
  discountSplit: { with: DiscountSide; without: DiscountSide };
  discountOptions: { key: string; name: string; orders: number }[];
  revenueByDay: AnalyticsDay[];
  ordersByStatus: AnalyticsStatusRow[];
  /** The storefront against sales recorded by hand. Adds up to `totals`. */
  bySource: AnalyticsSourceRow[];
  manualByChannel: AnalyticsBreakdownRow[];
  manualByMethod: AnalyticsBreakdownRow[];
  /** Every seller in the window, best first, capped at 200 server-side. */
  topProducts: AnalyticsProductRow[];
  byCategory: AnalyticsCategoryRow[];
}

/**
 * The aggregate carries NO currency field: the store settles everything in
 * naira and the server sums minor units without splitting by currency, so the
 * formatter is told NGN here once rather than each screen guessing it from a
 * row that does not exist.
 */
export const ANALYTICS_CURRENCY = 'NGN';

const query = (f: AnalyticsFilter) => ({
  days: String(f.days),
  category: f.category || undefined,
  product: f.product || undefined,
  source: f.source || undefined,
  discount: f.discount || undefined,
});

export const analyticsApi = {
  get: (f: AnalyticsFilter, signal?: AbortSignal) =>
    apiFetch<ShopAnalytics>(`${BASE}/analytics`, { query: query(f), signal }),
  discounts: (f: AnalyticsFilter, signal?: AbortSignal) =>
    apiFetch<DiscountAnalytics>(`${BASE}/analytics/discounts`, { query: query(f), signal }),
  sales: (f: AnalyticsFilter, signal?: AbortSignal) =>
    apiFetch<{ sales: SaleRow[] }>(`${BASE}/analytics/sales`, { query: query(f), signal }),
  heardFrom: (days: AnalyticsDays, signal?: AbortSignal) =>
    apiFetch<HeardFrom>(`${BASE}/analytics/heard-from`, { query: { days: String(days) }, signal }),
  saveSurvey: (settings: SurveySettings) =>
    apiFetch<{ settings: SurveySettings }>(`${BASE}/analytics/heard-from/settings`, { method: 'PUT', body: settings }),
};

export type AnalyticsApi = typeof analyticsApi;
