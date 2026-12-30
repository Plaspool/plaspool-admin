import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { hasDomain } from '../../../shared/roles';
import { pathParam, readJson, readQuery, str } from '../../middleware/errors';
import { requireAdmin, requireAuth } from '../../middleware/session';
import { currentDb, currentUser } from '../../app-env';
import type { AppEnv } from '../../app-env';
import { BadRequestError } from '../../repo/errors';
import { listAudit } from './audit';
import { listShopTags } from './tags';
import { BUYER_SORTS, buyerProfile, listBuyers, nudgeForReview, type BuyerSort } from './customers';
import { inventoryByCategory, listInventory } from './inventory';
import { basketFor, listProspects, sendsFor, type ProspectTab } from './prospects';
import { shopStats } from './stats';
import { ANALYTICS_RANGES, analyticsWindow, shopAnalytics } from './analytics';
import { discountAnalytics, recentSales } from './discount-analytics';
import { SurveySettingsBody, getSurveySettings, saveSurveySettings, surveyResults } from '../survey/repo';
import { requestEra } from '../era';

/**
 * The shop dashboard's read surface (HANDOFF §2 A4).
 *
 * MOUNTED INTO `shopApp()` AT `'/'`, so the paths below are relative to
 * `/api/shop` and `/admin/stats` is `/api/shop/admin/stats` on the wire — the
 * same two-line convention every other subsystem uses there.
 *
 * `requireAuth()` IS ATTACHED PER ROUTE, NEVER AS `use('*', …)`. Measured on the
 * blog side and recorded in `server/routes/posts.ts`: `app.route(prefix, router)`
 * flattens a router into its parent, so a blanket `use` here becomes
 * `use('/api/shop/*')` and applies to paths this file has never heard of — an
 * unrouted `/api/shop/nothing-here` answered **401 instead of 404**. Per route it
 * cannot leak, and forgetting one fails that route's own "401 without a session"
 * case.
 *
 * `requireAuth()` AND NOT `requireOwner()`, ON ALL FOUR. It matches the admin
 * order list and the admin product list, which any writer may already read — and
 * every route here is a projection of rows those two already return. Owner-only
 * is what contract §HTTP reserves for money-adjacent WRITES (cancel, refund,
 * sweep), and nothing in this directory writes anything.
 *
 * ⚠️  RELATED, AND UNCHANGED BY THIS WORK: the catalog still has no owner-only
 *     route at all, so any writer can set a price and publish a product
 *     (HANDOFF §1.9). That is a real gap and it is deliberately not closed here —
 *     tightening a permission on routes another workstream is building against,
 *     inside a change that only adds read routes, is how a shop admin discovers
 *     at 5 p.m. that they cannot publish.
 *
 * EVERY QUERY SCHEMA IS `.strict()`. A mistyped filter that is silently ignored
 * is worse than a refusal: `?belowOnl=1` would quietly return the entire
 * inventory and look like a shop with no low stock, which is the one thing this
 * screen exists to show.
 */
export const shopAdminRoutes = new Hono<AppEnv>();

const auth = requireAuth();

/**
 * `z.coerce.number()` because a query string is text, `.int()` so `?threshold=2.5`
 * is a 400 rather than a silently truncated filter, and a ceiling so a caller
 * cannot ask for a threshold that means "every variant in the shop" by accident.
 *
 * The floor is 0 and not 1: `available <= 0` is the sold-out list, which is the
 * threshold an operator actually wants some mornings. Negative is refused because
 * `available` only goes below zero for a backorderable variant, and those are
 * already included at any threshold ≥ 0.
 */
const threshold = z.coerce.number().int().min(0).max(1_000_000).optional();

