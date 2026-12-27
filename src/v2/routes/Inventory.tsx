import { useMemo, useState } from 'react';
import { Boxes, Warehouse } from 'lucide-react';
import {
  shopApi,
  UNCATEGORISED,
  type InventoryCategoryRow,
  type InventoryRow,
  type ShopCategory,
} from '../../data/api-shop';
import { useAsync } from '../lib/useAsync';
import { humanise, shortDate } from '../lib/format';
import { AnalyticsBar, AnalyticsMenuItem, PageHeader, RevealMenuItem, useAnalyticsBar, useRevealPanel, type Metric } from '../ui/Page';
import { Badge, Banner, Button, EmptyState } from '../ui/primitives';
import { Card } from '../ui/Card';
import { CategoryBars, type CategoryBar } from '../ui/CategoryBars';
import { DataTable, IdCell, TablePager, type Column } from '../ui/DataTable';
import { StockCell } from './StockCell';

/**
 * INVENTORY — `/products/inventory`. One row per variant: on hand, reserved,
 * and what is left to sell. NEGATIVE AVAILABLE IS LEGAL for a backorderable
 * variant — it is oversold on purpose, shown in the critical ink rather than
 * "fixed" by a floor.
 *
 * Adjustments happen in place, through `StockCell` — the same cell the
 * product page's variant table renders, so a change to adjusting stock lands
 * on both screens at once.
 *
 * THE CATEGORY FILTER IS SERVER-SIDE, NOT A FILTER OVER THE LOADED PAGE. That is
 * the difference between this and the search box beside it: a spool shop's whole
 * point is that PLA and PETG are restocked separately, and a category control
 * that only narrowed the 25 rows already in hand would report "no PETG" about a
 * category with forty variants on page three. The cursor is keyed on `available`
 * alone, so filtering cannot invalidate it — the page simply gets shorter.
 *
 * THE HEADLINE NUMBERS ARE STORE-WIDE FOR THE SAME REASON. They come from
 * `GET /admin/inventory/categories`, which groups in the statement. A "Units in
 * stock" tile computed by summing the visible page is the same class of mistake as a
 * filter that only reads the page: it reports the first 25 variants as though they
 * were the shop, and the number is plausible enough that nobody questions it before
 * ordering restock against it (owner, 2026-12-24).
 *
 * THE CATEGORY BREAKDOWN CARD IS CLOSED BY DEFAULT AND NARROWED TO THE CHOSEN
 * CATEGORY WHEN OPEN (Rule 1). It used to sit above the table on every visit,
 * restating all three buckets at a screen whose whole job is one category's stock.
 * Now the picker in the table head carries each bucket's product count on its rows,
 * and the card is a More-actions reveal that answers "how much of the store is the
 * category I am looking at?" rather than reciting the catalogue.
 */

const TABS = [
  { value: 'all', label: 'All' },
  { value: 'low', label: 'Low stock' },
] as const;

type Tab = (typeof TABS)[number]['value'];

/**
 * The select's "no filter" entry. Spelled with underscores rather than a bare
 * `all` because every other option value in this select IS a category name, and
 * a shop that sells something called "all" would be unreadable. Same sentinel
 * `src/routes/ShopProducts.tsx` uses.
 */
const ALL_CATEGORIES = '__all__';

