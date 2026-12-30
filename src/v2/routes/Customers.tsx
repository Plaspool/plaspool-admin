import { useEffect, useMemo, useState } from 'react';
import { Users } from 'lucide-react';
import { shopApi, type BuyerSort, type ShopBuyer } from '../../data/api-shop';
import { useAsync } from '../lib/useAsync';
import { humanise, money, orderTone, shortDate } from '../lib/format';
import { AnalyticsBar, AnalyticsMenuItem, PageHeader, useAnalyticsBar, type Metric } from '../ui/Page';
import { Badge, Banner, Button, EmptyState } from '../ui/primitives';
import { PeopleArt } from '../ui/illustrations';
import { DataTable, TablePager, type Column } from '../ui/DataTable';
import { ReviewCell } from './customers/ReviewCell';

const SORTS: { value: BuyerSort; label: string }[] = [
  { value: 'newest', label: 'Newest order' },
  { value: 'oldest', label: 'Oldest order' },
  { value: 'orders_high', label: 'Most orders' },
  { value: 'orders_low', label: 'Fewest orders' },
  { value: 'spent_high', label: 'Highest spend' },
  { value: 'spent_low', label: 'Lowest spend' },
  { value: 'name_az', label: 'Name A to Z' },
  { value: 'name_za', label: 'Name Z to A' },
];

const REVIEW_FILTERS = [
  { value: '', label: 'Everyone' },
  { value: 'left', label: 'Left a review' },
  { value: 'waiting', label: 'No review yet' },
];

/** Everyone who has bought, one row per email address, guests included. */
export default function Customers() {
  const [shown, toggle] = useAnalyticsBar('customers');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<BuyerSort>('newest');
  const [reviews, setReviews] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [asked, setAsked] = useState<Record<string, number>>({});
  const cursor = cursors[cursors.length - 1] ?? null;

  useEffect(() => {
    const next = search.trim();
    if (next === query) return;
    const timer = window.setTimeout(() => {
      setQuery(next);
      setCursors([null]);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search, query]);

  const { data, error, loading } = useAsync(
    (signal) =>
      shopApi.listCustomers(
        {
          limit: 25,
          sort,
          ...(cursor ? { cursor } : {}),
          ...(query ? { query } : {}),
          ...(reviews ? { reviews: reviews as 'left' | 'waiting' } : {}),
        },
        signal,
      ),
    [cursor, sort, query, reviews],
  );

  const rows = useMemo(
    () => (data?.items ?? []).map((b) => (asked[b.email] ? { ...b, reviewAskedAt: asked[b.email]! } : b)),
    [data, asked],
  );
  const narrowed = query !== '' || reviews !== '';

  const metrics: Metric[] = useMemo(() => {
    const currency = rows[0]?.currency ?? 'NGN';
    return [
      { label: 'Customers on this page', value: String(rows.length) },
      { label: 'Total spend', value: money(rows.reduce((sum, b) => sum + b.totalSpent, 0), currency) },
      { label: 'Repeat buyers', value: String(rows.filter((b) => b.paidCount > 1).length) },
      { label: 'Left a review', value: String(rows.filter((b) => b.reviewState === 'left').length) },
    ];
  }, [rows]);

  const columns: Column<ShopBuyer>[] = [
    {
      key: 'name',
      header: 'Name',
      primary: true,
      sort: { first: 'name_az', second: 'name_za' },
      render: (b) => (
        <a className="idcell__title" href={`#/customers/${encodeURIComponent(b.email)}`}>
          {b.displayName || <span className="muted">No name</span>}
        </a>
      ),
    },
    {
      key: 'email',
      mobile: 'keep',
      header: 'Email',
      label: 'Email',
      render: (b) => <span className="muted">{b.email}</span>,
    },
    {
      key: 'orders',
      mobile: 'keep',
      header: 'Orders',
      label: 'Orders',
      numeric: true,
      sort: { first: 'orders_high', second: 'orders_low' },
      render: (b) => b.orderCount,
    },
    {
      key: 'spent',
      mobile: 'keep',
      header: 'Spent',
      label: 'Spent',
      numeric: true,
      sort: { first: 'spent_high', second: 'spent_low' },
      render: (b) => <strong className="num">{money(b.totalSpent, b.currency)}</strong>,
    },
    {
      key: 'last',
      header: 'Last order',
      label: 'Last order',
      sort: { first: 'newest', second: 'oldest' },
      render: (b) => (
        <span className="row" style={{ gap: 'var(--s2)' }}>
          <span>{shortDate(b.lastOrderAt)}</span>
          <Badge tone={orderTone(b.lastOrderStatus)}>{humanise(b.lastOrderStatus)}</Badge>
        </span>
      ),
    },
    {
      key: 'reviews',
      mobile: 'keep',
      header: 'Reviews',
      label: 'Reviews',
      render: (b) => (
        <ReviewCell buyer={b} onAsked={(at) => setAsked((was) => ({ ...was, [b.email]: at }))} />
      ),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Users />}
        title="Customers"
        subtitle="Everyone who has bought from you, with or without an account."
        menu={(close) => <AnalyticsMenuItem shown={shown} onToggle={toggle} close={close} />}
      />

      {shown ? <AnalyticsBar range="This page" metrics={metrics} /> : null}

      {error ? (
        <Banner tone="critical" title="Couldn’t load customers">
          {error}
        </Banner>
      ) : null}

      <DataTable
        caption="Customers"
        columns={columns}
        rows={rows}
        rowKey={(b) => b.email}
        hrefFor={(b) => `/customers/${encodeURIComponent(b.email)}`}
        loading={loading}
        search={{ value: search, placeholder: 'Search name, email or order number', onChange: setSearch }}
        filter={{
          label: 'Reviews',
          value: reviews,
          options: REVIEW_FILTERS,
          onChange: (next) => {
            setReviews(next);
            setCursors([null]);
          },
        }}
        sort={{
          value: sort,
          options: SORTS,
          onChange: (next) => {
            setSort(next as BuyerSort);
            setCursors([null]);
          },
        }}
        failed={Boolean(error)}
        empty={
          narrowed ? (
            <EmptyState
              icon={<Users />}
              title="Nobody matches"
              body="Try a different name, email or order number."
              actions={
                <Button
                  onClick={() => {
                    setSearch('');
                    setQuery('');
                    setReviews('');
                    setCursors([null]);
                  }}
                >
                  Clear
                </Button>
              }
            />
          ) : (
            <EmptyState
              art={<PeopleArt />}
              title="No customers yet"
              body="Anyone who completes a checkout appears here."
            />
          )
        }
        footer={
          <TablePager
            note={`${rows.length} shown`}
            canPrev={cursors.length > 1}
            canNext={Boolean(data?.nextCursor)}
            onPrev={() => setCursors((c) => c.slice(0, -1))}
            onNext={() => setCursors((c) => [...c, data?.nextCursor ?? null])}
          />
        }
      />
    </div>
  );
}
