import { useMemo } from 'react';
import { Tag } from 'lucide-react';
import { analyticsApi, type AnalyticsProductRow, type DiscountRow } from '../../data/api-shop-analytics';
import { useAsync } from '../lib/useAsync';
import { shortDate } from '../lib/format';
import {
  AnalyticsFilters, ChartSkeleton, NoAnalytics, ProfitText, SalesTable, Tiles, Versus,
  calendarDays, costNote, cssColour, dayAxes, dayLabel, discountEffect, esc, naira, percent, periodWords, plural, profitOf,
  tooltipRow, useAnalyticsFilter, useCan, useNarrow,
} from '../ui/analytics';
import { Card } from '../ui/Card';
import { DataTable, type Column } from '../ui/DataTable';
import { EChart } from '../ui/EChart';
import { PageHeader } from '../ui/Page';
import { Banner, Button, ButtonLink, EmptyState } from '../ui/primitives';

const describe = (d: DiscountRow): string => {
  const code = d.code && d.code !== d.name ? `${d.code} · ` : '';
  if (d.kind === 'free_shipping') return `${code}Free delivery`;
  if (d.kind === 'combo') return `${code}Combined discount`;
  if (d.kind === 'percent') return `${code}${(d.percentBps ?? 0) / 100}% off`;
  if (d.kind === 'fixed_amount') return `${code}Amount off`;
  return d.key === 'points' ? 'Points spent at checkout' : d.key === 'other' ? 'Typed in on a recorded sale' : 'Code';
};

const marginChange = (r: DiscountRow | AnalyticsProductRow) => {
  const p = profitOf(r);
  return p.known ? `${p.margin}, was ${p.fullPriceMargin}` : '—';
};