/**
 * `category` scopes EVERY read on the route — the stock tiles and the order ones.
 * `stats.ts` passes it to `listInventory`, which reads it through the same
 * `categoryFilter` as the product list, so a dashboard narrowed to PLA cannot
 * disagree with the restocking screen about which variants are PLA; and to the
 * order reads, which reuse the two rules the analytics screen already ships:
 * an order counts under a category when it holds a line of it, and its delivery,
 * VAT and refunds are split across the categories it touched by line share.
 *
 * THE CATEGORIES OVERLAP ON THE ORDER READS, deliberately. An order holding a
 * printer and a spool is one order in each of the two, so no client may add the
 * per-category figures back into a store total. The alternative was this route
 * answering "how much filament is selling?" with the whole store's money and a
 * label placed three tiles away, which is what the owner rejected (2026-12-24).
 *
 * `-` is the uncategorised marker, bounded by `MAX_CATEGORY_BYTES` like every
 * other category on the wire.
 */
const StatsQueryParams = z.object({ threshold, category: str().max(400).optional() }).strict();

const PageQueryParams = z
  .object({
    cursor: str().optional(),
    /** `pageLimit` decides the range and answers 400 itself; this stops `?limit=abc` NaN-ing. */
    limit: z.coerce.number().int().optional(),
  })
  .strict();

/**
 * One variant's history, one product's, or the whole shop's.
 *
 * `.strict()` like every other query here: a mistyped `?variant=` that is
 * silently ignored would show the WHOLE shop's history under a heading naming
 * one variant, which on an audit surface is the worst kind of wrong.
 */
const AuditQueryParams = PageQueryParams.extend({
  kind: z.enum(['stock', 'price']).optional(),
  variantId: str().max(64).optional(),
  productId: str().max(64).optional(),
}).strict();

const InventoryQueryParams = PageQueryParams.extend({
  /**
   * SPELLED AS TWO LITERALS, not coerced from anything truthy. `?belowOnly=false`
   * is a string, and every truthiness test in JavaScript says it is true — a
   * filter that reads as applied, is not, and reports nothing. Two accepted
   * values means the third spelling is a 400 that names the field.
   */
  belowOnly: z.enum(['0', '1']).optional(),
  threshold,
  /**
   * The category an inventory row's product carries, or `-` for the
   * uncategorised ones. Ceiling is `MAX_CATEGORY_BYTES` from
   * `shared/validate.ts`, the same `str().max(400)` the catalog's own list
   * accepts, so one over-long spelling cannot be a filter here and a 400 there.
   */
  category: str().max(400).optional(),
}).strict();

/**
 * The four tabs `prospects.ts` knows, plus the search box every tab shares.
 *
 * `tab` IS OPTIONAL HERE AND REQUIRED ON `ProspectQuery` — the route below
 * supplies the default, so an absent `?tab=` reads as "show me the baskets"
 * rather than a 400 demanding a caller name one.
 */
const DEFAULT_PROSPECT_TAB: ProspectTab = 'basket';

const BuyerQueryParams = PageQueryParams.extend({
  sort: z.enum(Object.keys(BUYER_SORTS) as [BuyerSort, ...BuyerSort[]]).optional(),
  query: str().max(200).optional(),
  reviews: z.enum(['left', 'waiting', 'none']).optional(),
}).strict();

const ProspectQueryParams = PageQueryParams.extend({
  tab: z.enum(['basket', 'account', 'subscriber', 'all']).optional(),
  query: str().max(200).optional(),
}).strict();

/**
 * No parameters at all, and the empty schema is what says so.
 *
 * `readQuery` against `.strict()` makes `?limit=10` on this route a 400 rather
 * than a page-sized subset of a list that does not paginate. The category list is
 * bounded by how many distinct values a shop has typed, which is tens.
 */
const NoQueryParams = z.object({}).strict();

/**
 * `days` is an enum of the ranges the picker offers, not a free integer —
 * every value is a scan bound (`server/shop/admin/analytics.ts`).
 */
const AnalyticsQueryParams = z
  .object({
    days: z.enum(ANALYTICS_RANGES).optional(),
    category: str().max(200).optional(),
    product: str().max(64).optional(),
    source: z.enum(['online', 'manual']).optional(),
    discount: str()
      .max(80)
      .regex(/^(all|with|without|points|other|code:.+)$/)
      .optional(),
  })
  .strict();

const analyticsScope = (c: Context<AppEnv>) => {
  const { days, ...filter } = readQuery(c, AnalyticsQueryParams);
  return { now: Date.now(), days: Number(days ?? '30'), era: requestEra(c), ...filter };
};

