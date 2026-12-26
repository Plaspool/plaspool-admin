import { z } from 'zod';
import type { AssistantBlock } from '../../../../shared/assistant';
import type { Db } from '../../../db/client';
import type { Era } from '../../era';
import { surveyResults } from '../../survey/repo';
import { ANALYTICS_UNCATEGORISED } from '../analytics-keys';
import { WAT_OFFSET_MS, analyticsWindow, shopAnalytics, type ShopAnalytics } from '../analytics';
import { discountAnalytics } from '../discount-analytics';
import type { SoldFigures } from '../sold';

const DAY_MS = 86_400_000;
const RANGES = [7, 30, 90, 365] as const;
const MONEY = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', currencyDisplay: 'narrowSymbol' });

export const naira = (minor: number): string => MONEY.format(minor / 100).replace(/\.00$/, '');
const percent = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : 'none');
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
export const lagosDay = (at: number) => new Date(at + WAT_OFFSET_MS).toISOString().slice(0, 10);
const periodWords = (days: number) => (days === 365 ? 'Last year' : `Last ${days} days`);
const words = (key: string) => key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');

const profitOf = (s: SoldFigures) => {
  const sales = s.costedGross - s.costedDiscount;
  const profit = sales - s.cost;
  return { known: s.costedUnits > 0, amount: profit, money: naira(profit), margin: percent(profit, sales) };
};

const change = (now: number, before: number | null | undefined): string | undefined => {
  if (before == null || before <= 0) return undefined;
  if (now === before) return 'Same as before';
  return `${now > before ? 'Up' : 'Down'} ${Math.round((Math.abs(now - before) / before) * 100)}%`;
};

const costNote = (s: SoldFigures): string | undefined => {
  const missing = s.units - s.costedUnits;
  return missing > 0 ? `${count(missing, 'item has', 'items have')} no cost price, so profit leaves them out.` : undefined;
};

const Days = z.coerce
  .number()
  .nullish()
  .catch(30)
  .transform((n) => RANGES.find((r) => r >= (n ?? 30)) ?? 365);
const Text = z.string().trim().max(200).nullish().transform((v) => v || undefined);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().transform((v) => v ?? undefined);
const Filters = {
  days: Days,
  category: Text.transform((v) => (v && /^(no category|uncategori[sz]ed)$/i.test(v) ? ANALYTICS_UNCATEGORISED : v?.toLowerCase())),
  source: z.enum(['online', 'manual']).nullish().transform((v) => v ?? undefined).catch(undefined),
  discount: z.enum(['with', 'without']).nullish().transform((v) => v ?? undefined).catch(undefined),
};

const FILTER_PROPS = {
  days: { type: 'integer', enum: RANGES, description: 'How many days back. Default 30.' },
  category: { type: 'string', description: 'Only this product category. Leave out for all.' },
  source: { type: 'string', enum: ['online', 'manual'], description: 'online = sold on the shop, manual = recorded by hand' },
  discount: { type: 'string', enum: ['with', 'without'], description: 'Only items sold with, or without, a discount' },
};

export interface ToolScope {
  db: Db;
  now: number;
  era: Era;
}

interface ToolResult {
  data: unknown;
  block: AssistantBlock | null;
}

interface AssistantTool {
  description: string;
  status: string;
  properties: Record<string, unknown>;
  run: (scope: ToolScope, args: unknown) => Promise<ToolResult>;
}

const scoped = (f: { category?: string; source?: string; discount?: string }, days: number) =>
  [
    periodWords(days),
    f.category === ANALYTICS_UNCATEGORISED ? 'No category' : f.category && words(f.category),
    f.source && (f.source === 'online' ? 'On the shop' : 'Recorded by hand'),
    f.discount && (f.discount === 'with' ? 'Discounted' : 'Full price'),
  ]
    .filter(Boolean)
    .join(' · ');

