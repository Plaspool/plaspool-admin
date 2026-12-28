import { listShipByHand } from '../logistics/dispatch';
import type { ShipByHand } from '../logistics/dispatch';
import { sql, type SQL } from 'drizzle-orm';
import { toEpochMs, toEpochMsOrNull } from '../../db/client';
import type { Db } from '../../db/client';
import { EMAIL_ATTEMPT_LIMIT } from '../orders/repo/emails';
import { eraBounds, eraScope, type Era } from '../era';
import { categoryFilter } from '../catalog/fold';
import type { OrderStatus } from '../orders/repo/orders';
import { MONEY_EXPRESSIONS, MONEY_FIELDS, readMoney, type AnalyticsMoney } from './analytics';
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  listInventory,
  type InventoryRow,
} from './inventory';

/**
 * The shop dashboard, in one request (HANDOFF §2 A4).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ONE ROUTE AND FIVE STATEMENTS, AND THE COUNT OF STATEMENTS IS FIXED.
 *
 * Five aggregates run per call whether the shop holds ten orders or ten
 * thousand: orders by status, revenue by window, the low-stock head, the email
 * backlog, the latest five orders. Nothing here loops over rows issuing queries —
 * the shape this file exists to avoid is a dashboard that reads every order and
 * then asks the database something about each one, which is fine on the developer's
 * machine and is a timeout on the deployment.
 *
 * A `category` NEVER ADDS A SIXTH STATEMENT. It swaps the SQL of three of the
 * five for the category-shaped version of the SAME question, which is how
 * `shopAnalytics` handles its own filter ("a null path runs the original queries
 * unchanged, so the default screen cannot regress"). With no category selected
 * every statement below is byte-identical to what it was before filtering.
 *
 * WHY NOT ONE STATEMENT WITH FIVE CTEs. It would be one round trip instead of
 * five, and it would also make every one of these numbers unreadable and
 * untestable in isolation — and four of the five are already index-backed, so the
 * saving is latency rather than work. Five named functions' worth of SQL in one
 * statement is how the aggregate nobody can explain gets shipped.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * NO NEW TABLE, NO ROLLUP, NO CACHE. Every number below is computed from the rows
 * that already exist, at read time. A materialised summary would be a second
 * source of truth about money, and the failure mode of one that drifts is a
 * dashboard that is confidently wrong — which is worse than a dashboard that
 * takes 40 ms.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** HANDOFF §2 A4: "latest 5 orders". */
export const LATEST_ORDER_COUNT = 5;

/**
 * How many low-stock variants the dashboard carries.
 *
 * A HEAD, NOT THE LIST, and `lowStockMore` says so rather than leaving the caller
 * to guess. The full list is `GET /api/shop/admin/inventory?belowOnly=1`, which
 * paginates; a stat tile that silently showed the first twenty of two hundred
 * would be the truncation `pageLimit` refuses to do elsewhere ("silently handing
 * back 100 makes a truncated page indistinguishable from a complete one").
 */
export const LOW_STOCK_PREVIEW = 20;

/**
 * The category a sold line belongs to, folded exactly as `categoryFilter` folds a
 * product's: the name frozen on the line at sale time, else the product's current
 * category, empty treated as none.
 *
 * The snapshot wins because that is the rule `analytics.ts` ships and the owner
 * accepted — renaming a category must not restate the past — and it has to be the
 * SAME expression here or the Home tile and the Category sales card would disagree
 * about which orders a category owns while agreeing about everything else. Both
 * order-line write paths store `NULLIF(p.category, '')`, so the snapshot is either
 * NULL or non-empty; the expression is copied rather than re-derived for that reason.
 */
const LINE_CATEGORY = sql`coalesce(l.category_name, nullif(p.category, ''))`;

/**
 * `AND EXISTS (…)`: restrict a `shop_orders o` scan to orders that carry the
 * category. Empty fragment when no category is chosen, so the unfiltered queries
 * keep their exact previous text.
 *
 * A SEMI-JOIN, NOT A JOIN. Joining the lines would multiply each order by its own
 * line count and every `count(*)` and `sum(o.grand_total)` below would report a
 * spool shop's orders several times over — the loudest kind of wrong, because the
 * number grows with catalogue depth and still looks like a count.
 *
 * The variant and product joins are LEFT for the same reason `analytics.ts` makes
 * them LEFT: a line whose variant has since been removed still carries its frozen
 * `category_name`, and dropping that order would understate a category that sold
 * something now deleted.
 */
