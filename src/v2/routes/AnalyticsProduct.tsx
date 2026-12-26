import { useMemo, useState } from 'react';
import { Package } from 'lucide-react';
import { useParams } from 'react-router-dom';
import { analyticsApi } from '../../data/api-shop-analytics';
import { useAsync } from '../lib/useAsync';
import {
  AnalyticsFilters, BarList, ChartSkeleton, NoAnalytics, SalesTable, Tiles, Versus,
  costNote, discountEffect, minus, naira, periodWords, plural, profitOf, salesByDayOption,
  useAnalyticsFilter, useCan, useNarrow,
} from '../ui/analytics';
import { Card } from '../ui/Card';
import { EChart } from '../ui/EChart';
import { Toggle } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { Banner, Button } from '../ui/primitives';

export default function AnalyticsProduct() {
  const { id = '' } = useParams();
  const allowed = useCan('analytics');
  const narrow = useNarrow();
  const state = useAnalyticsFilter();
  const [discountedOnly, setDiscountedOnly] = useState(false);
  const filter = { ...state.filter, category: undefined, product: id };
  const { data, error, loading, reload } = useAsync(
    (signal) =>
      allowed
        ? Promise.all([analyticsApi.get(filter, signal), analyticsApi.discounts(filter, signal)])
        : Promise.resolve(null),
    [id, state.key, allowed],
  );
  const sales = useAsync(
    (signal) =>
      allowed
        ? analyticsApi.sales(discountedOnly && !filter.discount ? { ...filter, discount: 'with' } : filter, signal)
        : Promise.resolve({ sales: [] }),
    [id, state.key, discountedOnly, allowed],
  );
  const main = data?.[0] ?? null;
  const option = useMemo(() => (main ? salesByDayOption(main, narrow) : null), [main, narrow]);
  if (!allowed) return <NoAnalytics title="Item" />;

  const waiting = loading || main === null;
  const row = main?.topProducts[0];
  const p = main ? profitOf(main.profit) : null;
  const discounts = data?.[1].discounts ?? [];

  return (
    <div className="page">
      <PageHeader
        icon={<Package />}
        backTo={`/analytics/products${state.search}`}
        backLabel="Best sellers"
        title={row?.title ?? 'Item'}
        subtitle={row ? <span className="mono">{row.sku}</span> : null}
      />
      <AnalyticsFilters state={state} data={main} hideCategory />
      {error ? (
        <Banner tone="critical" title="Couldn’t load this item" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : (
        <>
          <Tiles
            days={state.filter.days}
            loading={waiting}
            tiles={[
              { label: 'Sales', value: naira((main?.profit.gross ?? 0) - (main?.profit.discount ?? 0)), hint: 'After discounts' },
              { label: 'Sold', value: main?.totals.items ?? 0, hint: `In ${plural(main?.totals.orders ?? 0, 'order')}`, now: main?.totals.items, before: main?.previous?.items },
              { label: 'Profit', value: p?.known ? (p.profit < 0 ? minus(p.profit) : naira(p.profit)) : '—', hint: p?.known ? `${p.margin} margin` : 'No cost price set' },
              { label: 'Discounts', value: naira(main?.profit.discount ?? 0), hint: `On ${plural(main?.discountSplit.with.orders ?? 0, 'order')}` },
            ]}
          />
          <Card title="Sales by day">
            {waiting || !option ? (
              <ChartSkeleton />
            ) : (
              <EChart option={option} height={narrow ? '15rem' : '18rem'} ariaLabel={`Sales of this item per day over ${periodWords(state.filter.days)}.`} />
            )}
          </Card>
          <div className="an__cards">
            <Card title="Discounts and profit">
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
            <Card title="Discounts used on it">
              {waiting ? (
                <ChartSkeleton height="8rem" />
              ) : discounts.length === 0 ? (
                <p className="an__note">None. Every sale was at full price.</p>
              ) : (
                <BarList
                  rows={discounts.map((d) => ({
                    key: d.key,
                    name: d.name,
                    size: d.given + d.deliveryWaived,
                    value: naira(d.given + d.deliveryWaived),
                    sub: `${plural(d.orders, 'order')}${d.deliveryWaived ? ' · free delivery' : ''}`,
                  }))}
                />
              )}
            </Card>
          </div>
          <SalesTable
            title={
              <>
                Sales
                <Toggle label="Discounted only" checked={discountedOnly} onChange={setDiscountedOnly} />
              </>
            }
            rows={sales.data?.sales ?? []} loading={sales.loading}
          />
        </>
      )}
    </div>
  );
}