shopAdminRoutes.get('/admin/analytics', auth, async (c) =>
  c.json(await shopAnalytics(currentDb(c), analyticsScope(c))),
);
shopAdminRoutes.get('/admin/analytics/discounts', auth, async (c) =>
  c.json(await discountAnalytics(currentDb(c), analyticsScope(c))),
);
shopAdminRoutes.get('/admin/analytics/sales', auth, async (c) =>
  c.json(await recentSales(currentDb(c), analyticsScope(c))),
);

shopAdminRoutes.get('/admin/analytics/heard-from', auth, async (c) => {
  const { days } = readQuery(c, z.object({ days: z.enum(ANALYTICS_RANGES).optional() }).strict());
  return c.json(
    await surveyResults(currentDb(c), {
      ...analyticsWindow({ now: Date.now(), days: Number(days ?? '30'), era: requestEra(c) }),
      withEmails: hasDomain(currentUser(c).role, 'customers'),
    }),
  );
});

shopAdminRoutes.put('/admin/analytics/heard-from/settings', requireAdmin(), async (c) => {
  const body = await readJson(c, SurveySettingsBody);
  if (!(await saveSurveySettings(currentDb(c), body, currentUser(c).id))) return c.json({ error: 'conflict' }, 409);
  return c.json({ settings: await getSurveySettings(currentDb(c)) });
});

shopAdminRoutes.get('/admin/stats', auth, async (c) => {
  const q = readQuery(c, StatsQueryParams);
  /*
   * `Date.now()` IS READ HERE AND PASSED DOWN, rather than called inside each
   * aggregate. The three revenue windows have to be measured from ONE instant or
   * a slow query can put "last 24 hours" and "last 7 days" on different clocks —
   * and `generatedAt` in the response is that same number, so a reader can
   * reconstruct every boundary from the body alone.
   */
  return c.json(
    await shopStats(currentDb(c), {
      now: Date.now(),
      threshold: q.threshold,
      category: q.category,
      era: requestEra(c),
    }),
  );
});

shopAdminRoutes.get('/admin/customers', auth, async (c) => {
  const q = readQuery(c, BuyerQueryParams);
  return c.json(await listBuyers(currentDb(c), q));
});

shopAdminRoutes.get('/admin/customers/profile/:email', auth, async (c) =>
  c.json(await buyerProfile(currentDb(c), pathParam(c, 'email'))),
);

shopAdminRoutes.post('/admin/customers/profile/:email/ask-for-review', auth, async (c) =>
  c.json(await nudgeForReview(currentDb(c), pathParam(c, 'email'))),
);

/**
 * WHO HAS NOT BOUGHT YET, tab by tab, and one person's basket — `prospects.ts`
 * carries the whole shape of both: why the tabs are disjoint, why the address
 * is folded the way it is, and why a basket is quoted live rather than frozen.
 *
 * NESTED UNDER `/admin/customers` ON PURPOSE. `server/middleware/permissions.ts`
 * carries `{ prefix: '/api/shop/admin/customers', domain: 'customers' }`, so
 * these two routes are gated by the existing rule and no permission change was
 * needed. Sending to these people is a separate surface on `/api/admin/email/`,
 * domain `marketing` — each route on the domain its API is in, the way Spools
 * split its four screens.
 *
 * REGISTERED ABOVE ANY `/admin/customers/:id` THAT IS EVER ADDED. A fixed
 * segment must never sit below a dynamic one — the same ordering discipline
 * the marketing app's own header records — and today there is no such route to
 * collide with, so this is a note for whoever adds one next.
 */
shopAdminRoutes.get('/admin/customers/prospects', auth, async (c) => {
  const q = readQuery(c, ProspectQueryParams);
  return c.json(await listProspects(currentDb(c), { ...q, tab: q.tab ?? DEFAULT_PROSPECT_TAB }));
});

