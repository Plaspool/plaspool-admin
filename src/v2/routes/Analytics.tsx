import { useMemo, type ReactNode } from 'react';
import { BarChart3 } from 'lucide-react';
import {
  ANALYTICS_UNCATEGORISED,
  analyticsApi,
  type AnalyticsBreakdownRow,
  type AnalyticsStatusRow,
} from '../../data/api-shop-analytics';
import { useAsync } from '../lib/useAsync';
import { humanise } from '../lib/format';
import { paymentMethodLabel, salesChannelLabel } from './manual-order-copy';
import {
  AnalyticsFilters, BarList, ChartSkeleton, NoAnalytics, Tiles, Versus,
  costNote, discountEffect, esc, minus, naira, percent, periodWords, plural, profitOf, salesByDayOption,
  useAnalyticsFilter, useCan, useNarrow,
} from '../ui/analytics';
import { Card } from '../ui/Card';
import { Defs, type DefRow } from '../ui/Defs';
import { EChart } from '../ui/EChart';
import { PageHeader } from '../ui/Page';
import { Banner, Button, ButtonLink } from '../ui/primitives';

const STATUS_COLOURS: Record<string, string> = {
  fulfilled: '#0c5132',
  paid: '#00527c',
  pending: '#b26b00',
  refunded: '#8e1f0b',
  partially_refunded: '#c4573f',
};

function statusOption(rows: AnalyticsStatusRow[]) {
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      formatter: (p: unknown) => {
        const { name = '', value = 0 } = p as { name?: string; value?: number };
        return `${esc(name)}: ${value}`;
      },
    },
    series: [
      {
        type: 'pie',
        radius: ['58%', '86%'],
        label: { show: false },
        labelLine: { show: false },
        itemStyle: { borderColor: '#ffffff', borderWidth: 2 },
        data: rows.map((s) => ({
          name: humanise(s.status),
          value: s.count,
          itemStyle: { color: STATUS_COLOURS[s.status] ?? '#8a8782' },
        })),
      },
    ],
  };
}

const Note = ({ children }: { children: ReactNode }) => <p className="an__note">{children}</p>;
const Nothing = () => <Note>Nothing here for this period.</Note>;

function Breakdown({ title, rows, label }: { title: string; rows: AnalyticsBreakdownRow[]; label: (v: string | null) => string }) {
  if (rows.length === 0) return null;
  return (
    <div className="stack stack--tight">
      <strong>{title}</strong>
      <Defs
        rows={rows.map((row) => ({
          label: `${row.key === null ? 'Not recorded' : label(row.key)} · ${plural(row.orders, 'order')}`,
          value: <span className="num">{naira(row.charged)}</span>,
        }))}
      />
    </div>
  );
}

