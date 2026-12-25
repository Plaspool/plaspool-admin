import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { shopApi, UNCATEGORISED } from '../../data/api-shop';
import { ForbiddenError } from '../../data/errors';
import { useAsync } from '../lib/useAsync';
import { money } from '../lib/format';
import {
  AnalyticsBar,
  AnalyticsMenuItem,
  PageHeader,
  RevealMenuItem,
  useAnalyticsBar,
  useRevealPanel,
  type Metric,
} from '../ui/Page';
import { Banner, Button, ButtonLink } from '../ui/primitives';
import { Card } from '../ui/Card';
import { CategoryBars, type CategoryBar } from '../ui/CategoryBars';
import { SearchSelect } from '../ui/SearchSelect';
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
 * THE CATEGORY CHOICE SCOPES THE WHOLE PAGE: STOCK EXACTLY, ORDERS AND MONEY BY
 * THE RULE THE ANALYTICS SCREEN ALREADY SHIPS. `/admin/stats?category=` routes the
 * low-stock read through the same `categoryFilter` the restocking screen uses, so
 * "4 low" under a category cannot be counting a printer, and routes the order reads
 * through the same allocation `Analytics` uses: an order counts under a category
 * when it holds a line of it, and its delivery, VAT and refunds are split by line
 * share (owner, 2026-12-24).
 *
 * THE CATEGORIES THEREFORE OVERLAP on the order tiles — an order holding a printer
 * and a spool is one order in each of the two — which is why no screen adds the
 * per-category figures back into a store total. What this replaced was the honest
 * dodge: whole-store money under a category label, with a footnote three tiles
 * away saying so. That is how a printer ended up inside a filament count.
 */
export default function Home() {
  const [shown, toggle] = useAnalyticsBar('home');
  /* The breakdown starts CLOSED, the way the bar and Marketing's points history do
     — Rule 1. It sat between the front door and the six places work happens on
     every visit, and most visits to Home are to one of those six. Nothing is
     hidden away: the header picker carries each bucket's available count on its own
     rows, so the comparison is one tap even with the card shut. */
  const [splitShown, toggleSplit] = useRevealPanel('home-categories', 'Category breakdown');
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
      ? 'Uncategorised'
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

       NO TILE CARRIES A SCOPE SUFFIX ANY MORE. `/admin/stats?category=` narrows
       every read on the bar now, so the scope belongs once, on the bar's own line,
       rather than repeated on six labels where a reader stops parsing them. */
    return [
      {
        label: 'Product sales · 24h',
        value: rev ? money(rev.last24h.sales, rev.currency) : '—',
      },
      {
        label: 'Product sales · 7d',
        value: rev ? money(rev.last7d.sales, rev.currency) : '—',
        /* Three real points, oldest first — the three windows the endpoint
           actually answers. Not a daily series; not invented. */
        series: rev
          ? [rev.last30d.sales / 30, rev.last7d.sales / 7, rev.last24h.sales]
          : undefined,
      },
      {
        label: 'Delivery & VAT · 7d',
        value: rev ? money(rev.last7d.delivery + rev.last7d.tax, rev.currency) : '—',
      },
      { label: 'Orders all time', value: String(orderCount) },
      { label: 'Waiting for payment', value: String(pending) },
      { label: 'Paid', value: String(paid) },
      {
        label: category ? `Low stock · ${categoryLabel}` : 'Low stock',
        value: `${data.lowStock.length}${data.lowStockMore ? '+' : ''}`,
      },
    ];
  }, [data, category, categoryLabel]);

  /** Every available unit in the shop — the denominator the bars are drawn against. */
  const storeAvailable = useMemo(
    () => (byCategory ?? []).reduce((n, r) => n + r.available, 0),
    [byCategory],
  );

  /**
   * The header's category picker, which is the page's scope control and therefore
   * sits in the header rather than in a card below the fold.
   *
   * Each row carries its own available count, and that is what lets the breakdown
   * card start closed: the comparison the card existed for is already in the panel,
   * one tap from the header, without spending a card's height on every visit.
   *
   * The name doubles as the filter value and is sent as `row.name` — the spelling
   * the catalogue uses — while `categoryFilter` folds both sides, so this list and
   * the inventory screen agree on which spools are PLA.
   */
  const categoryOptions = useMemo(
    () => [
      { value: '', label: 'Every category', meta: `${storeAvailable} available` },
      ...(byCategory ?? []).map((row) => ({
        value: row.name || UNCATEGORISED,
        label: row.name || 'Uncategorised',
        meta: `${row.available} available`,
      })),
    ],
    [byCategory, storeAvailable],
  );

  /**
   * The card's rows, narrowed to the page. With a category chosen the card answers
   * one question — how much of the store is this — instead of restating every
   * bucket the reader has just said they were not interested in.
   *
   * It falls back to the whole list when the chosen category has no stock row, so a
   * filter can never render an empty card: that reads as a broken request rather
   * than as an answer.
   */
  const bars = useMemo<CategoryBar[]>(() => {
    const rows = scoped && scoped.length > 0 ? scoped : (byCategory ?? []);
    return rows.map((row) => ({
      value: row.name || UNCATEGORISED,
      label: row.name || 'Uncategorised',
      available: row.available,
      variants: row.variants,
      lowStock: row.lowStock,
    }));
  }, [scoped, byCategory]);

  const orderCount = data ? data.ordersByStatus.reduce((n, r) => n + r.count, 0) : null;
  const lowStock = data ? data.lowStock.length : 0;
  const stuck = data?.emails.stuck ?? 0;

  return (
    <div className="page">
      <PageHeader
        title="Home"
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
        actions={
          byCategory && byCategory.length > 1 ? (
            <SearchSelect
              label="Category"
              value={category}
              options={categoryOptions}
              onChange={setCategory}
              align="right"
              style={{ width: '11rem' }}
            />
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
          range={category ? `${categoryLabel} only` : 'Store total'}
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

      {splitShown && bars.length > 0 ? (
        <Card
          title={category ? `Stock in ${categoryLabel}` : 'Stock by category'}
          action={
            category ? (
              <Button tone="plain" onClick={() => setCategory('')}>
                Show whole store
              </Button>
            ) : null
          }
        >
          <p className="muted">
            {category
              ? `${scoped?.reduce((n, r) => n + r.available, 0) ?? 0} of the store’s ${storeAvailable} available units, counted over the whole catalogue rather than a page.`
              : 'Every category in the catalogue, counted store-wide. Pick one to narrow the page.'}
          </p>
          <CategoryBars
            rows={bars}
            total={storeAvailable}
            selected={category}
            onPick={setCategory}
          />
          <p className="muted">
            An order with lines in two categories counts in both.{' '}
            <Link to="/analytics">Category sales</Link> charts the same split over time.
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

        <Link to="/promotions/discounts" className="bento__card bento__card--b">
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