function define<S extends z.ZodRawShape>(a: {
  description: string;
  status: string;
  properties: Record<string, unknown>;
  input: S;
  run: (scope: ToolScope, args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>;
}): AssistantTool {
  return { ...a, run: (scope, args) => a.run(scope, z.object(a.input).parse(args)) };
}

function summary(data: ShopAnalytics, period: string): ToolResult {
  const { totals: t, previous: was } = data;
  const profit = profitOf(data.profit);
  const rows = [
    { label: 'Item prices', value: naira(t.sales), change: change(t.sales, was?.sales) },
    { label: 'Discounts', value: naira(t.discounts) },
    ...(t.addOns ? [{ label: 'Add-ons', value: naira(t.addOns) }] : []),
    { label: 'Delivery', value: naira(t.delivery) },
    ...(t.tax ? [{ label: 'VAT', value: naira(t.tax) }] : []),
    { label: 'Customers paid', value: naira(t.charged), total: true },
    ...(t.refunded
      ? [
          { label: 'Refunded', value: naira(-t.refunded) },
          { label: 'You kept', value: naira(t.net), total: true },
        ]
      : []),
    { label: 'Paid orders', value: String(t.orders), change: change(t.orders, was?.orders) },
    { label: 'Items sold', value: String(t.items), change: change(t.items, was?.items) },
    { label: 'Average order', value: naira(t.averageOrder), change: change(t.averageOrder, was?.averageOrder) },
    {
      label: 'Profit',
      value: profit.known ? profit.money : 'No cost prices',
      change: profit.known && was?.costed ? change(profit.amount, was.profit) : undefined,
      total: true,
    },
    ...(profit.known ? [{ label: 'Profit margin', value: profit.margin }] : []),
  ];
  const note = costNote(data.profit);
  return {
    data: { period, figures: rows, changeMeans: 'against the same length of time just before', note },
    block: { kind: 'stats', title: 'Sales summary', period, rows, note },
  };
}

export const TOOLS: Record<string, AssistantTool> = {
  sales_summary: define({
    description: 'Totals for a period: sales, discounts, delivery, refunds, orders, items, average order, profit, margin, and the change from the period before.',
    status: 'Checking your sales',
    properties: FILTER_PROPS,
    input: Filters,
    run: async ({ db, now, era }, { days, ...filter }) =>
      summary(await shopAnalytics(db, { now, days, era, ...filter }), scoped(filter, days)),
  }),

  sales_by_day: define({
    description: 'What customers paid each day, as a chart. Use from and to for exact dates such as today, yesterday, this month or a named month. Goes back one year at most.',
    status: 'Looking at each day',
    properties: {
      from: { type: 'string', description: 'First day, YYYY-MM-DD' },
      to: { type: 'string', description: 'Last day, YYYY-MM-DD, included' },
      ...FILTER_PROPS,
    },
    input: { ...Filters, from: Day, to: Day },
    run: async ({ db, now, era }, { days, from, to, ...filter }) => {
      const today = lagosDay(now);
      const oldest = lagosDay(now - 365 * DAY_MS);
      const last = to && to < today ? to : today;
      const first = [from ?? lagosDay(Date.parse(last) - (days - 1) * DAY_MS), oldest].sort()[1]!;
      if (first > last) return { data: { error: 'No sales data for those dates. It covers the last year, up to today.' }, block: null };
      const reach = RANGES.find((r) => r > (Date.parse(today) - Date.parse(first)) / DAY_MS) ?? 365;
      const data = await shopAnalytics(db, { now, days: reach, era, ...filter });
      const byDay = new Map(data.revenueByDay.map((d) => [d.day, d]));
      const length = Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) + 1;
      const rows = Array.from({ length }, (_, i) => {
        const day = new Date(Date.parse(first) + i * DAY_MS).toISOString().slice(0, 10);
        const d = byDay.get(day);
        return { day, paid: d?.charged ?? 0, orders: d?.orders ?? 0 };
      });
      const sold = rows.filter((d) => d.orders > 0);
      const ranked = [...sold].sort((a, b) => b.paid - a.paid);
      const say = (d: (typeof rows)[number]) => ({ day: d.day, paid: naira(d.paid), orders: d.orders });
      const period = [first === last ? first : `${first} to ${last}`, ...scoped(filter, days).split(' · ').slice(1)].join(' · ');
      const paid = sold.reduce((sum, d) => sum + d.paid, 0);
      const orders = sold.reduce((sum, d) => sum + d.orders, 0);
      return {
        data: {
          period,
          customersPaid: naira(paid),
          orders,
          daysWithSales: `${sold.length} of ${length}`,
          bestDay: ranked[0] ? say(ranked[0]) : null,
          quietestDayWithSales: ranked.length > 1 ? say(ranked.at(-1)!) : null,
          recentDays: sold.slice(-14).map(say),
        },
        block:
          length === 1
            ? {
                kind: 'stats',
                title: 'Sales that day',
                period,
                rows: [
                  { label: 'Customers paid', value: naira(paid), total: true },
                  { label: 'Paid orders', value: String(orders) },
                ],
              }
            : { kind: 'days', title: 'Sales by day', period, days: rows },
      };
    },
  }),

  products: define({
    description: 'Products ranked by sales, profit or units sold. Use order "worst" for the lowest, and search to find one product by name. Only products that sold in the period appear.',
    status: 'Ranking your products',
    properties: {
      ...FILTER_PROPS,
      by: { type: 'string', enum: ['sales', 'profit', 'units'] },
      order: { type: 'string', enum: ['best', 'worst'] },
      search: { type: 'string', description: 'Part of a product name' },
      limit: { type: 'integer', description: '1 to 10, default 5' },
    },
    input: {
      ...Filters,
      by: z.enum(['sales', 'profit', 'units']).catch('sales'),
      order: z.enum(['best', 'worst']).catch('best'),
      search: Text,
      limit: z.coerce.number().int().min(1).max(10).catch(5),
    },
    run: async ({ db, now, era }, { days, by, order, search, limit, ...filter }) => {
      const data = await shopAnalytics(db, { now, days, era, ...filter });
      const period = scoped(filter, days);
      const wanted = search?.toLowerCase();
      const size = (p: SoldFigures) => (by === 'units' ? p.units : by === 'profit' ? profitOf(p).amount : p.gross - p.discount);
      const found = data.topProducts
        .filter((p) => !wanted || p.title.toLowerCase().includes(wanted) || p.sku.toLowerCase() === wanted)
        .filter((p) => by !== 'profit' || profitOf(p).known)
        .sort((a, b) => (order === 'best' ? size(b) - size(a) : size(a) - size(b)));
      const rows = found.slice(0, limit).map((p) => {
        const profit = profitOf(p);
        return {
          name: p.title,
          sales: naira(p.gross - p.discount),
          units: p.units,
          profit: profit.known ? profit.money : 'no cost price',
          margin: profit.known ? profit.margin : null,
          size: Math.max(0, size(p)),
          to: `/analytics/products/${encodeURIComponent(p.variantId)}?days=${days}`,
        };
      });
      const note = by === 'profit' && found.length < data.topProducts.length && !wanted ? 'Products with no cost price are left out.' : undefined;
      return {
        data: { period, rankedBy: by, order, matches: found.length, products: rows.map(({ size: _s, to: _t, ...r }) => r), note },
        block: rows.length
          ? {
              kind: 'bars',
              title: wanted ? `Sales of “${search}”` : `${order === 'best' ? 'Best' : 'Lowest'} products by ${by}`,
              period,
              rows: rows.map((r) => ({
                name: r.name,
                size: r.size,
                value: by === 'units' ? count(r.units, 'sold', 'sold') : by === 'profit' ? r.profit : r.sales,
                sub: [by === 'units' ? r.sales : count(r.units, 'sold', 'sold'), r.margin && `${r.margin} margin`].filter(Boolean).join(' · '),
                to: r.to,
              })),
              note,
            }
          : null,
      };
    },
  }),

  categories: define({
    description: 'Sales, units and profit for each product category.',
    status: 'Comparing categories',
    properties: { days: FILTER_PROPS.days, source: FILTER_PROPS.source, discount: FILTER_PROPS.discount },
    input: { days: Filters.days, source: Filters.source, discount: Filters.discount },
    run: async ({ db, now, era }, { days, ...filter }) => {
      const data = await shopAnalytics(db, { now, days, era, ...filter });
      const period = scoped(filter, days);
      const total = data.byCategory.reduce((sum, c) => sum + c.gross - c.discount, 0);
      const rows = data.byCategory.slice(0, 12).map((c) => {
        const profit = profitOf(c);
        const sales = c.gross - c.discount;
        return {
          name: c.name ?? 'No category',
          sales: naira(sales),
          share: percent(sales, total),
          units: c.units,
          profit: profit.known ? profit.money : 'no cost price',
          margin: profit.known ? profit.margin : null,
          size: Math.max(0, sales),
        };
      });
      return {
        data: { period, categories: rows.map(({ size: _s, ...r }) => r) },
        block: rows.length
          ? {
              kind: 'bars',
              title: 'Sales by category',
              period,
              rows: rows.map((r) => ({
                name: r.name,
                size: r.size,
                value: r.sales,
                sub: [`${r.share} of sales`, count(r.units, 'sold', 'sold'), r.margin && `${r.margin} margin`].filter(Boolean).join(' · '),
              })),
            }
          : null,
      };
    },
  }),

  discounts: define({
    description: 'Every discount used: how often, how much it took off, the sales it came with, and how discounted sales compare with full price sales.',
    status: 'Checking your discounts',
    properties: { days: FILTER_PROPS.days, category: FILTER_PROPS.category },
    input: { days: Filters.days, category: Filters.category },
    run: async ({ db, now, era }, { days, ...filter }) => {
      const at = { now, days, era, ...filter };
      const [used, all] = await Promise.all([discountAnalytics(db, at), shopAnalytics(db, at)]);
      const period = scoped(filter, days);
      const side = (s: ShopAnalytics['discountSplit']['with']) => {
        const profit = profitOf(s);
        return { orders: s.orders, items: s.units, sales: naira(s.gross - s.discount), profit: profit.known ? profit.money : 'no cost price', margin: profit.known ? profit.margin : null };
      };
      const rows = used.discounts.slice(0, 10).map((d) => ({
        name: d.name,
        orders: d.orders,
        customers: d.customers,
        tookOff: naira(d.given + d.deliveryWaived),
        salesWithIt: naira(d.gross - d.discount),
      }));
      return {
        data: { period, discounted: side(all.discountSplit.with), fullPrice: side(all.discountSplit.without), discounts: rows },
        block: rows.length
          ? {
              kind: 'table',
              title: 'Discounts used',
              period,
              columns: [{ label: 'Discount' }, { label: 'Orders', numeric: true }, { label: 'Took off', numeric: true }, { label: 'Sales', numeric: true }],
              rows: rows.map((r) => [r.name, String(r.orders), r.tookOff, r.salesWithIt]),
            }
          : null,
      };
    },
  }),

  order_statuses: define({
    description: 'How many orders are paid, fulfilled, refunded and so on.',
    status: 'Counting your orders',
    properties: { days: FILTER_PROPS.days, source: FILTER_PROPS.source },
    input: { days: Filters.days, source: Filters.source },
    run: async ({ db, now, era }, { days, ...filter }) => {
      const data = await shopAnalytics(db, { now, days, era, ...filter });
      const period = scoped(filter, days);
      const total = data.ordersByStatus.reduce((sum, s) => sum + s.count, 0);
      const rows = data.ordersByStatus.map((s) => ({ name: words(s.status), size: s.count, value: `${s.count} · ${percent(s.count, total)}` }));
      return {
        data: { period, total, statuses: rows.map((r) => ({ status: r.name, orders: r.value })) },
        block: total ? { kind: 'donut', title: 'Orders by status', period, rows } : null,
      };
    },
  }),

  where_sales_came_from: define({
    description: 'Sales on the shop against sales recorded by hand, and for the hand-recorded ones, where they came from and how they were paid.',
    status: 'Checking where sales came from',
    properties: { days: FILTER_PROPS.days },
    input: { days: Filters.days },
    run: async ({ db, now, era }, { days }) => {
      const data = await shopAnalytics(db, { now, days, era });
      const period = periodWords(days);
      const rows = data.bySource.map((s) => ({
        name: s.source === 'online' ? 'On the shop' : 'Recorded by hand',
        size: Math.max(0, s.charged),
        value: `${naira(s.charged)} · ${percent(s.charged, data.totals.charged)}`,
        orders: s.orders,
      }));
      const cut = (list: ShopAnalytics['manualByChannel']) =>
        list.map((r) => ({ name: r.key ? words(r.key) : 'Not recorded', orders: r.orders, customersPaid: naira(r.charged) }));
      return {
        data: {
          period,
          sources: rows.map((r) => ({ name: r.name, customersPaid: r.value, orders: r.orders })),
          byHandCameFrom: cut(data.manualByChannel),
          byHandPaidWith: cut(data.manualByMethod),
        },
        block: rows.length ? { kind: 'donut', title: 'Where sales came from', period, rows: rows.map(({ orders: _o, ...r }) => r) } : null,
      };
    },
  }),

  how_customers_found_us: define({
    description: 'What buyers answered when asked where they heard about the shop.',
    status: 'Reading buyers’ answers',
    properties: { days: FILTER_PROPS.days },
    input: { days: Filters.days },
    run: async ({ db, now, era }, { days }) => {
      const found = await surveyResults(db, { ...analyticsWindow({ now, days, era }), withEmails: false });
      const period = periodWords(days);
      const rows = found.sources.slice(0, 12).map((s) => ({ name: s.answer, people: s.people, orders: s.orders, spentSinceFirstOrder: naira(s.spent) }));
      return {
        data: { period, answers: rows },
        block: rows.length
          ? {
              kind: 'bars',
              title: 'How customers found you',
              period,
              rows: rows.map((r) => ({ name: r.name, size: r.people, value: count(r.people, 'person', 'people'), sub: `${r.spentSinceFirstOrder} spent` })),
            }
          : null,
      };
    },
  }),
};

export const TOOL_SPECS = Object.entries(TOOLS).map(([name, t]) => ({
  type: 'function',
  function: { name, description: t.description, parameters: { type: 'object', properties: t.properties } },
}));
