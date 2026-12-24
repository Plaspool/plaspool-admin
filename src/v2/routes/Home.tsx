import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import {
  shopApi,
  UNCATEGORISED,
  type InventoryCategoryRow,
} from '../../data/api-shop';
import { ForbiddenError } from '../../data/errors';
import { useAsync } from '../lib/useAsync';
import { money } from '../lib/format';
import { AnalyticsBar, AnalyticsMenuItem, PageHeader, useAnalyticsBar, type Metric } from '../ui/Page';
import { Banner, Button, ButtonLink } from '../ui/primitives';
import { Card } from '../ui/Card';
import { Defs, type DefRow } from '../ui/Defs';
import { SelectField } from '../ui/Field';
import { BoxArt, CouponArt, PageArt, PeopleArt, ReceiptArt, ShelfArt } from '../ui/illustrations';

/**
 * HOME — the front door, and it holds NO TABLE.
 *
 * The one-table-per-page rule reads strongest here: a table on Home would be
 * a second Orders screen, and the real one is a click away. Home is a
 * LAUNCHER — a bento of the six places work happens, each carrying its drawn
 * illustration as the picture and, where the stats endpoint offers one for
 * free, a real number.
 *
 * THE ARRANGEMENT IS 2 / 3 / 1 ON PURPOSE. A uniform grid of equal cards
 * reads as a settings page; the uneven rhythm — two wide, three even, one
 * full-width — is what makes it read as a composed front page. Orders gets
 * the big cell because orders are the job.
 *
 * Motion lives in `page.css` (`.bento`): staggered rise-in on mount, spring
 * lift + counter-rotating art + arrow-chip fill on hover. All transform and
 * opacity, all collapsed by prefers-reduced-motion.
 *
 * THE CATEGORY CHOICE SCOPES STOCK EXACTLY AND MONEY NOT AT ALL, AND THE TILES SAY
 * WHICH. `/admin/stats?category=` routes the low-stock read through the same
 * `categoryFilter` the restocking screen uses, so "4 low" under a category cannot
 * be counting a printer (owner, 2026-12-24). The order-derived tiles stay
 * whole-store because an order spans categories — splitting its delivery, VAT and
 * refunds across them is the pro-rata allocation only `Analytics` computes, and
 * relabelling an unallocated sum as a category figure is precisely the failure
 * being fixed. So those tiles are labelled `whole store` while a category is on,
 * and the category money lives one click away on Analytics rather than being
 * invented here.
 */
