import { useEffect, useState, type ReactNode } from 'react';
import { BarChart3, Lock, Receipt } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ANALYTICS_CURRENCY,
  ANALYTICS_DEFAULT_DAYS,
  ANALYTICS_UNCATEGORISED,
  type AnalyticsCategoryRow,
  type AnalyticsDay,
  type AnalyticsDays,
  type AnalyticsFilter,
  type DiscountSide,
  type SaleRow,
  type ShopAnalytics,
  type SoldFigures,
} from '../../data/api-shop-analytics';
import { getSession } from '../../data/session';
import { hasDomain, type Domain } from '../../../shared/roles';
import { money, shortDate } from '../lib/format';
import { DataTable, type Column } from './DataTable';
import { SelectField } from './Field';
import { PageHeader } from './Page';
import { Button, EmptyState } from './primitives';

/* ── numbers ── */

/** Naira without a trailing `.00`, so figures fit a phone. */
export const naira = (minor: number): string => money(minor, ANALYTICS_CURRENCY).replace(/\.00$/, '');
export const minus = (minor: number): string => (minor === 0 ? naira(0) : `−${naira(Math.abs(minor))}`);
const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
/** A chart axis label, from major units: 1200000 reads ₦1.2M. */
export const axisNaira = (major: number): string => `₦${COMPACT.format(major)}`;
export const percent = (part: number, whole: number): string =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—';
export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Profit after discounts, over the units whose cost is known. */
export function profitOf(s: SoldFigures) {
  const sales = s.costedGross - s.costedDiscount;
  const profit = sales - s.cost;
  return {
    known: s.costedUnits > 0,
    sales,
    profit,
    margin: percent(profit, sales),
    fullPriceMargin: percent(s.costedGross - s.cost, s.costedGross),
    uncosted: s.units - s.costedUnits,
  };
}

export function ProfitText({ of, plain = false }: { of: SoldFigures; plain?: boolean }) {
  const p = profitOf(of);
  if (!p.known) return <span className="muted">No cost set</span>;
  return (
    <span className="num" style={p.profit < 0 ? { color: 'var(--critical)' } : undefined}>
      {p.profit < 0 ? minus(p.profit) : naira(p.profit)}
      {plain ? null : <span className="muted"> · {p.margin}</span>}
    </span>
  );
}

/* ── who may look, and what they are looking at ── */

export function useCan(domain: Domain): boolean {
  const session = getSession();
  const viewer = 'user' in session ? session.user : null;
  return viewer !== null && hasDomain(viewer.role, domain);
}

export function NoAnalytics({ title }: { title: string }) {
  return (
    <div className="page">
      <PageHeader icon={<BarChart3 />} title={title} />
      <div className="card">
        <EmptyState icon={<Lock />} title="You don’t have access to this" body="Ask the owner to give you access to analytics." />
      </div>
    </div>
  );
}

const DAYS: AnalyticsDays[] = [7, 30, 90, 365];
const KEYS = ['category', 'source', 'discount'] as const;