export default function AnalyticsDiscounts() {
  const allowed = useCan('analytics');
  const narrow = useNarrow();
  const state = useAnalyticsFilter();
  const { data, error, loading, reload } = useAsync(
    (signal) =>
      allowed
        ? Promise.all([
            analyticsApi.get(state.filter, signal),
            analyticsApi.discounts(state.filter, signal),
            analyticsApi.sales({ ...state.filter, discount: state.filter.discount ?? 'with' }, signal),
          ])
        : Promise.resolve(null),
    [state.key, allowed],
  );
  const [main, disc, sales] = data ?? [null, null, null];

  const option = useMemo(() => {
    if (!disc) return null;
    const byDay = new Map(disc.byDay.map((d) => [d.day, d]));
    const days = calendarDays(disc.generatedAt, disc.days);
    return {
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const day = (params as { name: string }[])[0]?.name ?? '';
          const d = byDay.get(day);
          return `<div style="font-weight:600">${esc(dayLabel(day))} · ${plural(d?.orders ?? 0, 'order')}</div>${tooltipRow('Discounts', naira(d?.discount ?? 0))}`;
        },
      },
      grid: { left: 4, right: 20, top: 12, bottom: 8, containLabel: true },
      ...dayAxes(days, narrow),
      series: [
        {
          name: 'Discounts',
          type: 'bar',
          barMaxWidth: 24,
          itemStyle: { color: cssColour('--accent', '#2e2a6b'), borderRadius: [4, 4, 0, 0] },
          data: days.map((day) => (byDay.get(day)?.discount ?? 0) / 100),
        },
      ],
    };
  }, [disc, narrow]);

  if (!allowed) return <NoAnalytics title="Discounts" />;
  const waiting = loading || !main || !disc;
  const split = main?.discountSplit;
  const withP = split ? profitOf(split.with) : null;
  const fullP = split ? profitOf(split.without) : null;

  const used: Column<DiscountRow>[] = [
    {
      key: 'name',
      header: 'Discount',
      primary: true,
      render: (d) => (
        <span style={{ display: 'grid', gap: 2 }}>
          <strong>{d.name}</strong>
          <span className="muted" style={{ fontSize: 'var(--t-sm)' }}>{describe(d)}</span>
        </span>
      ),
    },
    { key: 'orders', header: 'Orders', label: 'Orders', numeric: true, mobile: 'keep', render: (d) => <span className="num">{d.orders}</span> },
    { key: 'customers', header: 'Customers', label: 'Customers', numeric: true, render: (d) => <span className="num">{d.customers}</span> },
    { key: 'given', header: 'You gave', label: 'You gave', numeric: true, mobile: 'keep', render: (d) => <strong className="num">{naira(d.given + d.deliveryWaived)}</strong> },
    { key: 'sales', header: 'Sales with it', label: 'Sales with it', numeric: true, mobile: 'keep', render: (d) => <span className="num">{naira(d.gross - d.discount)}</span> },
    { key: 'profit', header: 'Profit', label: 'Profit', numeric: true, mobile: 'keep', render: (d) => <ProfitText of={d} plain /> },
    { key: 'margin', header: 'Margin', label: 'Margin', numeric: true, mobile: 'keep', render: (d) => <span className="num muted">{marginChange(d)}</span> },
    { key: 'last', header: 'Last used', label: 'Last used', render: (d) => shortDate(d.lastUsedAt) },
  ];
  const items: Column<AnalyticsProductRow>[] = [
    { key: 'item', header: 'Item', primary: true, render: (r) => <strong>{r.title}</strong> },
    { key: 'units', header: 'Sold', label: 'Sold', numeric: true, mobile: 'keep', render: (r) => <span className="num">{r.units}</span> },
    {
      key: 'off',
      header: 'Taken off',
      label: 'Taken off',
      numeric: true,
      mobile: 'keep',
      render: (r) => (
        <span className="num">
          {naira(r.discount)} <span className="muted">· {percent(r.discount, r.gross)}</span>
        </span>
      ),
    },
    { key: 'profit', header: 'Profit', label: 'Profit', numeric: true, mobile: 'keep', render: (r) => <ProfitText of={r} plain /> },
    { key: 'margin', header: 'Margin', label: 'Margin', numeric: true, mobile: 'keep', render: (r) => <span className="num muted">{marginChange(r)}</span> },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Tag />}
        backTo={`/analytics${state.search}`}
        backLabel="Analytics"
        title="Discounts"
        subtitle={`What discounts cost and earned in ${periodWords(state.filter.days)}.`}
        actions={<ButtonLink to="/promotions">Promotions</ButtonLink>}
      />
      <AnalyticsFilters state={state} data={main} />
      {error ? (
        <Banner tone="critical" title="Couldn’t load discounts" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : (
        <>
          <Tiles
            days={state.filter.days}
            loading={waiting}
            tiles={[
              { label: 'Discounts given', value: naira(split?.with.discount ?? 0), hint: main?.totals.deliveryWaived ? `Plus ${naira(main.totals.deliveryWaived)} free delivery` : undefined, now: split?.with.discount, before: main?.previous?.discount },
              { label: 'Discounted orders', value: split?.with.orders ?? 0, hint: `${percent(split?.with.orders ?? 0, main?.totals.orders ?? 0)} of paid orders` },
              { label: 'Discounted margin', value: withP?.known ? withP.margin : '—', hint: withP?.known ? `${withP.profit < 0 ? 'Loss' : 'Profit'} ${naira(Math.abs(withP.profit))}` : 'No cost prices' },
              { label: 'Full price margin', value: fullP?.known ? fullP.margin : '—', hint: fullP?.known ? `Profit ${naira(fullP.profit)}` : 'No cost prices' },
            ]}
          />
          <div className="an__cards">
            <Card title="Effect on profit">
              {waiting || !main ? (
                <ChartSkeleton />
              ) : (
                <>
                  <Versus split={main.discountSplit} />
                  <p className="an__note">
                    {discountEffect(main.profit)} {costNote(main.profit)}
                  </p>
                </>
              )}
            </Card>
            <Card title="Discounts by day">
              {waiting || !option ? <ChartSkeleton /> : <EChart option={option} height="17rem" ariaLabel="Discounts given per day, in naira." />}
            </Card>
          </div>
          <DataTable
            caption="Discounts used"
            title="Discounts used"
            columns={used}
            rows={disc?.discounts ?? []}
            rowKey={(d) => d.key}
            onRowClick={(d) => state.set({ discount: d.key })}
            loading={waiting}
            failed={Boolean(error)}
            empty={<EmptyState icon={<Tag />} title="No discounts used" body="They show here once a discounted order is paid." />}
            footer={
              disc?.discounts.length ? (
                <div className="tfoot">
                  <span>Tap one to see only its sales. Bulk prices and free delivery are not taken off profit here.</span>
                </div>
              ) : null
            }
          />
          {disc?.products.length ? (
            <>
              <DataTable
                caption="Items sold at a discount"
                title="Items sold at a discount"
                columns={items}
                rows={disc.products}
                rowKey={(r) => r.variantId}
                hrefFor={(r) => `/analytics/products/${encodeURIComponent(r.variantId)}${state.search}`}
                empty={null}
              />
              <SalesTable title="Latest sales" rows={sales?.sales ?? []} loading={waiting} showItem />
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