export default function Analytics() {
  const allowed = useCan('analytics');
  const narrow = useNarrow();
  const state = useAnalyticsFilter();
  const { filter, search, key } = state;
  const { data, error, loading, reload } = useAsync(
    (signal) => (allowed ? analyticsApi.get(filter, signal) : Promise.resolve(null)),
    [key, allowed],
  );
  const { data: heard } = useAsync(
    (signal) => (allowed ? analyticsApi.heardFrom(filter.days, signal) : Promise.resolve(null)),
    [filter.days, allowed],
  );
  const dayOption = useMemo(() => (data ? salesByDayOption(data, narrow) : null), [data, narrow]);
  const pieOption = useMemo(() => statusOption(data?.ordersByStatus ?? []), [data]);

  if (!allowed) return <NoAnalytics title="Analytics" />;

  const waiting = loading || data === null;
  const t = data?.totals;
  const was = data?.previous;
  const given = Math.abs(t?.discounts ?? 0);
  const figures = data?.profit;
  const profit = figures ? profitOf(figures) : null;
  const withDiscount = data?.discountSplit.with;

  const receipt: DefRow[] = t
    ? [
        { label: 'Item prices', value: naira(t.sales) },
        { label: 'Discounts', value: minus(t.discounts) },
        ...(t.addOns ? [{ label: 'Add-ons', value: naira(t.addOns) }] : []),
        { label: 'Delivery', value: naira(t.delivery) },
        ...(t.tax ? [{ label: 'VAT', value: naira(t.tax) }] : []),
        { label: 'Customers paid', value: naira(t.charged), total: true },
        ...(t.refunded
          ? [
              { label: 'Refunded', value: <span style={{ color: 'var(--critical)' }}>{minus(t.refunded)}</span> },
              { label: 'You kept', value: naira(t.net), total: true },
            ]
          : []),
        ...(t.deliveryWaived ? [{ label: 'Free delivery you gave', value: naira(t.deliveryWaived) }] : []),
      ].map((row) => ({ ...row, value: <span className="num">{row.value}</span> }))
    : [];

  const categories = data?.byCategory ?? [];
  const categoryTotal = categories.reduce((sum, row) => sum + row.gross - row.discount, 0);
  const statusTotal = (data?.ordersByStatus ?? []).reduce((sum, row) => sum + row.count, 0);
  const manual = data?.bySource.find((r) => r.source === 'manual');
  const online = data?.bySource.find((r) => r.source === 'online');

  return (
    <div className="page">
      <PageHeader icon={<BarChart3 />} title="Analytics" subtitle={`Paid orders from ${periodWords(filter.days)}. Profit is after discounts.`} />
      <AnalyticsFilters state={state} data={data} />

      {error ? (
        <Banner tone="critical" title="Couldn’t load analytics" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : (
        <>
          <Tiles
            days={filter.days}
            loading={waiting}
            tiles={[
              { label: 'Item sales', value: naira(t?.sales ?? 0), hint: 'Before discounts', now: t?.sales, before: was?.sales },
              {
                label: 'Profit',
                value: profit?.known ? (profit.profit < 0 ? minus(profit.profit) : naira(profit.profit)) : '—',
                hint: profit?.known ? `${profit.margin} margin` : 'Add cost prices to see this',
                now: profit?.known ? profit.profit : undefined,
                before: was?.costed ? was.profit : null,
              },
              {
                label: 'Discounts given',
                value: naira(given),
                hint: `On ${plural(withDiscount?.orders ?? 0, 'order')}`,
                now: given,
                before: was?.discount,
              },
              { label: 'Paid orders', value: t?.orders ?? 0, now: t?.orders, before: was?.orders },
              { label: 'Average order', value: t?.orders ? naira(Math.round(t.averageOrder / 100) * 100) : '—', now: t?.averageOrder, before: was?.averageOrder },
              { label: 'Items sold', value: t?.items ?? 0, now: t?.items, before: was?.items },
            ]}
          />

          <Card title="Sales by day">
            {waiting || !dayOption ? (
              <ChartSkeleton height="20rem" />
            ) : (
              <EChart
                option={dayOption}
                height={narrow ? '17rem' : '21rem'}
                ariaLabel={`Sales per day over ${periodWords(filter.days)}, in naira.`}
              />
            )}
          </Card>

          <div className="an__cards">
            <Card title="Discounts and profit" action={<ButtonLink to={`/analytics/discounts${search}`}>See discounts</ButtonLink>}>
              {waiting || !data ? (
                <ChartSkeleton />
              ) : (
                <>
                  <Versus split={data.discountSplit} />
                  <Note>
                    {discountEffect(data.profit)} {costNote(data.profit)}
                  </Note>
                </>
              )}
            </Card>

            <Card title="Best sellers" action={<ButtonLink to={`/analytics/products${search}`}>See all</ButtonLink>}>
              {waiting || !data ? (
                <ChartSkeleton />
              ) : data.topProducts.length === 0 ? (
                <Nothing />
              ) : (
                <BarList
                  rows={data.topProducts.slice(0, 5).map((p) => ({
                    key: p.variantId,
                    name: p.title,
                    size: p.gross - p.discount,
                    value: naira(p.gross - p.discount),
                    sub: `${plural(p.units, 'sold', 'sold')}${profitOf(p).known ? ` · ${profitOf(p).margin} margin` : ''}`,
                    to: `/analytics/products/${encodeURIComponent(p.variantId)}${search}`,
                  }))}
                />
              )}
            </Card>

            <Card title="Sales by category">
              {waiting ? (
                <ChartSkeleton />
              ) : categories.length === 0 ? (
                <Nothing />
              ) : (
                <BarList
                  rows={categories.map((row) => {
                    const sales = row.gross - row.discount;
                    const p = profitOf(row);
                    return {
                      key: row.key ?? ANALYTICS_UNCATEGORISED,
                      name: row.name ?? 'No category',
                      size: sales,
                      value: naira(sales),
                      sub: `${percent(sales, categoryTotal)} of sales · ${plural(row.units, 'sold', 'sold')}${p.known ? ` · ${p.margin} margin` : ''}`,
                    };
                  })}
                />
              )}
            </Card>

            <Card title="Where the money went">
              {waiting ? (
                <ChartSkeleton />
              ) : (
                <>
                  <Defs rows={receipt} />
                  {data?.moneyAllocated ? (
                    <Note>Delivery and refunds are shared across the items in each order, so small roundings can show.</Note>
                  ) : null}
                </>
              )}
            </Card>

            <Card title="Orders by status">
              {waiting || !data ? (
                <ChartSkeleton />
              ) : statusTotal === 0 ? (
                <Nothing />
              ) : (
                <>
                  <EChart option={pieOption} height="11rem" ariaLabel="Orders by status." />
                  <Defs
                    rows={data.ordersByStatus.map((s) => ({
                      label: (
                        <>
                          <span aria-hidden="true" style={{ color: STATUS_COLOURS[s.status] ?? '#8a8782' }}>●</span> {humanise(s.status)}
                        </>
                      ),
                      value: (
                        <span className="num">
                          {s.count} <span className="muted">· {percent(s.count, statusTotal)}</span>
                        </span>
                      ),
                    }))}
                  />
                </>
              )}
            </Card>

            <Card title="How customers found you" action={<ButtonLink to={`/analytics/heard-from?days=${filter.days}`}>See answers</ButtonLink>}>
              {!heard ? (
                <ChartSkeleton height="8rem" />
              ) : heard.sources.length === 0 ? (
                <Note>
                  {heard.settings.enabled ? 'No answers yet. Buyers are asked right after they pay.' : 'The question is switched off.'}
                </Note>
              ) : (
                <BarList
                  rows={heard.sources.slice(0, 5).map((s) => ({
                    key: s.answer,
                    name: s.answer,
                    size: s.people,
                    value: plural(s.people, 'person', 'people'),
                  }))}
                />
              )}
            </Card>

            {manual ? (
              <Card title="Shop and hand-recorded sales">
                <Defs
                  rows={[
                    { label: `On the shop · ${plural(online?.orders ?? 0, 'order')}`, value: <span className="num">{naira(online?.charged ?? 0)}</span> },
                    { label: `By hand · ${plural(manual.orders, 'order')}`, value: <span className="num">{naira(manual.charged)}</span> },
                  ]}
                />
                <Breakdown title="Where they came from" rows={data?.manualByChannel ?? []} label={salesChannelLabel} />
                <Breakdown title="How they paid" rows={data?.manualByMethod ?? []} label={paymentMethodLabel} />
              </Card>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