/**
 * One person's basket, read the same way the broadcast drain reads it
 * (`basketFor`'s own header explains why one statement serves both), plus what
 * the shop has emailed them (`sendsFor`) — the history the owner asked to see
 * alongside a prospect's basket. A cross-domain read of `email_*` tables, not a
 * write and not a new surface, so it stays gated by the existing `customers`
 * permission rule rather than earning one of its own.
 *
 * `pathParam`, NOT A BARE `c.req.param` — the boundary `server/nul-bytes.test.ts`
 * walks every route to enforce, so a NUL in the segment is a 400 rather than a
 * 500 that never should have reached the driver. `basketFor` folds and rejects
 * a NUL of its own further in; the check here is only for the segment being
 * BLANK — whitespace that folds to nothing — which would otherwise read back as
 * an honest 200 null basket rather than the caller having named nobody at all.
 */
shopAdminRoutes.get('/admin/customers/prospects/:email', auth, async (c) => {
  const email = pathParam(c, 'email');
  if (email.trim() === '') throw new BadRequestError('email');
  const db = currentDb(c);
  const [basket, sends] = await Promise.all([basketFor(db, email), sendsFor(db, email)]);
  return c.json({ basket, sends });
});

shopAdminRoutes.get('/admin/inventory', auth, async (c) => {
  const q = readQuery(c, InventoryQueryParams);
  return c.json(
    await listInventory(currentDb(c), {
      belowOnly: q.belowOnly === '1',
      threshold: q.threshold,
      category: q.category,
      cursor: q.cursor,
      limit: q.limit,
    }),
  );
});

/**
 * Only `threshold`, because the low-stock column is the one number here that is
 * not fixed by the data: it means "at or under what?". No `limit` and no cursor —
 * see the route below for why the row count is already bounded.
 */
const InventoryCategoriesQueryParams = z.object({ threshold }).strict();

/**
 * Stock totalled per category, whole catalogue, unpaginated.
 *
 * ITS OWN ROUTE RATHER THAN ANOTHER FIELD ON `/admin/inventory`, because the two
 * answer different questions and one of them is bounded: the list is 25 rows of a
 * cursor, this is every category the shop has. Folding it into the list response
 * would also make `shopStats`, which calls `listInventory` for its low-stock head,
 * pay for an aggregate it does not read.
 *
 * The count of categories is bounded by how many distinct values a shop has typed
 * — tens, per the note on `NoQueryParams` — so there is no `limit` and no cursor.
 *
 * REGISTERED ABOVE ANY `GET /admin/inventory/:variantId` THAT IS EVER ADDED, the
 * same ordering rule `/admin/customers/prospects` records: a fixed segment must not
 * sit below a dynamic one.
 */
shopAdminRoutes.get('/admin/inventory/categories', auth, async (c) => {
  const q = readQuery(c, InventoryCategoriesQueryParams);
  return c.json({ items: await inventoryByCategory(currentDb(c), { threshold: q.threshold }) });
});

/**
 * WHAT CHANGED, WHO CHANGED IT, AND WHY — over two sources that were already
 * durable and had no reader. See `audit.ts` for why this adds no table.
 *
 * `requireAuth` and not `requireOwner`, matching the rest of this directory: it
 * is a projection of rows a writer can already see on the product form, and an
 * audit trail only the owner may read is one nobody consults.
 */
shopAdminRoutes.get('/admin/audit', auth, async (c) => {
  const q = readQuery(c, AuditQueryParams);
  return c.json(await listAudit(currentDb(c), q));
});

/*
 * `GET /admin/categories` MOVED TO `server/shop/catalog/routes.ts` (migration
 * 0200). It now returns the UNION of the managed `shop_categories` table and the
 * values still in use as free text, which is a superset of the `{name, count}`
 * this route used to serve — the product filter reads the same two fields and is
 * unaffected.
 *
 * It moved rather than gaining a sibling because two endpoints answering "what
 * categories are there?" with different rules is the confusion the managed table
 * exists to end. It lives with the category WRITES, which cannot live here: this
 * directory's header states that nothing in it writes anything, and its blanket
 * `requireAuth()` decision is derived from that.
 */

/** The tag box's vocabulary — the no-params rule, and the reason for it. */
shopAdminRoutes.get('/admin/tags', auth, async (c) => {
  readQuery(c, NoQueryParams);
  return c.json({ items: await listShopTags(currentDb(c)) });
});