/** The filters live in the address, so they follow you between analytics pages. */
export function useAnalyticsFilter() {
  const [params, setParams] = useSearchParams();
  const asked = Number(params.get('days')) as AnalyticsDays;
  const filter: AnalyticsFilter = { days: DAYS.includes(asked) ? asked : ANALYTICS_DEFAULT_DAYS };
  for (const key of KEYS) filter[key] = params.get(key) ?? undefined;
  const set = (patch: Partial<Record<'days' | (typeof KEYS)[number], string>>) =>
    setParams(
      (was) => {
        const next = new URLSearchParams(was);
        for (const [key, value] of Object.entries(patch)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true },
    );
  const text = params.toString();
  return { filter, set, search: text ? `?${text}` : '', key: text };
}
export type FilterState = ReturnType<typeof useAnalyticsFilter>;

export const periodWords = (days: AnalyticsDays): string => (days === 365 ? 'the last year' : `the last ${days} days`);

export function DaysField({ state }: { state: FilterState }) {
  return (
    <SelectField label="Period" value={String(state.filter.days)} onChange={(e) => state.set({ days: e.target.value })}>
      <option value="7">Last 7 days</option>
      <option value="30">Last 30 days</option>
      <option value="90">Last 90 days</option>
      <option value="365">Last year</option>
    </SelectField>
  );
}

export function AnalyticsFilters({
  state,
  data,
  hideCategory = false,
}: {
  state: FilterState;
  data: ShopAnalytics | null;
  hideCategory?: boolean;
}) {
  const { filter, set } = state;
  const categories: AnalyticsCategoryRow[] = data?.byCategory ?? [];
  const keys = categories.map((row) => row.key ?? ANALYTICS_UNCATEGORISED);
  const discounts = data?.discountOptions ?? [];
  const fixed = ['with', 'without'];
  const filtered = KEYS.some((key) => filter[key] && !(hideCategory && key === 'category'));
  return (
    <div className="card">
      <div className="card__body stack">
        <div className="an__filters">
          <DaysField state={state} />
          {hideCategory ? null : (
            <SelectField label="Category" value={filter.category ?? ''} onChange={(e) => set({ category: e.target.value })}>
              <option value="">All categories</option>
              {filter.category && !keys.includes(filter.category) ? (
                <option value={filter.category}>{filter.category}</option>
              ) : null}
              {categories.map((row, i) => (
                <option key={keys[i]} value={keys[i]}>
                  {row.name ?? 'No category'}
                </option>
              ))}
            </SelectField>
          )}
          <SelectField label="Discount" value={filter.discount ?? ''} onChange={(e) => set({ discount: e.target.value })}>
            <option value="">All prices</option>
            <option value="with">Any discount</option>
            <option value="without">Full price only</option>
            {filter.discount && !fixed.includes(filter.discount) && !discounts.some((d) => d.key === filter.discount) ? (
              <option value={filter.discount}>{filter.discount.replace(/^code:/, '')}</option>
            ) : null}
            {discounts.map((d) => (
              <option key={d.key} value={d.key}>
                {d.name}
              </option>
            ))}
          </SelectField>
          <SelectField label="Sold" value={filter.source ?? ''} onChange={(e) => set({ source: e.target.value })}>
            <option value="">Everywhere</option>
            <option value="online">On the shop</option>
            <option value="manual">By hand</option>
          </SelectField>
        </div>
        {filtered ? (
          <div>
            <Button tone="plain" onClick={() => set({ category: '', source: '', discount: '' })}>
              Clear filters
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ── pieces ── */

export interface Tile {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  /** This period and the one before it. */
  now?: number;
  before?: number | null;
}

export function Tiles({ tiles, loading, days }: { tiles: Tile[]; loading: boolean; days: AnalyticsDays }) {
  return (
    <div className={tiles.length === 4 ? 'stats' : 'stats stats--three'}>
      {tiles.map((tile) => (
        <div key={tile.label} className="card stats__tile">
          <div className="muted stats__label">{tile.label}</div>
          {loading ? (
            <span className="skel" style={{ width: '5rem', height: '1rem', marginTop: 6 }} />
          ) : (
            <>
              <div className="num stats__num">{tile.value}</div>
              {tile.hint ? <div className="muted stats__hint">{tile.hint}</div> : null}
              {tile.now !== undefined && tile.before != null && tile.before > 0 ? (
                <div className="an__delta">
                  {tile.now === tile.before
                    ? 'Same as'
                    : `${tile.now > tile.before ? '↑' : '↓'} ${Math.round((Math.abs(tile.now - tile.before) / tile.before) * 100)}% vs`}{' '}
                  {days === 365 ? 'year' : `${days} days`} before
                </div>
              ) : null}
            </>
          )}
        </div>
      ))}
    </div>
  );
}

export interface Bar {
  key: string;
  name: string;
  size: number;
  value: ReactNode;
  sub?: ReactNode;
  to?: string;
}

/** Ranked bars as plain rows: long names and big figures stay readable on a phone. */
export function BarList({ rows }: { rows: Bar[] }) {
  const most = Math.max(1, ...rows.map((r) => r.size));
  return (
    <ul className="bars">
      {rows.map((row) => {
        const inner = (
          <>
            <span className="bars__top">
              <span className="bars__name">{row.name}</span>
              <span className="bars__value num">{row.value}</span>
            </span>
            <span className="bars__track" aria-hidden="true">
              <i style={{ width: `${row.size > 0 ? Math.max(2, (row.size / most) * 100) : 0}%` }} />
            </span>
            {row.sub ? <span className="bars__sub">{row.sub}</span> : null}
          </>
        );
        return (
          <li key={row.key}>
            {row.to ? (
              <Link className="bars__row" to={row.to}>
                {inner}
              </Link>
            ) : (
              <div className="bars__row">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function Versus({ split }: { split: { with: DiscountSide; without: DiscountSide } }) {
  const sides = [split.with, split.without];
  const profits = sides.map(profitOf);
  const row = (label: string, cells: ReactNode[], total = false) => (
    <tr className={total ? 'is-total' : undefined}>
      <th scope="row">{label}</th>
      {cells.map((cell, i) => (
        <td key={i} className="num">
          {cell}
        </td>
      ))}
    </tr>
  );
  return (
    <table className="versus">
      <thead>
        <tr>
          <td />
          <th scope="col">Discounted</th>
          <th scope="col">Full price</th>
        </tr>
      </thead>
      <tbody>
        {row('Items', sides.map((s) => s.units))}
        {row('Item prices', sides.map((s) => naira(s.gross)))}
        {row('Discount', sides.map((s) => minus(s.discount)))}
        {row('Sales', sides.map((s) => naira(s.gross - s.discount)), true)}
        {row('Profit', profits.map((p) => (p.known ? (p.profit < 0 ? minus(p.profit) : naira(p.profit)) : '—')))}
        {row('Margin', profits.map((p) => (p.known ? p.margin : '—')), true)}
      </tbody>
    </table>
  );
}

/** The one sentence the owner asked for: what discounts did to profit. */
export function discountEffect(s: SoldFigures): string {
  const p = profitOf(s);
  if (!p.known) return 'Add cost prices to your products to see how discounts change your profit.';
  if (s.costedDiscount === 0) return 'No discounts came off these items.';
  return `Discounts took ${naira(s.costedDiscount)} off your profit. Your margin is ${p.margin}. At full price it would be ${p.fullPriceMargin}.`;
}

export function costNote(s: SoldFigures): string | null {
  const p = profitOf(s);
  const parts: string[] = [];
  if (p.uncosted > 0) parts.push(`${plural(p.uncosted, 'item has', 'items have')} no cost price, so profit leaves them out.`);
  if (s.estimatedUnits > 0) parts.push(`${plural(s.estimatedUnits, 'older sale uses', 'older sales use')} today’s cost.`);
  return parts.length ? parts.join(' ') : null;
}

export function SalesTable({
  title,
  rows,
  loading,
  showItem = false,
}: {
  title: ReactNode;
  rows: SaleRow[];
  loading: boolean;
  showItem?: boolean;
}) {
  const canOpen = useCan('orders');
  const columns: Column<SaleRow>[] = [
    {
      key: 'sale',
      header: 'Sale',
      primary: true,
      render: (r) => (
        <span style={{ display: 'grid', gap: 2, minWidth: 0 }}>
          <strong>{showItem ? r.title : shortDate(r.paidAt)}</strong>
          <span className="muted" style={{ fontSize: 'var(--t-sm)' }}>
            {showItem ? `${shortDate(r.paidAt)} · ` : ''}
            {r.orderNumber} · {plural(r.qty, 'item')}
          </span>
        </span>
      ),
    },
    {
      key: 'discount',
      header: 'Discount',
      label: 'Discount',
      mobile: 'keep',
      render: (r) =>
        r.discountNames.length === 0 ? (
          <span className="muted">None</span>
        ) : (
          <span>
            {r.discountNames.join(' + ')} <span className="num muted">{r.discount > 0 ? minus(r.discount) : 'Free delivery'}</span>
          </span>
        ),
    },
    {
      key: 'paid',
      header: 'Sold for',
      label: 'Sold for',
      numeric: true,
      mobile: 'keep',
      render: (r) => <strong className="num">{naira(r.gross - r.discount)}</strong>,
    },
    {
      key: 'profit',
      header: 'Profit',
      label: 'Profit',
      numeric: true,
      mobile: 'keep',
      render: (r) =>
        r.profit === null ? (
          <span className="muted">No cost set</span>
        ) : (
          <span className="num" style={r.profit < 0 ? { color: 'var(--critical)' } : undefined}>
            {r.profit < 0 ? minus(r.profit) : naira(r.profit)}
          </span>
        ),
    },
  ];
  return (
    <DataTable
      caption={showItem ? 'Discounted sales' : 'Item sales'}
      title={title}
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id}
      hrefFor={canOpen ? (r) => `/orders/${r.orderId}` : undefined}
      loading={loading}
      empty={<EmptyState icon={<Receipt />} title="No sales to show" body="Try a longer period or clear a filter." />}
      footer={rows.length === 50 ? <div className="tfoot"><span>The latest 50 sales.</span></div> : null}
    />
  );
}

/* ── charts ── */

export function useNarrow(): boolean {
  const query = '(max-width: 40rem)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setNarrow(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return narrow;
}

const DAY_MS = 86_400_000;
const WAT_MS = 3_600_000;

/** Every day in the window in West Africa time, with quiet days filled in. */
export function calendarDays(generatedAt: number, days: number): string[] {
  return Array.from({ length: days + 1 }, (_, i) =>
    new Date(generatedAt - (days - i) * DAY_MS + WAT_MS).toISOString().slice(0, 10),
  );
}

export function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? day
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function cssColour(token: string, fallback: string): string {
  return window.getComputedStyle(document.documentElement).getPropertyValue(token).trim() || fallback;
}

export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const tooltipRow = (label: string, amount: string, strong = false): string =>
  `<div style="display:flex;justify-content:space-between;gap:16px;${strong ? 'font-weight:600' : ''}"><span>${esc(label)}</span><span>${esc(amount)}</span></div>`;

/** Axes that never collide: short amounts, few ticks, days that skip when tight. */
export function dayAxes(days: string[], narrow: boolean) {
  const label = { fontSize: narrow ? 11 : 12 };
  return {
    xAxis: {
      type: 'category',
      data: days,
      axisLabel: { ...label, formatter: dayLabel, hideOverlap: true },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      splitNumber: narrow ? 3 : 5,
      axisLabel: { ...label, formatter: axisNaira },
      splitLine: { lineStyle: { opacity: 0.4 } },
    },
  };
}

const QUIET: Omit<AnalyticsDay, 'day'> = {
  sales: 0, discounts: 0, delivery: 0, tax: 0, charged: 0, refunded: 0, net: 0, orders: 0, manual: { charged: 0, orders: 0 },
};

export function salesByDayOption(data: ShopAnalytics, narrow: boolean) {
  const byDay = new Map(data.revenueByDay.map((d) => [d.day, d]));
  const days = calendarDays(data.generatedAt, data.days);
  const rows = days.map((day) => byDay.get(day) ?? { day, ...QUIET });
  const accent = cssColour('--accent', '#2e2a6b');
  const grey = cssColour('--ink-disabled', '#b5b5b5');
  const hand = '#b26b00';
  const bar = (name: string, pick: (d: AnalyticsDay) => number, color: string) => ({
    name,
    type: 'bar',
    stack: 'charged',
    barMaxWidth: 24,
    itemStyle: { color },
    data: rows.map((d) => ({ value: pick(d) / 100, day: d })),
  });
  const some = (pick: (d: AnalyticsDay) => number) => rows.some((d) => pick(d) !== 0);
  return {
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const first = (Array.isArray(params) ? params[0] : params) as { data?: { day?: AnalyticsDay } };
        const d = first?.data?.day;
        if (!d) return '';
        return [
          `<div style="font-weight:600;margin-bottom:4px">${esc(dayLabel(d.day))} · ${plural(d.orders, 'order')}</div>`,
          tooltipRow('Item prices', naira(d.sales)),
          d.discounts ? tooltipRow('Discounts', minus(d.discounts)) : '',
          d.addOns ? tooltipRow('Add-ons', naira(d.addOns)) : '',
          d.delivery ? tooltipRow('Delivery', naira(d.delivery)) : '',
          d.tax ? tooltipRow('VAT', naira(d.tax)) : '',
          tooltipRow('Customers paid', naira(d.charged), true),
          d.refunded ? tooltipRow('Refunded', minus(d.refunded)) : '',
          d.manual.charged ? tooltipRow('Recorded by hand', naira(d.manual.charged)) : '',
        ].join('');
      },
    },
    legend: { top: 0, left: 0, icon: 'circle', itemWidth: 10, itemHeight: 10, itemGap: 14, textStyle: { fontSize: 12 } },
    grid: { left: 4, right: 20, top: narrow ? 60 : 40, bottom: narrow ? 8 : 48, containLabel: true },
    ...dayAxes(days, narrow),
    dataZoom: narrow ? [] : [{ type: 'slider', height: 16, bottom: 8, showDetail: false }],
    series: [
      bar('Sales', (d) => d.sales + d.discounts, accent),
      ...(some((d) => d.delivery + (d.addOns ?? 0)) ? [bar('Delivery and add-ons', (d) => d.delivery + (d.addOns ?? 0), grey)] : []),
      ...(some((d) => d.tax) ? [bar('VAT', (d) => d.tax, cssColour('--border', '#e3e3e3'))] : []),
      ...(some((d) => d.manual.charged)
        ? [
            {
              name: 'By hand',
              type: 'line',
              symbol: 'circle',
              symbolSize: 9,
              showAllSymbol: true,
              lineStyle: { width: 0 },
              itemStyle: { color: hand, borderColor: '#ffffff', borderWidth: 2 },
              data: rows.map((d) => ({ value: d.manual.charged ? d.manual.charged / 100 : null, day: d })),
            },
          ]
        : []),
    ],
  };
}

export const ChartSkeleton = ({ height = '16rem' }: { height?: string }) => (
  <span className="skel" style={{ width: '100%', height }} aria-hidden="true" />
);