function categoryOrderScope(category: string | undefined): SQL {
  const filter = categoryFilter(LINE_CATEGORY, category);
  if (!filter) return sql``;
  return sql`AND EXISTS (
    SELECT 1
      FROM shop_order_lines l
      LEFT JOIN shop_variants v ON v.id = l.variant_id
      LEFT JOIN shop_products p ON p.id = v.product_id
     WHERE l.order_id = o.id
       AND ${filter})`;
}

export interface OrderStatusTotal {
  status: OrderStatus;
  currency: string;
  count: number;
  /** Sum of `grandTotal`, MINOR UNITS. Not net of refunds — see `revenue`. */
  total: number;
}

export interface RevenueWindow {
  currency: string;
  /**
   * Each window is the full money split (minor units, over orders paid in the
   * window): `sales` is ITEM PRICES — the subtotals — and delivery, VAT,
   * discounts, what was charged, what was refunded and the net all have their
   * own name. These used to be one `number` each, the net, and the Home tile
   * printed that as "Revenue" — so a 28,000 order with 3,000 delivery read as
   * 31,000 of sales (owner, 2026-09-06). Same shape as the analytics screen.
   */
  last24h: AnalyticsMoney;
  last7d: AnalyticsMoney;
  last30d: AnalyticsMoney;
}

export interface EmailBacklog {
  /** Written, not yet handed to a mailer, still inside the attempt budget. */
  pending: number;
  /** Written, not sent, and out of attempts. Nothing will retry these. */
  stuck: number;
  /** Delivered. Counted so "0 pending" can be told from "no email ever". */
  sent: number;
  /**
   * When the oldest still-waiting intent was written, or `null` if none is.
   *
   * THE COUNT ALONE CANNOT SAY WHETHER THE QUEUE IS MOVING. `pending` goes
   * above zero after every order and back to zero on the next sweep, so a
   * reader shown "2 waiting" learns nothing, and an alert keyed on it fires on
   * the happy path until people stop reading it. An AGE separates the ordinary
   * minute from a queue that nothing is draining.
   */
  oldestPendingAt: number | null;
}

export interface LatestOrder {
  id: string;
  orderNumber: string;
  email: string;
  status: OrderStatus;
  currency: string;
  grandTotal: number;
  placedAt: number;
}

export interface ShopStats {
  /** The instant every number below was taken at. The windows are relative to it. */
  generatedAt: number;
  ordersByStatus: OrderStatusTotal[];
  revenue: RevenueWindow[];
  lowStockThreshold: number;
  lowStock: InventoryRow[];
  /** There are more low-stock variants than `lowStock` carries. */
  lowStockMore: boolean;
  emails: EmailBacklog;
  latestOrders: LatestOrder[];
  /** Paid orders the automatic booking gave up on. */
  shipByHand: ShipByHand[];
}

export interface StatsQuery {
  /** Passed in rather than read from the clock, so the windows are testable. */
  now: number;
  threshold?: number;
  /**
   * Scopes EVERY read on the route: the stock head, the order counts, the money
   * windows and the latest-order strip.
   *
   * The stock read goes straight to `listInventory`, so a PLA tile and the PLA
   * table cannot disagree about which spools are PLA. The order reads go through
   * `categoryOrderScope` / `scopedRevenue`, which reuse the two rules the analytics
   * screen already ships and the owner approved: an ORDER is in scope when it
   * contains at least one line of the category, and an order's delivery, VAT and
   * refunds are then split across the categories it touched by subtotal share.
   *
   * The categories therefore OVERLAP on the counts — an order holding a printer
   * and a spool is one order in each of the two — and that is the honest shape of
   * the question. The alternative, which is what this field used to refuse to do,
   * is a dashboard that answers "how much filament is selling?" with the whole
   * store's money and a label three tiles away (owner, 2026-12-24).
   */
  category?: string;
  /**
   * Which era the tiles count. REQUIRED, for the reason `listAllOrders` gives:
   * the Home tiles are the numbers an operator quotes, and a default that quietly
   * chose the archive would put a year of pre-launch orders behind a tile labelled
   * as the live shop.
   */
  era: Era;
}