export default function Home() {
  const [shown, toggle] = useAnalyticsBar('home');
  /** `''` is the whole store; anything else is a folded category name. */
  const [category, setCategory] = useState('');
  /* THE 403 IS A SCOPED HOME, NOT A BROKEN ONE. Stats sit in the analytics
     domain, which a content writer does not hold — so for them the endpoint
     answers 403 by design. The launcher below is still their front door:
     swallow the refusal into "no data" (no tiles, no alert banners) rather
     than letting it paint the load-failure banner over a page that works. */
  const { data, error } = useAsync(
    (signal) =>
      shopApi
        .stats(category ? { category } : {}, signal)
        .catch((cause: unknown) => {
          if (cause instanceof ForbiddenError) return null;
          throw cause;
        }),
    [category],
  );

  /*
   * One read serves both the picker and the breakdown, so the two can never offer
   * a category the other has no numbers for. Swallowed to `null` on any failure —
   * a writer without the inventory domain gets a Home with no picker, which is the
   * page they had before this existed.
   */
  const { data: byCategory } = useAsync(
    (signal) => shopApi.listInventoryCategories({}, signal).catch(() => null),
    [],
  );

  /** The chosen bucket's stock, summed store-wide rather than off a page. */
  const scoped = useMemo(() => {
    if (!byCategory) return null;
    if (!category) return byCategory;
    const key = category === UNCATEGORISED ? '' : category.trim().toLowerCase();
    return byCategory.filter((r) => r.key === key);
  }, [byCategory, category]);

  /**
   * What a tile calls the chosen bucket. `-` is the transport's marker for
   * uncategorised and must never reach a label — an operator reads "Low stock · -"
   * as a broken number rather than as the products with no category.
   */
  const categoryLabel = !category
    ? ''
    : category === UNCATEGORISED
      ? 'uncategorised'
      : category;

  const metrics = useMemo<Metric[]>(() => {
    if (!data) return [];
    /* Revenue is grouped BY CURRENCY because two ISO codes cannot be added.
       One row exists today; labelling it with its own currency is what keeps
       this honest the day there are two. */
    const rev = data.revenue[0];
    const orderCount = data.ordersByStatus.reduce((n, r) => n + r.count, 0);
    const paid = data.ordersByStatus.find((r) => r.status === 'paid')?.count ?? 0;
    const pending = data.ordersByStatus.find((r) => r.status === 'pending')?.count ?? 0;
    /* SALES ARE ITEM PRICES. These two tiles used to print the net of the
       grand total as "Revenue", so delivery and VAT read as sales (owner,
       2026-09-06). The extras get their own tile rather than vanishing.

       The suffix appears ONLY while a category is chosen, and only on the tiles a
       category does not narrow. A reader who asked for PLA and still sees an
       unscoped sum needs the label to say so at the number, not in a footnote
       three tiles away — that is how a printer ended up inside a spool count. */
    const store = category ? ' · whole store' : '';
    return [
      {
        label: `Product sales · 24h${store}`,
        value: rev ? money(rev.last24h.sales, rev.currency) : '—',
      },
      {
        label: `Product sales · 7d${store}`,
        value: rev ? money(rev.last7d.sales, rev.currency) : '—',
        /* Three real points, oldest first — the three windows the endpoint
           actually answers. Not a daily series; not invented. */
        series: rev
          ? [rev.last30d.sales / 30, rev.last7d.sales / 7, rev.last24h.sales]
          : undefined,
      },
      {
        label: `Delivery & VAT · 7d${store}`,
        value: rev ? money(rev.last7d.delivery + rev.last7d.tax, rev.currency) : '—',
      },
      { label: `Orders all time${store}`, value: String(orderCount) },
      { label: `Waiting for payment${store}`, value: String(pending) },
      { label: `Paid${store}`, value: String(paid) },
      {
        label: category ? `Low stock · ${categoryLabel}` : 'Low stock',
        value: `${data.lowStock.length}${data.lowStockMore ? '+' : ''}`,
      },
    ];
  }, [data, category, categoryLabel]);

  /**
   * Stock per category, store-wide, click to scope the page. The name doubles as
   * the filter value and is sent as `row.name` — the spelling the catalogue uses —
   * while `categoryFilter` folds both sides, so this list and the inventory screen
   * agree on which spools are PLA.
   */
  const breakdown: DefRow[] = (byCategory ?? []).map((row) => ({
    label: (
      <Button
        tone="plain"
        onClick={() => setCategory(category === row.name ? '' : row.name || UNCATEGORISED)}
        title={
          category === row.name
            ? 'Show the whole store again'
            : `Show the dashboard for ${row.name || 'uncategorised'} stock`
        }
      >
        {row.name || 'Uncategorised'}
      </Button>
    ),
    value: (
      <span className="num">
        {row.available} available
        <span className="muted">
          {' · '}
          {row.onHand} in stock · {row.variants} {row.variants === 1 ? 'variant' : 'variants'}
          {row.lowStock > 0 ? ` · ${row.lowStock} low` : ''}
        </span>
      </span>
    ),
  }));

  /** The ruled sum, so the per-category rows can be checked against the whole. */
  const breakdownTotal: DefRow | null = useMemo(() => {
    if (!byCategory || byCategory.length === 0) return null;
    const sum = (pick: (row: InventoryCategoryRow) => number) =>
      byCategory.reduce((n, r) => n + pick(r), 0);
    return {
      total: true,
      label: `${byCategory.length} ${byCategory.length === 1 ? 'category' : 'categories'}`,
      value: (
        <span className="num">
          {sum((r) => r.available)} available · {sum((r) => r.onHand)} in stock
        </span>
      ),
    };
  }, [byCategory]);

  const orderCount = data ? data.ordersByStatus.reduce((n, r) => n + r.count, 0) : null;
  const lowStock = data ? data.lowStock.length : 0;
  const stuck = data?.emails.stuck ?? 0;

  return (
    <div className="page">
      <PageHeader
        title="Home"
        menu={(close) => <AnalyticsMenuItem shown={shown} onToggle={toggle} close={close} />}
        actions={
          byCategory && byCategory.length > 1 ? (
            <SelectField
              label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              style={{ minWidth: '11rem' }}
            >
              <option value="">Every category</option>
              {byCategory.map((row) => (
                <option key={row.key} value={row.name || UNCATEGORISED}>
                  {row.name || 'Uncategorised'}
                </option>
              ))}
            </SelectField>
          ) : null
        }
      />

      <div className="home__greet">
        <h1>PlaSpool is open for business.</h1>
        <p>What do you want to work on next?</p>
      </div>

      {/* No metrics means loading OR a scoped role — an empty bar frame would
          claim numbers exist that never will. */}
      {shown && metrics.length > 0 ? (
        <AnalyticsBar
          range={category ? `${categoryLabel} stock, whole store money` : 'Store total'}
          metrics={metrics}
        />
      ) : null}

      {error ? (
        <Banner tone="critical" title="Couldn’t load the store summary">
          {error}
        </Banner>
      ) : null}

      {stuck > 0 ? (
        <Banner
          tone="critical"
          title={`${stuck} email${stuck === 1 ? '' : 's'} will never send`}
          action={<ButtonLink to="/emails/outbox">Open the outbox</ButtonLink>}
        >
          These have stopped trying to send. Retry or dismiss them under Sent emails.
        </Banner>
      ) : null}

      {byCategory && byCategory.length > 0 ? (
        <Card
          title="Stock by category"
          action={
            category ? (
              <Button tone="plain" onClick={() => setCategory('')}>
                Show whole store
              </Button>
            ) : null
          }
        >
          <p className="muted">
            {scoped && category
              ? `${scoped.reduce((n, r) => n + r.available, 0)} available in ${categoryLabel}, of ${
                  (byCategory ?? []).reduce((n, r) => n + r.available, 0)
                } across the store.`
              : 'Every category in the catalogue, counted over the whole store rather than a page. Pick one to narrow the stock figures above.'}
          </p>
          <Defs rows={breakdownTotal ? [...breakdown, breakdownTotal] : breakdown} />
          <p className="muted">
            Sales and order counts stay whole-store here, because one order can span
            categories. <Link to="/analytics">Category sales</Link> splits them.
          </p>
        </Card>
      ) : null}

      <div className="bento">
        <Link to="/orders" className="bento__card bento__card--a">
          <span className="bento__art">
            <ReceiptArt />
          </span>
          {orderCount !== null ? <span className="bento__stat num">{orderCount}</span> : null}
          <span className="bento__kicker">Orders</span>
          <span className="bento__title">Work through orders</span>
          <span className="bento__body">
            Send out what has been paid for, chase what hasn’t, and refund what came back.
          </span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>

        <Link to="/discounts" className="bento__card bento__card--b">
          <span className="bento__art">
            <CouponArt />
          </span>
          <span className="bento__kicker">Discounts</span>
          <span className="bento__title">Set up a discount</span>
          <span className="bento__body">
            A code customers type at checkout, for a percentage or a fixed amount off.
          </span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>

        <Link to="/products" className="bento__card bento__card--c">
          <span className="bento__art">
            <BoxArt />
          </span>
          <span className="bento__kicker">
            {lowStock > 0
              ? `${lowStock} low on stock${category ? ` in ${categoryLabel}` : ''}`
              : 'Products'}
          </span>
          <span className="bento__title">Check the catalogue</span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>

        <Link to="/customers" className="bento__card bento__card--d">
          <span className="bento__art">
            <PeopleArt />
          </span>
          <span className="bento__kicker">Customers</span>
          <span className="bento__title">Look up a customer</span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>

        <Link to="/products/categories" className="bento__card bento__card--e">
          <span className="bento__art">
            <ShelfArt />
          </span>
          <span className="bento__kicker">Categories</span>
          <span className="bento__title">Tidy the categories</span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>

        <Link to="/content/posts" className="bento__card bento__card--f">
          <span>
            <span className="bento__kicker">Content</span>
            <span className="bento__title">Write for the blog</span>
            <span className="bento__body">
              The writing side of the shop: drafts, published posts and word counts.
            </span>
          </span>
          <span className="bento__art">
            <PageArt />
          </span>
          <span className="bento__go" aria-hidden="true">
            <ArrowRight />
          </span>
        </Link>
      </div>
    </div>
  );
}
