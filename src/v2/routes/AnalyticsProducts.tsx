import { useState } from 'react';
import { BarChart3, Package } from 'lucide-react';
import { analyticsApi, type AnalyticsProductRow } from '../../data/api-shop-analytics';
import { useAsync } from '../lib/useAsync';
import {
  AnalyticsFilters, NoAnalytics, ProfitText, minus, naira, percent, periodWords, useAnalyticsFilter, useCan,
} from '../ui/analytics';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { PageHeader } from '../ui/Page';
import { Banner, Button, EmptyState } from '../ui/primitives';

type Sort = 'sales' | 'units' | 'profit' | 'discount';
const sales = (r: AnalyticsProductRow) => r.gross - r.discount;
const profit = (r: AnalyticsProductRow) => (r.costedUnits ? r.costedGross - r.costedDiscount - r.cost : -Infinity);
const SORTS: Record<Sort, (r: AnalyticsProductRow) => number> = {
  sales, units: (r) => r.units, profit, discount: (r) => r.discount,
};

export default function AnalyticsProducts() {
  const allowed = useCan('analytics');
  const state = useAnalyticsFilter();
  const [text, setText] = useState('');
  const [sort, setSort] = useState<Sort>('sales');
  const { data, error, loading, reload } = useAsync(
    (signal) => (allowed ? analyticsApi.get(state.filter, signal) : Promise.resolve(null)),
    [state.key, allowed],
  );
  if (!allowed) return <NoAnalytics title="Best sellers" />;

  const all = data?.topProducts ?? [];
  const total = all.reduce((n, r) => n + sales(r), 0);
  const find = text.trim().toLowerCase();
  const rows = all
    .filter((r) => `${r.title} ${r.sku}`.toLowerCase().includes(find))
    .sort((a, b) => SORTS[sort](b) - SORTS[sort](a));

  const columns: Column<AnalyticsProductRow>[] = [
    {
      key: 'product',
      header: 'Item',
      primary: true,
      render: (r) => (
        <IdCell thumb={<Package aria-hidden="true" />} title={r.title} meta={<span className="mono">{r.sku}</span>} />
      ),
    },
    { key: 'units', header: 'Sold', label: 'Sold', numeric: true, mobile: 'keep', render: (r) => <span className="num">{r.units}</span> },
    { key: 'sales', header: 'Sales', label: 'Sales', numeric: true, mobile: 'keep', render: (r) => <strong className="num">{naira(sales(r))}</strong> },
    {
      key: 'discount',
      header: 'Discounts',
      label: 'Discounts',
      numeric: true,
      mobile: 'keep',
      render: (r) => (r.discount > 0 ? <span className="num">{minus(r.discount)}</span> : <span className="muted">None</span>),
    },
    { key: 'profit', header: 'Profit', label: 'Profit', numeric: true, mobile: 'keep', render: (r) => <ProfitText of={r} /> },
    { key: 'share', header: 'Share', label: 'Share of sales', numeric: true, render: (r) => <span className="num muted">{percent(sales(r), total)}</span> },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<BarChart3 />}
        backTo={`/analytics${state.search}`}
        backLabel="Analytics"
        title="Best sellers"
        subtitle={`Items sold in ${periodWords(state.filter.days)}. Open one to see more.`}
      />
      <AnalyticsFilters state={state} data={data} />
      {error ? (
        <Banner tone="critical" title="Couldn’t load best sellers" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : (
        <DataTable
          caption="Best sellers"
          columns={columns}
          rows={rows}
          rowKey={(r) => r.variantId}
          hrefFor={(r) => `/analytics/products/${encodeURIComponent(r.variantId)}${state.search}`}
          loading={loading}
          search={{ value: text, placeholder: 'Search items', onChange: setText }}
          sort={{
            value: sort,
            onChange: (next) => setSort(next as Sort),
            options: [
              { value: 'sales', label: 'Most sales' },
              { value: 'units', label: 'Most sold' },
              { value: 'profit', label: 'Most profit' },
              { value: 'discount', label: 'Most discounted' },
            ],
          }}
          failed={Boolean(error)}
          empty={<EmptyState icon={<Package />} title="Nothing to show" body="Try a longer period or clear a filter." />}
          footer={
            rows.length > 0 ? (
              <div className="tfoot">
                <span>Sales and profit are after discounts and before refunds. Profit leaves out items with no cost price.</span>
              </div>
            ) : null
          }
        />
      )}
    </div>
  );
}