/**
 * Orders by status, with their money.
 *
 * GROUPED BY `(status, currency)` AND NOT BY STATUS ALONE. Money is an integer
 * count of minor units plus an ISO-4217 code, and two codes cannot be added —
 * summing GBP and EUR into one integer produces a number that looks like a total
 * and reconciles against nothing. Contract §13 gives the shop one store currency
 * in v1, so in practice this returns one row per status; the grouping is what
 * makes the day that stops being true visible instead of silently wrong.
 *
 * A STATUS WITH NO ORDERS HAS NO ROW, and that is deliberate rather than an
 * oversight the client has to work around. A `{ status: 'refunded', count: 0 }`
 * row would have to carry a currency, and there is no order to take one from —
 * inventing `'GBP'` there would be this file asserting a fact it does not have.
 * The six statuses are a closed set the client already knows (`OrderStatus`), so
 * rendering a zero for an absent row is one line there and a lie here.
 *
 * UNDER A CATEGORY, `count` is orders CONTAINING that category and the categories
 * overlap by design. `total` is then the whole grand total of each such order —
 * an order that spans two categories carries its full total into both, which is
 * why no screen may add these `total`s across categories. The Home tiles read
 * counts only; the money a category actually earned is `revenue` below, which
 * allocates instead of repeating.
 */
async function ordersByStatus(db: Db, era: Era, category?: string): Promise<OrderStatusTotal[]> {
  const res = await db.execute(sql`
    SELECT o.status                  AS status,
           o.currency                AS currency,
           count(*)::int             AS count,
           sum(o.grand_total)::bigint AS total
      FROM shop_orders o
     WHERE ${eraScope('o.placed_at', era)} ${categoryOrderScope(category)}
     GROUP BY o.status, o.currency
     ORDER BY o.status ASC, o.currency ASC`);
  return res.rows.map((row) => ({
    status: row.status as OrderStatus,
    currency: String(row.currency),
    count: Number(row.count),
    // `sum(int)` is int8: a number under PGlite's default parser and a string
    // under Neon and under the Neon-like parser the suites run (spec §9).
    total: Number(row.total),
  }));
}

/**
 * Revenue over three trailing windows.
 *
 * "TRAILING 24 HOURS", NOT "TODAY", AND THE NAME IS THE HONEST ONE. A calendar
 * "today" needs a timezone, and this deployment has none: there is no store
 * timezone column, no operator preference, and `Intl` in a serverless function
 * would answer UTC. A midnight boundary computed in UTC and labelled "today"
 * is a number that changes at 1 a.m. for a London shop in summer and at 4 p.m.
 * for one in Auckland, with nothing on the screen to explain it. A trailing
 * window is the same number for every reader, reproducible from `generatedAt`.
 *
 * IT COUNTS MONEY TAKEN, NOT ORDERS PLACED: the window is over `paid_at`, and an
 * order that has not been paid contributes nothing however recently it was
 * placed. `grand_total - refunded_total` is the net — a fully refunded order
 * nets to zero rather than disappearing, which is what makes a refunded day's
 * revenue go DOWN instead of the order silently leaving the count.
 *
 * EVERY FIELD OF THE SPLIT, PER WINDOW, from the one `MONEY_EXPRESSIONS` map
 * the analytics screen sums with — 7 fields × 3 windows, each a `FILTER`ed
 * aggregate over the same 30-day scan. A refund is order-level money and
 * nets only `net`; `sales` stays what the items sold for.
 *
 * ONE PASS OVER THE 30-DAY SET, WITH `FILTER` NARROWING IT TWICE. The `WHERE`
 * bounds the scan to the widest window; the two narrower ones are aggregate
 * filters over the same rows rather than two more queries.
 *
 * UNDER A CATEGORY THE SHAPE CHANGES BUT THE QUESTION DOES NOT. Order-level money
 * cannot be summed over lines — it lives on the order — so the lines carry a weight
 * `w` and each order's delivery, VAT, discounts and refunds are split across the
 * categories it touched. That is `analytics.ts`'s allocation restated, not a second
 * rule: `sales` comes from the line prices of the category (exact, unweighted) and
 * every order-level field is multiplied by the line's share of its order, so the
 * categories add back up to the store rather than each claiming the whole.
 */
