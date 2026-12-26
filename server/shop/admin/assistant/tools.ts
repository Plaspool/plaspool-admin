import { z } from 'zod';
import type { AssistantBlock } from '../../../../shared/assistant';
import type { Domain, Role } from '../../../../shared/roles';
import type { Call } from '../../../mcp/internal';
import type { Db } from '../../../db/client';
import type { Era } from '../../era';
import { surveyResults } from '../../survey/repo';
import { ANALYTICS_UNCATEGORISED } from '../analytics-keys';
import { shopAnalytics, type ShopAnalytics } from '../analytics';
import { discountAnalytics } from '../discount-analytics';
import type { SoldFigures } from '../sold';
import { DAY_MS, NAMED, PeriodError, lagosDay, resolvePeriod, sayDay, shiftDay, type PeriodArgs, type Span } from './period';
import { DIMENSIONS, breakdown, customerList, customerTotals, orderList, sendingSpeed, stockList, type Dimension } from './queries';

const PAGE_RANGES = [7, 30, 90, 365];
const MONEY = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', currencyDisplay: 'narrowSymbol' });

export const naira = (minor: number): string => MONEY.format(minor / 100).replace(/\.00$/, '');
const percent = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1).replace(/\.0$/, '')}%` : 'none');
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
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
  if (missing <= 0) return undefined;
  return s.costedUnits > 0
    ? `${missing} of ${count(s.units, 'item')} ${missing === 1 ? 'has' : 'have'} no cost price saved, so profit covers only the other ${count(s.costedUnits, 'item')}.`
    : 'No cost prices are saved for these items, so profit is not known.';
};

const join = (...notes: (string | undefined)[]) => notes.filter(Boolean).join(' ') || undefined;

const Text = z.string().trim().max(200).nullish().transform((v) => v || undefined);
const none = <T>(v: T | null | undefined) => v ?? undefined;
const Day = z.string().trim().nullish().transform((v) => v || undefined);
const Period = {
  days: z.coerce.number().int().nullish().transform((v) => v || undefined),
  period: z.enum(NAMED).nullish().transform(none).catch(undefined),
  from: Day,
  to: Day,
};
const Category = Text.transform((v) => (v && /^(no category|uncategori[sz]ed)$/i.test(v) ? ANALYTICS_UNCATEGORISED : v?.toLowerCase()));
const Source = z.enum(['online', 'manual']).nullish().transform(none).catch(undefined);
const Discount = z.enum(['with', 'without']).nullish().transform(none).catch(undefined);
const Filters = { ...Period, category: Category, source: Source, discount: Discount };
const Limit = z.coerce.number().int().min(1).max(20).catch(5);

const PERIOD_PROPS = {
  days: { type: 'integer', description: 'Any number of days back' },
  period: { type: 'string', enum: NAMED },
  from: { type: 'string', description: 'YYYY-MM-DD' },
  to: { type: 'string', description: 'YYYY-MM-DD, included' },
};
const FILTER_PROPS = {
  ...PERIOD_PROPS,
  category: { type: 'string', description: 'One product category' },
  source: { type: 'string', enum: ['online', 'manual'], description: 'manual = recorded by hand' },
  discount: { type: 'string', enum: ['with', 'without'], description: 'Sold with or without a discount' },
};

export interface ToolScope {
  db: Db;
  now: number;
  era: Era;
  /** What the page is set to, used when a question names no period. */
  pageDays: number;
  /** The one period the question names, which beats whatever the model passes. */
  asked: PeriodArgs | null;
  /** Names and emails are only for roles that may open Customers. */
  seesCustomers: boolean;
  role: Role;
  /** The admin's own routes, as this person, so what a role cannot open stays closed here too. */
  call: Call;
  /** The screen the question was asked from, e.g. /products/prd_1. */
  path: string;
}

export interface ToolResult {
  data: unknown;
  block: AssistantBlock | null;
  /** Something the shop has not filled in is holding the figures back, so the way to fix it is offered too. */
  needs?: 'cost prices';
}

export interface AssistantTool {
  description: string;
  /** What a role must be allowed to open. Left out when the tool checks for itself. */
  domain: Domain | null;
  status: string;
  properties: Record<string, unknown>;
  run: (scope: ToolScope, args: unknown) => Promise<ToolResult>;
}

type Where = { category?: string; source?: string; discount?: string; product?: string };
const scoped = (f: Where, span: Span) =>
  [
    span.label,
    f.category === ANALYTICS_UNCATEGORISED ? 'No category' : f.category && (f.category.length <= 4 ? f.category.toUpperCase() : words(f.category)),
    f.product && `“${f.product}”`,
    f.source && (f.source === 'online' ? 'On the shop' : 'Recorded by hand'),
    f.discount && (f.discount === 'with' ? 'Discounted' : 'Full price'),
  ]
    .filter(Boolean)
    .join(' · ');

/** Splits the period off the other inputs, so a tool cannot use one without the other. */
function when<T extends PeriodArgs>(scope: ToolScope, args: T) {
  const { days, period, from, to, ...filter } = args;
  const span = resolvePeriod(scope.asked ?? { days, period, from, to }, scope);
  return { span, filter, at: { now: scope.now, days: span.days, era: scope.era, range: span.range } };
}

const needsCost = (s: SoldFigures): Pick<ToolResult, 'needs'> => (s.units > s.costedUnits ? { needs: 'cost prices' } : {});

export function define<S extends z.ZodRawShape>(a: {
  description: string;
  domain?: Domain | null;
  status: string;
  properties: Record<string, unknown>;
  input: S;
  run: (scope: ToolScope, args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>;
}): AssistantTool {
  return { ...a, domain: a.domain === undefined ? 'analytics' : a.domain, run: (scope, args) => a.run(scope, z.object(a.input).parse(args)) };
}

function summary(data: ShopAnalytics, period: string, span: Span): ToolResult {
  const { totals: t, previous: was } = data;
  const profit = profitOf(data.profit);
  const rows = [
    { label: 'Item sales', value: naira(t.sales), change: change(t.sales, was?.sales) },
    { label: 'Discounts', value: naira(t.discounts) },
    ...(t.addOns ? [{ label: 'Add-ons', value: naira(t.addOns) }] : []),
    { label: 'Delivery', value: naira(t.delivery) },
    ...(t.tax ? [{ label: 'VAT', value: naira(t.tax) }] : []),
    { label: 'Customers paid', value: naira(t.charged), total: true },
    ...(t.refunded
      ? [
          { label: 'Refunded', value: naira(-t.refunded) },
          { label: 'You kept after refunds', value: naira(t.net), total: true },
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
  const note = join(costNote(data.profit), span.note);
  return {
    data: { period, figures: rows, ...(t.refunded ? {} : { refunds: 'none' }), changeMeans: was ? 'against the same length of time just before' : 'nothing to compare with', note },
    block: { kind: 'stats', title: 'Sales summary', period, rows, note },
    ...needsCost(data.profit),
  };
}

const DIMENSION_WORDS: Record<Dimension, string> = {
  product: 'product', category: 'category', state: 'state', city: 'city', country: 'country', source: 'where it was sold',
  sales_channel: 'sales channel', payment_method: 'payment method', hour: 'hour of the day', weekday: 'day of the week', week: 'week', month: 'month',
};
const IN_ORDER: Dimension[] = ['hour', 'weekday', 'week', 'month'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hourWords = (h: number) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;
const sayKey = (by: Dimension, key: string | null): string => {
  if (key === null) return by === 'category' ? 'No category' : 'Not recorded';
  switch (by) {
    case 'hour': return `${hourWords(Number(key))} to ${hourWords((Number(key) + 1) % 24)}`;
    case 'weekday': return WEEKDAYS[Number(key) - 1] ?? key;
    case 'week': return `Week of ${sayDay(key)}`;
    case 'month': return new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    case 'source': return key === 'online' ? 'On the shop' : 'Recorded by hand';
    case 'sales_channel':
    case 'payment_method': return words(key);
    default: return key;
  }
};
const productProp = { type: 'string', description: 'Part of a product name, to count only that product' };

export const TOOLS: Record<string, AssistantTool> = {
  sales_summary: define({
    description: 'Totals for one period: item sales, discounts, delivery, VAT, what customers paid, refunds, orders, items, average order, profit, margin, and the change from the period before.',
    status: 'Checking your sales',
    properties: FILTER_PROPS,
    input: Filters,
    run: async (scope, args) => {
      const { span, filter, at } = when(scope, args);
      return summary(await shopAnalytics(scope.db, { ...at, ...filter }), scoped(filter, span), span);
    },
  }),

  compare_periods: define({
    description: 'Two periods side by side with the change between them, such as this month against last month. Give each one a named period, or first and last days.',
    status: 'Comparing the two periods',
    properties: Object.fromEntries(
      ['first', 'second'].flatMap((which) => [
        [`${which}_period`, { type: 'string', enum: NAMED }],
        [`${which}_from`, { type: 'string', description: 'YYYY-MM-DD' }],
        [`${which}_to`, { type: 'string', description: 'YYYY-MM-DD, included' }],
      ]),
    ),
    input: { first_period: Period.period, first_from: Day, first_to: Day, second_period: Period.period, second_from: Day, second_to: Day },
    run: async (scope, a) => {
      if (!(a.first_period || a.first_from) || !(a.second_period || a.second_from)) throw new PeriodError('Give both periods to compare.');
      const [one, two] = await Promise.all(
        [
          { period: a.first_period, from: a.first_from, to: a.first_to },
          { period: a.second_period, from: a.second_from, to: a.second_to },
        ].map(async (args) => {
          const { span, at } = when({ ...scope, asked: null }, args);
          return { span, data: await shopAnalytics(scope.db, at) };
        }),
      );
      const [x, y] = [one!, two!];
      const [px, py] = [profitOf(x.data.profit), profitOf(y.data.profit)];
      const row = (label: string, first: number, second: number, say: (n: number) => string) => ({
        label, first: say(first), second: say(second), change: change(first, second) ?? 'No comparison',
      });
      const rows = [
        row('Item sales', x.data.totals.sales, y.data.totals.sales, naira),
        row('Customers paid', x.data.totals.charged, y.data.totals.charged, naira),
        row('Paid orders', x.data.totals.orders, y.data.totals.orders, String),
        row('Items sold', x.data.totals.items, y.data.totals.items, String),
        row('Average order', x.data.totals.averageOrder, y.data.totals.averageOrder, naira),
        ...(px.known && py.known ? [row('Profit', px.amount, py.amount, naira)] : []),
      ];
      const uneven = x.span.days !== y.span.days ? `The first covers ${count(x.span.days, 'day')} and the second ${count(y.span.days, 'day')}.` : undefined;
      const note = join(uneven, x.span.note ?? y.span.note);
      const period = `${x.span.label} against ${y.span.label}`;
      return {
        data: { first: x.span.label, second: y.span.label, changeMeans: 'the first against the second', figures: rows, note },
        block: {
          kind: 'table', title: 'Side by side', period, note,
          columns: [{ label: '' }, ...[x, y].map((s) => ({ label: s.span.label.split(' (')[0]!, numeric: true })), { label: 'Change', numeric: true }],
          rows: rows.map((r) => [r.label, r.first, r.second, r.change]),
        },
      };
    },
  }),

  sales_by_day: define({
    description: 'What customers paid each day, as a chart, with the best and quietest day.',
    status: 'Looking at each day',
    properties: FILTER_PROPS,
    input: Filters,
    run: async (scope, args) => {
      const { span, filter, at } = when(scope, args);
      const data = await shopAnalytics(scope.db, { ...at, ...filter });
      const last = lagosDay(span.range.to - 1);
      const first = args.period === 'all_time' || span.days > 1100 ? (data.revenueByDay[0]?.day ?? last) : lagosDay(span.range.from);
      const byDay = new Map(data.revenueByDay.map((d) => [d.day, d]));
      const length = Math.round((Date.parse(last) - Date.parse(first)) / DAY_MS) + 1;
      const rows = Array.from({ length }, (_, i) => {
        const day = shiftDay(first, i);
        const d = byDay.get(day);
        return { day, paid: d?.charged ?? 0, orders: d?.orders ?? 0 };
      });
      const sold = rows.filter((d) => d.orders > 0);
      const ranked = [...sold].sort((a, b) => b.paid - a.paid);
      const say = (d: (typeof rows)[number]) => ({ day: sayDay(d.day), paid: naira(d.paid), orders: d.orders });
      const period = scoped(filter, span);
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
          latestDaysWithSales: sold.slice(-14).map(say),
          note: span.note,
        },
        block:
          length === 1
            ? {
                kind: 'stats',
                title: 'Sales that day',
                period,
                note: span.note,
                rows: [
                  { label: 'Customers paid', value: naira(paid), total: true },
                  { label: 'Paid orders', value: String(orders) },
                ],
              }
            : { kind: 'days', title: 'Sales by day', period, days: rows, note: span.note },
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
      limit: { type: 'integer', description: '1 to 20, default 5' },
    },
    input: {
      ...Filters,
      by: z.enum(['sales', 'profit', 'units']).catch('sales'),
      order: z.enum(['best', 'worst']).catch('best'),
      search: Text,
      limit: Limit,
    },
    run: async (scope, { by, order, search, limit, ...args }) => {
      const { span, filter, at } = when(scope, args);
      const data = await shopAnalytics(scope.db, { ...at, ...filter });
      const period = scoped(filter, span);
      const asPage = !scope.asked?.period && !scope.asked?.from && PAGE_RANGES.find((d) => d === (scope.asked?.days ?? args.days ?? scope.pageDays));
      const wanted = search?.toLowerCase();
      const size = (p: SoldFigures) => (by === 'units' ? p.units : by === 'profit' ? profitOf(p).amount : p.gross - p.discount);
      const found = data.topProducts
        .filter((p) => !wanted || p.title.toLowerCase().includes(wanted) || p.sku.toLowerCase() === wanted)
        .filter((p) => by !== 'profit' || profitOf(p).known)
        .sort((a, b) => (order === 'best' ? size(b) - size(a) : size(a) - size(b)));
      const uncosted = by === 'profit' && data.topProducts.some((p) => p.units > p.costedUnits);
      const rows = found.slice(0, limit).map((p) => {
        const profit = profitOf(p);
        return {
          name: p.title,
          sales: naira(p.gross - p.discount),
          units: p.units,
          profit: profit.known ? profit.money : 'no cost price',
          margin: profit.known ? profit.margin : null,
          size: Math.max(0, size(p)),
          to: asPage && !args.from && !args.period ? `/analytics/products/${encodeURIComponent(p.variantId)}?days=${asPage}` : undefined,
        };
      });
      const note = join(by === 'profit' && found.length < data.topProducts.length && !wanted ? 'Products with no cost price are left out.' : undefined, span.note);
      return {
        data: { period, rankedBy: by, order, matches: found.length, products: rows.map(({ size: _s, to: _t, ...r }) => r), note },
        ...(uncosted ? { needs: 'cost prices' as const } : {}),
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

  break_down: define({
    description:
      'Sales, orders, customers, units and profit split by one thing: product, category, state, city, country, source (shop or by hand), sales_channel, payment_method, hour, weekday, week or month. Use for where, when, how and trend questions.',
    status: 'Breaking it down',
    properties: {
      split_by: { type: 'string', enum: Object.keys(DIMENSIONS) },
      rank_by: { type: 'string', enum: ['sales', 'profit', 'units', 'orders', 'customers'] },
      ...FILTER_PROPS,
      product: productProp,
    },
    input: {
      split_by: z.enum(Object.keys(DIMENSIONS) as [Dimension, ...Dimension[]]),
      rank_by: z.enum(['sales', 'profit', 'units', 'orders', 'customers']).catch('sales'),
      ...Filters,
      product: Text,
    },
    run: async (scope, { split_by: by, rank_by: rank, ...args }) => {
      const { span, filter } = when(scope, args);
      const found = await breakdown(scope.db, { range: span.range, by, ...filter });
      const period = scoped(filter, span);
      const size = (r: (typeof found)[number]) =>
        rank === 'sales' ? r.gross - r.discount : rank === 'profit' ? (profitOf(r).known ? profitOf(r).amount : 0) : r[rank];
      const total = found.reduce((sum, r) => sum + r.gross - r.discount, 0);
      const inOrder = IN_ORDER.includes(by);
      const sorted = found.sort((a, b) => (inOrder ? (a.key ?? '').localeCompare(b.key ?? '') : size(b) - size(a)));
      const shown = inOrder ? sorted.slice(-31) : sorted.slice(0, 15);
      const best = [...found].sort((a, b) => size(b) - size(a))[0];
      const say = (r: (typeof found)[number]) => {
        const profit = profitOf(r);
        const sales = r.gross - r.discount;
        return {
          name: sayKey(by, r.key), salesAfterDiscounts: naira(sales), share: percent(sales, total), orders: r.orders, customers: r.customers,
          units: r.units, profit: profit.known ? profit.money : 'no cost price', margin: profit.known ? profit.margin : null,
        };
      };
      const cut = found.length - shown.length;
      const note = join(cut > 0 ? `Showing ${shown.length} of ${found.length}.` : undefined, span.note);
      return {
        ...(rank === 'profit' && found.some((r) => r.units > r.costedUnits) ? { needs: 'cost prices' as const } : {}),
        data: { period, splitBy: DIMENSION_WORDS[by], rankedBy: rank, groups: found.length, highest: best ? sayKey(by, best.key) : null, rows: shown.map(say), note },
        block: shown.length
          ? {
              kind: 'bars',
              title: `${words(rank)} by ${DIMENSION_WORDS[by]}`,
              period,
              note,
              rows: shown.map((r) => {
                const d = say(r);
                const value = rank === 'sales' ? d.salesAfterDiscounts : rank === 'profit' ? d.profit : count(r[rank], rank.slice(0, -1));
                const sub = [rank !== 'sales' && d.salesAfterDiscounts, rank === 'sales' && `${d.share} of sales`, rank !== 'orders' && count(r.orders, 'order'), rank !== 'units' && count(r.units, 'item')];
                return { name: d.name, size: Math.max(0, size(r)), value, sub: sub.filter(Boolean).join(' · ') };
              }),
            }
          : null,
      };
    },
  }),

  customers: define({
    description: 'How many customers bought: total, new, returning, how many ordered more than once, and average spend. Can be narrowed to a product, category, source or discount.',
    status: 'Counting your customers',
    properties: { ...FILTER_PROPS, product: productProp },
    input: { ...Filters, product: Text },
    run: async (scope, args) => {
      const { span, filter } = when(scope, args);
      const c = await customerTotals(scope.db, { range: span.range, era: scope.era, ...filter });
      const period = scoped(filter, span);
      const note = join(
        c.nameless ? `${count(c.nameless, 'order was', 'orders were')} recorded with no email, so ${c.nameless === 1 ? 'its customer is' : 'their customers are'} not counted here.` : undefined,
        span.note,
      );
      const rows = [
        { label: 'Customers', value: String(c.customers), total: true },
        { label: 'New customers', value: String(c.fresh) },
        { label: 'Returning customers', value: String(c.customers - c.fresh) },
        { label: 'Ordered more than once', value: c.customers ? `${c.repeats} (${percent(c.repeats, c.customers)})` : '0' },
        { label: 'Orders they placed', value: String(c.orders) },
        { label: 'Spent after refunds', value: naira(c.spent) },
        { label: 'Average per customer', value: naira(c.customers ? Math.round(c.spent / c.customers) : 0) },
        ...(Object.values(filter).some(Boolean) ? [] : [{ label: 'All customers so far', value: String(c.ever) }]),
      ];
      return {
        data: { period, figures: rows, means: 'New means their first paid order falls in this period. Ordered more than once means within this period.', note },
        block: { kind: 'stats', title: 'Customers', period, rows, note },
      };
    },
  }),

  customer_list: define({
    description: 'Individual customers: the biggest spenders, the most frequent or the most recent, with what they bought. Use search for one person, or product and category for who bought something.',
    status: 'Looking through your customers',
    properties: {
      by: { type: 'string', enum: ['spent', 'orders', 'recent'] },
      search: { type: 'string', description: 'Part of a name or email' },
      limit: { type: 'integer', description: '1 to 20, default 5' },
      ...FILTER_PROPS,
      product: productProp,
    },
    input: { by: z.enum(['spent', 'orders', 'recent']).catch('spent'), search: Text, limit: Limit, ...Filters, product: Text },
    run: async (scope, { by, search, limit, ...args }) => {
      if (search && !scope.seesCustomers) return { data: { error: 'This person’s role cannot see customer names. Tell them so.' }, block: null };
      const { span, filter } = when(scope, args);
      const found = await customerList(scope.db, { range: span.range, by, search, limit, ...filter });
      const period = scoped(filter, span);
      const rows = found.people.map((p, i) => ({
        customer: scope.seesCustomers ? (p.name ?? p.email) : `Customer ${i + 1}`,
        spentAfterRefunds: naira(p.spent), orders: p.orders, items: p.items, lastOrder: sayDay(lagosDay(p.lastAt)), bought: p.bought,
      }));
      const note = join(scope.seesCustomers ? undefined : 'Names are hidden because your role cannot open Customers.', span.note);
      return {
        data: { period, rankedBy: by, matches: found.matches, customers: rows, note },
        block: rows.length
          ? {
              kind: 'table',
              title: search ? `Customers matching “${search}”` : by === 'spent' ? 'Top customers by spend' : by === 'orders' ? 'Most frequent customers' : 'Most recent customers',
              period,
              note,
              columns: [{ label: 'Customer' }, { label: 'Orders', numeric: true }, { label: 'Spent', numeric: true }, { label: 'Last order', numeric: true }],
              rows: rows.map((r) => [r.customer, String(r.orders), r.spentAfterRefunds, r.lastOrder]),
            }
          : null,
      };
    },
  }),

  order_list: define({
    description: 'Individual paid orders, the latest or the largest, with date, amount, items and status.',
    status: 'Looking through your orders',
    properties: {
      show: { type: 'string', enum: ['latest', 'largest'] },
      limit: { type: 'integer', description: '1 to 20, default 5' },
      ...PERIOD_PROPS,
      source: FILTER_PROPS.source,
    },
    input: { show: z.enum(['latest', 'largest']).catch('latest'), limit: Limit, ...Period, source: Source },
    run: async (scope, { show, limit, ...args }) => {
      const { span, filter } = when(scope, args);
      const period = scoped(filter, span);
      const rows = (await orderList(scope.db, { range: span.range, largest: show === 'largest', limit, ...filter })).map((o) => ({
        order: o.number,
        ...(scope.seesCustomers ? { customer: o.customer ?? 'Not recorded' } : {}),
        date: sayDay(lagosDay(o.paidAt)), items: o.items, customerPaid: naira(o.paid), refunded: o.refunded ? naira(o.refunded) : 'none', status: words(o.status),
      }));
      return {
        data: { period, show, orders: rows, note: span.note },
        block: rows.length
          ? {
              kind: 'table',
              title: show === 'largest' ? 'Largest orders' : 'Latest orders',
              period,
              note: span.note,
              columns: [{ label: 'Order' }, { label: 'Date' }, { label: 'Items', numeric: true }, { label: 'Paid', numeric: true }],
              rows: rows.map((r) => [r.order, r.date, String(r.items), r.customerPaid]),
            }
          : null,
      };
    },
  }),

  stock: define({
    description: 'Stock now, against how fast it sold in the period: what is running out, what is not selling, and what the stock cost.',
    status: 'Checking your stock',
    properties: {
      show: { type: 'string', enum: ['running_out', 'not_selling', 'all'], description: 'running_out = fewest days of stock left' },
      search: { type: 'string', description: 'Part of a product name' },
      limit: { type: 'integer', description: '1 to 20, default 10' },
      ...PERIOD_PROPS,
      category: FILTER_PROPS.category,
    },
    input: { show: z.enum(['running_out', 'not_selling', 'all']).catch('all'), search: Text, limit: Limit.catch(10), ...Period, category: Category },
    run: async (scope, { show, search, limit, ...args }) => {
      const { span, filter } = when(scope, args);
      const all = await stockList(scope.db, { range: span.range, search, category: filter.category === ANALYTICS_UNCATEGORISED ? '' : filter.category });
      const length = Math.max(1, (span.range.to - Math.max(span.range.from, scope.now - 3650 * DAY_MS)) / DAY_MS);
      const left = (r: (typeof all)[number]) => (r.sold > 0 ? Math.max(0, Math.floor(r.available / (r.sold / length))) : null);
      const picked = all
        .filter((r) => (show === 'not_selling' ? r.sold === 0 && r.available > 0 : show === 'running_out' ? r.available <= 5 || r.sold > 0 : true))
        .sort((a, b) => (show === 'running_out' ? (left(a) ?? Infinity) - (left(b) ?? Infinity) || a.available - b.available : show === 'not_selling' ? b.available - a.available : a.available - b.available));
      const costed = all.filter((r) => r.cost !== null);
      const rows = picked.slice(0, limit).map((r) => ({ product: r.name, inStock: r.available, soldInPeriod: r.sold, lastsAbout: left(r) === null ? 'no sales to judge by' : count(left(r)!, 'day') }));
      const period = `Stock now, with sales from: ${scoped({ category: filter.category }, span)}`;
      const note = join(picked.length > rows.length ? `Showing ${rows.length} of ${picked.length}.` : undefined, span.note);
      return {
        data: {
          period, show, matches: picked.length, products: rows,
          totals: {
            unitsInStock: all.reduce((sum, r) => sum + Math.max(0, r.available), 0),
            outOfStock: all.filter((r) => r.available <= 0).length,
            stockCost: costed.length ? naira(costed.reduce((sum, r) => sum + Math.max(0, r.onHand) * r.cost!, 0)) : 'no cost prices',
            versionsWithNoCostPrice: all.length - costed.length,
          },
          note,
        },
        block: rows.length
          ? {
              kind: 'table',
              title: show === 'running_out' ? 'Running out' : show === 'not_selling' ? 'Not selling' : 'Stock',
              period,
              note,
              columns: [{ label: 'Product' }, { label: 'In stock', numeric: true }, { label: 'Sold', numeric: true }, { label: 'Lasts', numeric: true }],
              rows: rows.map((r) => [r.product, String(r.inStock), String(r.soldInPeriod), r.lastsAbout === 'no sales to judge by' ? 'Not known' : r.lastsAbout]),
            }
          : null,
      };
    },
  }),

  discounts: define({
    description: 'Every discount used: how often, how much it took off, the sales it came with, and how discounted sales compare with full price sales.',
    status: 'Checking your discounts',
    properties: { ...PERIOD_PROPS, category: FILTER_PROPS.category },
    input: { ...Period, category: Category },
    run: async (scope, args) => {
      const { span, filter, at } = when(scope, args);
      const [used, all] = await Promise.all([discountAnalytics(scope.db, { ...at, ...filter }), shopAnalytics(scope.db, { ...at, ...filter })]);
      const period = scoped(filter, span);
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
        data: { period, discounted: side(all.discountSplit.with), fullPrice: side(all.discountSplit.without), discounts: rows, note: span.note },
        block: rows.length
          ? {
              kind: 'table',
              title: 'Discounts used',
              period,
              note: span.note,
              columns: [{ label: 'Discount' }, { label: 'Orders', numeric: true }, { label: 'Took off', numeric: true }, { label: 'Sales', numeric: true }],
              rows: rows.map((r) => [r.name, String(r.orders), r.tookOff, r.salesWithIt]),
            }
          : null,
      };
    },
  }),

  order_statuses: define({
    description: 'How many orders were placed and how many are pending, paid, fulfilled, cancelled or refunded, plus how long orders take to be sent.',
    status: 'Checking your orders',
    properties: { ...PERIOD_PROPS, source: FILTER_PROPS.source },
    input: { ...Period, source: Source },
    run: async (scope, args) => {
      const { span, filter, at } = when(scope, args);
      const [data, speed] = await Promise.all([shopAnalytics(scope.db, { ...at, ...filter }), sendingSpeed(scope.db, span.range)]);
      const period = scoped(filter, span);
      const total = data.ordersByStatus.reduce((sum, s) => sum + s.count, 0);
      const rows = data.ordersByStatus.map((s) => ({ name: words(s.status), size: s.count, value: `${s.count} · ${percent(s.count, total)}` }));
      const hours = speed.averageMs === null ? null : speed.averageMs / 3_600_000;
      return {
        data: {
          period, ordersPlaced: total, statuses: data.ordersByStatus.map((s) => ({ status: words(s.status), orders: s.count, share: percent(s.count, total) })),
          shopOrdersSent: speed.sent, shopOrdersPaidAndNotSent: speed.waiting,
          averageTimeFromPaidToSent: hours === null ? 'not known' : hours < 48 ? count(Math.round(hours), 'hour') : count(Math.round(hours / 24), 'day'),
          note: span.note,
        },
        block: total ? { kind: 'donut', title: 'Orders by status', period, rows, note: span.note } : null,
      };
    },
  }),

  how_customers_found_us: define({
    description: 'What buyers answered when asked where they heard about the shop.',
    status: 'Reading buyers’ answers',
    properties: PERIOD_PROPS,
    input: Period,
    run: async (scope, args) => {
      const { span } = when(scope, args);
      const found = await surveyResults(scope.db, { ...span.range, withEmails: false });
      const period = span.label;
      const rows = found.sources.slice(0, 12).map((s) => ({ name: s.answer, people: s.people, orders: s.orders, spentSinceFirstOrder: naira(s.spent) }));
      return {
        data: { period, answers: rows, buyersOnTheShop: found.paid, ofThoseAnswered: found.answered, note: span.note },
        block: rows.length
          ? {
              kind: 'bars',
              title: 'How customers found you',
              period,
              note: span.note,
              rows: rows.map((r) => ({ name: r.name, size: r.people, value: count(r.people, 'person', 'people'), sub: `${r.spentSinceFirstOrder} spent` })),
            }
          : null,
      };
    },
  }),
};