export default function Inventory() {
  const [shown, toggle] = useAnalyticsBar('inventory');
  /* The breakdown starts CLOSED like every other panel (Rule 1): the screen opens on
     the variants an operator came to restock, and the per-category comparison is a
     More-actions reveal. The filter picker in the table head carries the same
     numbers on its rows, so closing the card costs nothing. */
  const [splitShown, toggleSplit] = useRevealPanel('inventory-categories', 'Category breakdown');
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const [nonce, setNonce] = useState(0);
  /** `''` is every category; `UNCATEGORISED` is the products that have none. */
  const [category, setCategory] = useState('');

  /*
   * A filter that changes WHICH rows the server pages through has to send the
   * operator back to the first page. Carrying a cursor minted against the
   * unfiltered list into a filtered one skips rows silently — there is no error
   * for a page boundary that landed past everything.
   */
  function resetPaging<T>(apply: () => T): T {
    setCursors([null]);
    return apply();
  }

  /*
   * The category list drives the filter, and failing to read it is not a reason
   * to refuse the screen: `catch` to an empty list leaves the two options that
   * never needed the server. The same guard `ProductDetail.tsx` carries.
   */
  const { data: categories } = useAsync(
    (signal) => shopApi.listCategories(signal).catch(() => [] as ShopCategory[]),
    [],
  );

  /*
   * Stock grouped by category across the whole catalogue. `null` means the read
   * never answered — and then the bar falls back to summing the loaded page and
   * says "This page" on it, rather than showing zeros for a shop it has not been
   * told about. A number that quietly reads as "nothing in stock" is the failure
   * this screen exists to prevent.
   */
  const { data: byCategory } = useAsync(
    (signal) => shopApi.listInventoryCategories({}, signal).catch(() => null),
    [],
  );

  const { data, error, loading } = useAsync(
    (signal) =>
      shopApi.listInventory(
        {
          ...(tab === 'low' ? { belowOnly: true } : {}),
          ...(category ? { category } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 25,
        },
        signal,
      ),
    [tab, category, cursor, nonce],
  );

  const all = data?.items ?? [];
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (r) =>
        r.productTitle.toLowerCase().includes(q) ||
        r.sku.toLowerCase().includes(q) ||
        (r.category ?? '').toLowerCase().includes(q),
    );
  }, [all, search]);

  /*
   * COUNTS EVERY PRODUCT, ANY STATUS, because the route behind it does —
   * `catalog/categories.ts` makes that the deliberate inversion of the
   * published-only rule so this filter can name a category whose only product is
   * a draft. A count that disagreed with the rows the filter returns would be
   * worse than no count.
   *
   * The count rides on the row's `meta` rather than inside its label, which is what
   * the picker is built to show: the list stays the name of the category and the
   * figure sits where the eye checks it before choosing.
   */
  const categoryOptions = useMemo(() => {
    const list = categories ?? [];
    const options = [
      { value: ALL_CATEGORIES, label: 'Every category' },
      ...list.map((c) => ({
        value: c.name,
        label: c.name,
        meta: c.count > 0 ? `${c.count} ${c.count === 1 ? 'product' : 'products'}` : undefined,
      })),
      { value: UNCATEGORISED, label: 'No category' },
    ];
    // Pinned so a filter set before the list arrived never renders a blank
    // trigger — the guard v1's product screen learned the same way.
    if (category && category !== UNCATEGORISED && !list.some((c) => c.name === category)) {
      options.splice(1, 0, { value: category, label: category });
    }
    return options;
  }, [categories, category]);

  /**
   * The rows the headline numbers are permitted to add up.
   *
   * `null` — the store-wide read never answered, so this screen may claim no
   * store figure at all. Otherwise the one row for the selected category when the
   * filter is on, every row when it is not.
   *
   * The comparison mirrors `categoryFilter` rather than inventing a second rule:
   * the uncategorised marker is tested BEFORE folding, so a category genuinely
   * spelled `-` resolves to the same bucket the table below shows; everything
   * else is compared folded, because `key` arrived from `lower(p.category)`.
   */
  const scoped = useMemo(() => {
    if (!byCategory) return null;
    if (!category) return byCategory;
    const key = category === UNCATEGORISED ? '' : category.trim().toLowerCase();
    return byCategory.filter((r) => r.key === key);
  }, [byCategory, category]);

  const metrics: Metric[] = useMemo(() => {
    if (scoped) {
      const total = (pick: (row: InventoryCategoryRow) => number) =>
        scoped.reduce((n, r) => n + pick(r), 0);
      return [
        {
          label: category ? 'Variants in this category' : 'Variants in the store',
          value: String(total((r) => r.variants)),
        },
        { label: 'Units in stock', value: String(total((r) => r.onHand)) },
        { label: 'Set aside', value: String(total((r) => r.reserved)) },
        { label: 'Available', value: String(total((r) => r.available)) },
        { label: 'Oversold', value: String(total((r) => r.oversold)) },
        {
          label: 'Below the low stock level',
          value: String(total((r) => r.lowStock)),
        },
      ];
    }
    return [
      { label: 'Variants on this page', value: String(all.length) },
      { label: 'Units on this page', value: String(all.reduce((n, r) => n + r.onHand, 0)) },
      { label: 'Set aside on this page', value: String(all.reduce((n, r) => n + r.reserved, 0)) },
      { label: 'Available on this page', value: String(all.reduce((n, r) => n + r.available, 0)) },
      { label: 'Oversold on this page', value: String(all.filter((r) => r.available < 0).length) },
      {
        label: 'Categories on this page',
        value: String(new Set(all.map((r) => r.category).filter(Boolean)).size),
      },
    ];
  }, [scoped, category, all]);

  /** Every available unit in the shop — the denominator the bars are drawn against. */
  const storeAvailable = useMemo(
    () => (byCategory ?? []).reduce((n, r) => n + r.available, 0),
    [byCategory],
  );

  /**
   * One row per category, ordered by the server (uncategorised last, then folded
   * name) so the sequence is stable rather than dependent on stock depth, and
   * narrowed to the chosen one so the card speaks about what the page shows.
   *
   * A row sets the same `category` state the filter picker does, so the breakdown and
   * the table below can never be showing different subsets of the shop. It sends
   * `row.name` rather than `row.key` so the picker keeps the spelling the catalogue
   * uses; the empty name becomes the uncategorised marker, which is the one
   * conversion a `key` cannot carry through a query string.
   */
  const bars = useMemo<CategoryBar[]>(() => {
    const rows = scoped && scoped.length > 0 ? scoped : (byCategory ?? []);
    return rows.map((row) => ({
      value: row.name === '' ? UNCATEGORISED : row.name,
      label: row.name || 'Uncategorised',
      available: row.available,
      variants: row.variants,
      lowStock: row.lowStock,
    }));
  }, [scoped, byCategory]);

  /** The bar's own scope line. `-` is the wire's marker, never a label. */
  const scopeLabel = !category ? '' : category === UNCATEGORISED ? 'Uncategorised' : category;

  const reloadRows = () => setNonce((n) => n + 1);

  const columns: Column<InventoryRow>[] = [
    {
      key: 'variant',
      header: 'Variant',
      primary: true,
      render: (r) => (
        <IdCell
          thumb={<Boxes aria-hidden="true" />}
          title={
            <>
              {r.productTitle}
              {optionLabel(r.optionValues) ? (
                <span className="muted"> — {optionLabel(r.optionValues)}</span>
              ) : null}
            </>
          }
          meta={<span className="mono">{r.sku}</span>}
          href={`/products/${r.productId}`}
        />
      ),
    },
    {
      key: 'status',
      header: 'Status',
      label: 'Status',
      tight: true,
      render: (r) =>
        r.variantStatus === 'active' ? (
          <Badge tone="ok">Active</Badge>
        ) : (
          <Badge>{humanise(r.variantStatus)}</Badge>
        ),
    },
    {
      key: 'category',
      header: 'Category',
      label: 'Category',
      /*
       * `r.category ||` rather than a null test: the column is `NOT NULL` and an
       * empty string is what uncategorised has always been. A bundle older than
       * the field answers without it, which is why the read is `??`-guarded above
       * and why an absent label here must still say so rather than render nothing.
       */
      render: (r) => r.category || <span className="muted">Uncategorised</span>,
    },
    {
      key: 'onHand', mobile: 'keep',
      header: 'In stock',
      label: 'In stock',
      numeric: true,
      render: (r) => <span className="num">{r.onHand}</span>,
    },
    {
      key: 'reserved',
      header: 'Set aside',
      label: 'Set aside',
      numeric: true,
      render: (r) => <span className="num muted">{r.reserved}</span>,
    },
    {
      key: 'available', mobile: 'keep',
      header: 'Available',
      label: 'Available',
      numeric: true,
      render: (r) => (
        <StockCell
          variantId={r.variantId}
          sku={r.sku}
          available={r.available}
          backorderable={r.backorderable}
          onWrite={reloadRows}
        />
      ),
    },
    {
      key: 'backorder',
      header: 'Backorder',
      label: 'Backorder',
      tight: true,
      render: (r) =>
        r.backorderable ? <Badge tone="info">Allowed</Badge> : <span className="muted">—</span>,
    },
    {
      key: 'updated',
      header: 'Updated',
      label: 'Updated',
      render: (r) => shortDate(r.updatedAt),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Warehouse />}
        title="Inventory"
        menu={(close) => (
          <>
            <AnalyticsMenuItem shown={shown} onToggle={toggle} close={close} />
            <RevealMenuItem
              shown={splitShown}
              onToggle={toggleSplit}
              close={close}
              noun="category breakdown"
            />
          </>
        )}
      />

      {shown ? (
        <AnalyticsBar
          range={scoped ? (category ? scopeLabel : 'Whole store') : 'This page'}
          metrics={metrics}
        />
      ) : null}

      {error ? (
        <Banner tone="critical" title="Couldn’t load inventory">
          {error}
        </Banner>
      ) : null}

      {/*
       * Rendered only when the operator asked for it AND the store-wide read
       * answered. An empty list here would read as "this shop has no categories" — a
       * claim the screen has no evidence for if the request failed, and the one kind
       * of confident zero that gets a restocking decision made against it.
       */}
      {splitShown && bars.length > 0 ? (
        <Card
          title={category ? `Stock in ${scopeLabel}` : 'Stock by category'}
          action={
            category ? (
              <Button tone="plain" onClick={() => resetPaging(() => setCategory(''))}>
                Show whole store
              </Button>
            ) : null
          }
        >
          <p className="muted">
            {category
              ? `${scoped?.reduce((n, r) => n + r.available, 0) ?? 0} of the store’s ${storeAvailable} available units, counted over the whole catalogue rather than this page.`
              : `Every category in the catalogue, not only the ${all.length} variants on this page. Pick one to filter the list below.`}
          </p>
          <CategoryBars
            rows={bars}
            total={storeAvailable}
            selected={category}
            onPick={(next) => resetPaging(() => setCategory(next))}
          />
        </Card>
      ) : null}

      <DataTable
        caption="Inventory"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.variantId}
        hrefFor={(r) => `/products/${r.productId}`}
        loading={loading}
        tabs={{
          value: tab,
          tabs: [...TABS],
          onChange: (next) => {
            setCursors([null]);
            setTab(next);
          },
        }}
        filter={{
          label: 'Category',
          value: category || ALL_CATEGORIES,
          options: categoryOptions,
          onChange: (next) =>
            resetPaging(() => setCategory(next === ALL_CATEGORIES ? '' : next)),
        }}
        search={{
          value: search,
          placeholder: 'Filter the variants on this page',
          onChange: setSearch,
        }}
        failed={Boolean(error)}
        empty={
          category && !search ? (
            <EmptyState
              icon={<Boxes />}
              title={
                category === UNCATEGORISED
                  ? 'Nothing is without a category'
                  : `Nothing is stocked under “${category}”`
              }
              body="Nothing matches this category along with the other filters. Clearing the category shows the rest of the stock."
              actions={
                <Button onClick={() => resetPaging(() => setCategory(''))}>
                  Show every category
                </Button>
              }
            />
          ) : search ? (
            <EmptyState
              icon={<Boxes />}
              title="No variants match that filter"
              body="This only searches the variants on this page."
              actions={<Button onClick={() => setSearch('')}>Clear filter</Button>}
            />
          ) : tab === 'low' ? (
            <EmptyState
              icon={<Boxes />}
              title="Nothing is low on stock"
              body="Variants at or below your low stock level show up here."
            />
          ) : (
            <EmptyState
              icon={<Boxes />}
              title="No inventory yet"
              body="Each variant has its own stock count. Add products and variants to see them here."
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

      <p className="page__learn">
        Set aside means held for carts being paid for and orders not yet shipped. Available is what is in stock
        minus reserved.
      </p>
    </div>
  );
}

function optionLabel(values: Record<string, string>): string | null {
  const parts = Object.values(values).filter(Boolean);
  return parts.length ? parts.join(' / ') : null;
}