async function revenue(
  db: Db,
  now: number,
  era: Era,
  category?: string,
): Promise<RevenueWindow[]> {
  /*
   * CLAMPED TO THE ERA, THE SAME WAY `shopAnalytics` clamps its window: a trailing
   * window cannot reach back past the instant this era began, and the widest
   * window's `WHERE` also carries the era's end so the two narrower `FILTER`s
   * inherit it. In the launch era before the store has traded, all three windows
   * collapse onto the same short span — which is the honest answer, and the one
   * the switcher exists to show.
   */
  const bounds = eraBounds(era, now);
  const windows = [
    { suffix: '_24h', since: Math.max(now - DAY_MS, bounds.from) },
    { suffix: '_7d', since: Math.max(now - 7 * DAY_MS, bounds.from) },
    { suffix: '_30d', since: Math.max(now - 30 * DAY_MS, bounds.from) },
  ];
  /* A whitespace-only category is "no filter" to `categoryFilter`, and the
   * whole-store pass below is both cheaper and identical — so it is taken. */
  const catFilter = categoryFilter(sql`cat`, category);
  if (catFilter) return scopedRevenue(db, windows, bounds.to, catFilter);
  const columns = sql.join(
    windows.flatMap((w) =>
      MONEY_FIELDS.map(
        (f) =>
          /* Quoted: see `MONEY_COLUMNS` — Postgres folds an unquoted alias. */
          sql`COALESCE(sum(${sql.raw(MONEY_EXPRESSIONS[f])}) FILTER (WHERE o.paid_at >= ${w.since}), 0)::bigint AS ${sql.raw(`"${f}${w.suffix}"`)}`,
      ),
    ),
    sql.raw(', '),
  );
  const res = await db.execute(sql`
    SELECT o.currency AS currency, ${columns}
      FROM shop_orders o
     WHERE o.paid_at IS NOT NULL AND o.paid_at >= ${windows[2].since}
       AND o.paid_at < ${bounds.to}
     GROUP BY o.currency
     ORDER BY o.currency ASC`);
  return res.rows.map((row) => ({
    currency: String(row.currency),
    last24h: readMoney(row, '_24h'),
    last7d: readMoney(row, '_7d'),
    last30d: readMoney(row, '_30d'),
  }));
}

/** Each order-level money field as an expression over the `scoped` rows, with the
 *  `o.` alias stripped. DERIVED from `MONEY_EXPRESSIONS` rather than restated, so
 *  "a discount" means one thing in this file and one thing on the analytics
 *  screen — the map's whole reason for existing. */
const WEIGHTED_FIELDS = Object.fromEntries(
  MONEY_FIELDS.filter((f) => f !== 'sales').map((f) => [
    f,
    MONEY_EXPRESSIONS[f].replace(/\bo\.\w+/g, (m) => m.slice(2)),
  ]),
) as Record<Exclude<keyof AnalyticsMoney, 'sales'>, string>;

/**
 * The three windows for ONE category, in one statement.
 *
 * The weight is computed over every line of every order in the widest window BEFORE
 * the category filter is applied, which is the whole trick: `w` sums to 1 per order,
 * so dropping the lines that are not this category afterwards still leaves the
 * category holding exactly its share of each order's money. Computing `w` after
 * filtering would renormalise it to 1 inside each category and bill the same
 * delivery to all of them.
 *
 * `currency` is grouped rather than assumed, for the reason `ordersByStatus` gives:
 * two ISO codes cannot be added.
 *
 * ⚠️  THE PARENTHESIS IN THE WEIGHTED CELLS ARE LOAD-BEARING, AND GETTING THEM
 * WRONG IS NOT A TYPE ERROR. `round(x, 0)` takes two arguments, so the `)` that
 * closes `round` is not the one that closes `COALESCE` — and a missing paren here
 * compiles, lints, builds and ships, then fails at runtime as Postgres 42601
 * `syntax error at or near "AS"` on every category request, with the whole
 * dashboard tile reading `internal`. `analytics.ts`'s equivalent never hit this
 * because it calls one-argument `round(sum(...))`, whose closing paren DOES belong
 * to `COALESCE`. This file has no database-backed test in CI (typecheck, lint and
 * build are the gates), so the only thing standing between this and production is
 * running the query. Do it before changing it again.
 */
async function scopedRevenue(
  db: Db,
  windows: { suffix: string; since: number }[],
  until: number,
  catFilter: SQL,
): Promise<RevenueWindow[]> {
  const cells = windows.flatMap((w) =>
    MONEY_FIELDS.map((f) =>
      /* Quoted aliases, or Postgres folds `deliveryWaived_7d` to lowercase and
       * `readMoney` reads back 0 — the trap `MONEY_COLUMNS` already records. */
      f === 'sales'
        ? sql`COALESCE(sum(line_total) FILTER (WHERE paid_at >= ${w.since}), 0)::bigint AS ${sql.raw(`"sales${w.suffix}"`)}`
        : sql`COALESCE(round(sum((${sql.raw(WEIGHTED_FIELDS[f])}) * w) FILTER (WHERE paid_at >= ${w.since}), 0), 0)::bigint AS ${sql.raw(`"${f}${w.suffix}"`)}`,
    ),
  );
  const res = await db.execute(sql`
    WITH scoped AS (
      SELECT l.line_total,
             lower(coalesce(l.category_name, nullif(p.category, ''))) AS cat,
             o.currency, o.paid_at,
             o.grand_total, o.subtotal, o.shipping_total, o.shipping_waived, o.tax_total,
             o.add_on_total, o.refunded_total,
             CASE WHEN sum(l.line_total) OVER (PARTITION BY l.order_id) <> 0
                  THEN l.line_total::numeric / sum(l.line_total) OVER (PARTITION BY l.order_id)
                  WHEN sum(l.qty) OVER (PARTITION BY l.order_id) <> 0
                  THEN l.qty::numeric / sum(l.qty) OVER (PARTITION BY l.order_id)
                  ELSE 0 END AS w
        FROM shop_order_lines l
        JOIN shop_orders o ON o.id = l.order_id
        LEFT JOIN shop_variants v ON v.id = l.variant_id
        LEFT JOIN shop_products p ON p.id = v.product_id
       WHERE o.paid_at IS NOT NULL AND o.paid_at >= ${windows[2].since} AND o.paid_at < ${until}
    )
    SELECT currency, ${sql.join(cells, sql.raw(', '))}
      FROM scoped
     WHERE ${catFilter}
     GROUP BY currency
     ORDER BY currency ASC`);
  return res.rows.map((row) => ({
    currency: String(row.currency),
    last24h: readMoney(row, '_24h'),
    last7d: readMoney(row, '_7d'),
    last30d: readMoney(row, '_30d'),
  }));
}

/**
 * The order-email outbox, as three numbers.
 *
 * `stuck` IS SEPARATE FROM `pending` BECAUSE NOTHING WILL EVER RETRY IT.
 * `sweepEmailIntents` stops at `EMAIL_ATTEMPT_LIMIT` attempts and leaves the row
 * in place with its `last_error` — deliberately, so one undeliverable address
 * cannot consume every sweep's budget forever. Folded into one "unsent" number,
 * a permanently failed confirmation would sit in the same tile as a message that
 * goes out in the next sweep, and the operator would watch the count fail to
 * drop with no way to tell which half was moving.
 *
 * ⚠️  `sent` MEANS "HANDED TO THE MAILER", exactly as the admin order view's
 *     `emails` do. The default `LoggingMailer` records the message and delivers
 *     nothing (HANDOFF §1.11), so a non-zero `sent` on a deployment with no real
 *     mailer wired is truthful about this system and says nothing about anybody's
 *     inbox.
 */
async function emailBacklog(db: Db): Promise<EmailBacklog> {
  /* `dismissed_at IS NULL` on both unsent buckets (migration 0660): a dismissed
   * intent is one the operator has ruled on, and counting it in `stuck` would
   * make the Home banner un-clearable by the very screen built to clear it. */
  const res = await db.execute(sql`
    SELECT count(*) FILTER (WHERE e.sent_at IS NULL AND e.dismissed_at IS NULL
                              AND e.attempts <  ${EMAIL_ATTEMPT_LIMIT})::int AS pending,
           count(*) FILTER (WHERE e.sent_at IS NULL AND e.dismissed_at IS NULL
                              AND e.attempts >= ${EMAIL_ATTEMPT_LIMIT})::int AS stuck,
           count(*) FILTER (WHERE e.sent_at IS NOT NULL)::int                AS sent,
           /* THE AGE OF THE OLDEST THING STILL WAITING, which is the only way to
            * tell a queue that is MOVING from one that is not. A count cannot:
            * pending is briefly non-zero after every single order, so an alert
            * on the count alone fires on the happy path and teaches the reader
            * to ignore it. Measured 2026-09-08 on the preview host, where three
            * intents sat at attempts = 0 indefinitely because nothing there
            * calls the sweep — a state indistinguishable, by count, from an
            * order placed one second ago.
            *
            * Column names are BARE in here on purpose: a backtick inside a
            * sql template literal closes it, and the error it produces names
            * neither SQL nor the backtick (CLAUDE.md §5). */
           min(e.created_at) FILTER (WHERE e.sent_at IS NULL AND e.dismissed_at IS NULL
                              AND e.attempts <  ${EMAIL_ATTEMPT_LIMIT})      AS oldest_pending_at
      FROM shop_order_email_intents e`);
  const row = res.rows[0];
  return {
    pending: Number(row.pending),
    stuck: Number(row.stuck),
    sent: Number(row.sent),
    /* NULL whenever `pending` is 0 — an empty queue has no oldest member, and
     * `toEpochMsOrNull` keeps that distinct from the epoch. */
    oldestPendingAt: toEpochMsOrNull(row.oldest_pending_at),
  };
}

/**
 * The five most recent orders, as a strip rather than as order objects.
 *
 * NO LINES, and that is what keeps this cheap: `GET /admin/orders` aggregates
 * every line of every order it returns, which is right for a list an operator
 * works from and wrong for a dashboard strip nobody reads the contents of. Seven
 * columns, five rows, and the client links each to `/admin/orders/:id` for the
 * rest.
 *
 * ⚠️  THE ONE PART OF THIS ROUTE THAT IS NOT INDEX-BACKED. `shop_orders` carries
 *     `(customer_id, placed_at DESC, id)` and `(status, placed_at DESC, id)` but
 *     nothing on `placed_at` alone, so this is a top-N sort over the table.
 *     Postgres does it as a bounded heapsort and it costs nothing at the scale a
 *     dashboard is for; a shop that outgrows it wants
 *     `CREATE INDEX … ON shop_orders (placed_at DESC, id)`, which is a migration
 *     and HANDOFF §2 A4 explicitly allocates none to this work. Recorded here so
 *     it is a known cost rather than a surprise.
 *
 * UNDER A CATEGORY THE STRIP SHOWS THAT CATEGORY'S ORDERS, which is what the
 * operator is asking when they narrow the page: "show me the filament orders".
 * An order is listed when ANY of its lines is of the category, so a mixed order
 * appears under each of its categories — the same overlap the counts above have.
 */
async function latestOrders(db: Db, era: Era, category?: string): Promise<LatestOrder[]> {
  const res = await db.execute(sql`
    SELECT o.id, o.order_number, o.email, o.status, o.currency, o.grand_total, o.placed_at
      FROM shop_orders o
     WHERE ${eraScope('o.placed_at', era)} ${categoryOrderScope(category)}
     ORDER BY o.placed_at DESC, o.id ASC
     LIMIT ${LATEST_ORDER_COUNT}`);
  return res.rows.map((row) => ({
    id: String(row.id),
    orderNumber: String(row.order_number),
    email: String(row.email),
    status: row.status as OrderStatus,
    currency: String(row.currency),
    grandTotal: Number(row.grand_total),
    placedAt: toEpochMs(row.placed_at),
  }));
}

/**
 * The whole dashboard.
 *
 * THE FIVE READS RUN IN PARALLEL. They are independent — no result feeds
 * another — and the production driver is Neon over HTTP, where each statement is
 * its own request: sequentially that is five round trips of latency for work that
 * costs one. `Promise.all` is safe here for the same reason it would not be on a
 * write path: nothing below writes anything, so there is no ordering to preserve
 * and no statement whose failure should abandon another's effect.
 *
 * THE SNAPSHOT IS NOT ATOMIC AND DOES NOT NEED TO BE. Five statements see five
 * instants, so an order paid between the first and the third appears in one
 * number and not another. On a dashboard refreshed every few seconds that is
 * invisible; buying atomicity would mean a repeatable-read transaction, which the
 * Neon HTTP driver refuses outright (`db.transaction` throws on it — the
 * divergence `server/repo/posts.ts` documents). Stated rather than pretended.
 */
export async function shopStats(db: Db, q: StatsQuery): Promise<ShopStats> {
  const lowStockThreshold = q.threshold ?? DEFAULT_LOW_STOCK_THRESHOLD;

  const [statuses, revenues, low, emails, latest, shipByHand] = await Promise.all([
    ordersByStatus(db, q.era, q.category),
    revenue(db, q.now, q.era, q.category),
    listInventory(db, {
      belowOnly: true,
      threshold: lowStockThreshold,
      category: q.category,
      limit: LOW_STOCK_PREVIEW,
    }),
    emailBacklog(db),
    latestOrders(db, q.era, q.category),
    listShipByHand(db),
  ]);

  return {
    generatedAt: q.now,
    ordersByStatus: statuses,
    revenue: revenues,
    lowStockThreshold,
    lowStock: low.items,
    // `nextCursor` is `listInventory`'s own "there is another page" evidence,
    // reused rather than recomputed with a second COUNT.
    lowStockMore: low.nextCursor !== null,
    emails,
    latestOrders: latest,
    shipByHand,
  };
}
