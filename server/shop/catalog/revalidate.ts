import { sql } from 'drizzle-orm';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Db } from '../../db/client';
import { storefrontRevalidateUrl } from './utils/revalidate-url';

export type RevalidateScope = 'catalog' | 'reviews' | 'marketing' | 'add-ons' | 'blog' | 'all';

/**
 * Pushing cache invalidations to the storefront after a catalogue write.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * WHAT THIS IS FOR. The storefront (a Cloudflare Worker) caches its product
 * fetch for 3600s. Without a push, an edit made here is invisible to shoppers
 * for up to an hour. `POST <storefront>/api/revalidate` purges it:
 *
 *     {"slug": "pla-filament"}  → that product page AND the catalogue lists
 *     {}                        → the catalogue lists only
 *
 * THE ENDPOINT ALWAYS PURGES THE LISTS, slug or not — editing one product
 * changes the grids it appears in, and those read a different cached fetch than
 * the product page does. So one request per product is the whole job; there is
 * never a second one "to also refresh the listings".
 *
 * SEVERAL WRITES IN ONE SAVE SEND ONE REQUEST, under `changes`. A failed request is
 * tried again three times, and `revalidateChangedSince` sweeps up behind all of it
 * every five minutes, so the worst case is minutes rather than an expired timer.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * EVERY FAILURE IS SWALLOWED, AND THAT IS THE DESIGN, NOT LAZINESS. The
 * storefront revalidates on its own clock as a floor, so a purge that never
 * lands means "stale for a few minutes" and never a broken admin. An admin who
 * successfully saved a product must not see an error because a cache somewhere
 * else did not clear — the write is already committed and there is nothing for
 * them to do about it. What they get instead is a log line (below).
 *
 * NOTHING HERE IS AWAITED ON THE REQUEST PATH. `background()` hands the work to
 * the platform and returns synchronously, so a slow or hanging storefront
 * cannot add a millisecond to a save.
 */

/**
 * The storefront's own validation, copied so a slug that cannot be accepted
 * never becomes a request.
 *
 * A slug that fails this is not dropped on the floor — `bodiesFor` falls back to
 * the bare `{}`, which still purges the lists. The one thing lost is the
 * product's own page, and that is the honest outcome: we have no name the
 * endpoint will take for it.
 */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

/**
 * Per attempt. Short on purpose: this runs after the response is out, and a
 * socket held open to a storefront that is not answering is a function the
 * platform is still billing for.
 */
const TIMEOUT_MS = 3_000;

/** The waits between attempts. */
const RETRY_DELAYS_MS = [250, 1_500, 5_000];

/** Writes this close together become one request. */
const COALESCE_MS = 25;

const WARM_TIMEOUT_MS = 10_000;
const WARM_LIMIT = 4;

/**
 * Above this many distinct slugs, one `{}` is sent instead of one request each.
 *
 * A write that touches more products than a person edits by hand is a batch, and
 * the storefront's own guidance for a batch is a single unscoped purge. Nothing
 * in this file's call sites passes more than two, so this is a backstop against
 * a future caller turning one save into a request storm — and it logs when it
 * fires rather than truncating quietly.
 */
const BATCH_THRESHOLD = 8;

// ------------------------------------------------------------------- logging

/**
 * ONE LINE PER SUCCESSFUL PURGE, AND IT IS NOT DEBUG NOISE.
 *
 * It is the only way to answer "did this actually run in production", which for
 * post-response work on Vercel is a real and expensive question — CLAUDE.md §2
 * is a list of times the answer was no and nothing said so. It reports `mode`
 * for exactly that reason: `waitUntil` means the platform was asked to keep the
 * instance alive, `floating` means nothing was and the purge is racing the
 * freeze.
 *
 * Affordable because these are explicit admin saves, not customer traffic —
 * tens of lines a day, not thousands. If the shop ever grows a write path at
 * customer volume, that path must not call this module (see the note on the
 * inventory route in `routes.ts`).
 */
function info(event: string, detail: Record<string, unknown>): void {
  console.info('[cache:admin]', JSON.stringify({ event, ...detail }));
}

function warn(event: string, detail: Record<string, unknown>): void {
  console.warn('[cache:admin]', JSON.stringify({ event, ...detail }));
}

// ------------------------------------------------------------------ endpoint

/**
 * The URL to purge against, or `null` when this process must not purge at all.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * A TEST PROCESS NEVER REACHES THE REAL STOREFRONT, AND THAT GUARD IS
 * LOAD-BEARING rather than tidiness. The endpoint defaults to a value held in
 * the repository rather than the environment, so there is no
 * unset-by-default state to protect anything: without this, `npm test` would
 * fire real POSTs at the live Worker. `server/nul-bytes.test.ts` alone walks
 * EVERY registered route, and `routes.test.ts`, `lifecycle.test.ts`,
 * `categories.test.ts` and `case-fold.test.ts` each drive catalogue writes —
 * so a full run would purge production's cache dozens of times, make the suite
 * depend on the network, and put an admin's laptop one `npm test` away from
 * re-rendering every catalogue page on the shop.
 *
 * `transport !== null` IS THE ESCAPE HATCH, and it is the honest one: a suite
 * that has installed a recorder is not talking to the storefront, so it is free
 * to run the whole path. That is how `revalidate.test.ts` and
 * `revalidate-routes.test.ts` exercise this file, and it is why they are the
 * only two suites in the repository that see a purge happen.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * EVERY OTHER PROCESS PURGES, INCLUDING `npm run dev:api`. Deliberate: local dev
 * can be pointed at the production database, and a save that really did change
 * what shoppers see should really clear the cache. Pointed at a local database
 * instead, the purge is one wasted re-render and nothing worse.
 */
function endpoint(): string | null {
  if (process.env.NODE_ENV === 'test' && transport === null) return null;
  return storefrontRevalidateUrl();
}

// ----------------------------------------------------------------- transport

type Transport = typeof fetch;

let transport: Transport | null = null;

/**
 * Test-only: record the requests instead of making them.
 *
 * A SEAM RATHER THAN A GLOBAL `fetch` PATCH, following
 * `PaystackConfig.fetchImpl` — the suite drives the real routes through the real
 * `createApp()` (see `server/test/http.ts`), so the thing under test has to be
 * reachable without replacing a global that every other suite in the same
 * process also sees.
 */
export function setRevalidateTransport(impl: Transport | null): void {
  transport = impl;
}

// ---------------------------------------------------------------- scheduling

/**
 * Tasks that have been started and have not settled.
 *
 * Exists for `settleRevalidations()`, which is what makes fire-and-forget
 * testable at all: without it a route test would assert on a request that has
 * not been made yet and pass for the wrong reason. It empties itself, so it is
 * not a leak in a long-lived process.
 */
const inFlight = new Set<Promise<void>>();

type WaitUntil = (promise: Promise<unknown>) => void;

type BackgroundMode = 'waitUntil' | 'floating';

const waitUntilStorage = new AsyncLocalStorage<WaitUntil>();

export function runWithWaitUntil<T>(waitUntil: WaitUntil, fn: () => T): T {
  return waitUntilStorage.run(waitUntil, fn);
}

function platformWaitUntil(): WaitUntil | null {
  const scoped = waitUntilStorage.getStore();
  if (typeof scoped === 'function') return scoped;
  const store = (globalThis as Record<symbol, unknown>)[
    Symbol.for('@vercel/request-context')
  ] as { get?: () => { waitUntil?: unknown } | undefined } | undefined;
  if (typeof store?.get !== 'function') return null;
  try {
    const waitUntil = store.get()?.waitUntil;
    return typeof waitUntil === 'function' ? (waitUntil as WaitUntil) : null;
  } catch {
    return null;
  }
}

/**
 * Start work and return immediately.
 *
 * `.catch(() => {})` BEFORE THE PROMISE IS STORED, so nothing this schedules can
 * ever surface as an unhandled rejection — which on Node is a process-level
 * event, i.e. a cache purge could take the function down. Every real failure has
 * already been logged inside `send()`; this is the backstop for a bug in it.
 */
function background(work: (mode: BackgroundMode) => Promise<void>): void {
  /*
   * READ SYNCHRONOUSLY, BEFORE ANY `await`. The hook lives in an AsyncLocalStorage
   * scope that belongs to the request; looking for it later — from inside the
   * task, or when the log line is written — finds nothing and would report
   * `floating` on a deployment where `waitUntil` is working perfectly well.
   */
  const hook = platformWaitUntil();
  let task: Promise<void>;
  try {
    task = work(hook ? 'waitUntil' : 'floating').catch(() => {});
  } catch {
    // A synchronous throw before the first await. Same treatment.
    return;
  }
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
  hook?.(task);
}

/**
 * Test-only: wait for every scheduled purge to settle.
 *
 * A LOOP, not one `Promise.all`: a task that resolves a slug from the database
 * before it posts adds nothing to the set until it gets there, so a single pass
 * can return while work it started is still pending.
 */
export async function settleRevalidations(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

// -------------------------------------------------------------------- bodies

function isPurgeableSlug(slug: string | null | undefined): slug is string {
  return typeof slug === 'string' && SLUG_PATTERN.test(slug);
}

/**
 * The request bodies for one write.
 *
 * ONE PER DISTINCT PURGEABLE SLUG, or a single `{}` when there is none — which
 * covers a product that has no slug yet (a draft nobody has titled), a category
 * rename that moved an unknown number of products, and a slug the endpoint would
 * refuse anyway. In every one of those the lists still changed, so the unscoped
 * purge is the right answer rather than no request at all.
 *
 * A SLUG CHANGE IS TWO SLUGS, old and new, because the old page is cached under
 * the old tag. No route in `routes.ts` can produce one today —
 * `saveProduct` assigns a slug once, when a product first gets a title, and
 * never rewrites a non-null one — so every call site passes a single slug. The
 * shape is a list anyway so that the day slug editing is added, the caller
 * passes `[before, after]` and this needs no change.
 */
interface PurgePayload {
  scope: RevalidateScope;
  slug: string | null;
  body: string;
}

function makePayload(scope: RevalidateScope, slug: string | null): PurgePayload {
  if (scope === 'catalog') {
    return { scope, slug, body: JSON.stringify(slug ? { slug } : {}) };
  }
  return { scope, slug, body: JSON.stringify(slug ? { scope, slug } : { scope }) };
}

function payloadsFor(
  scope: RevalidateScope,
  slugs: readonly (string | null | undefined)[],
): PurgePayload[] {
  if (scope === 'marketing' || scope === 'all') {
    return [makePayload(scope, null)];
  }
  const distinct = [...new Set(slugs.filter(isPurgeableSlug))];
  if (distinct.length === 0) return [makePayload(scope, null)];
  if (distinct.length > BATCH_THRESHOLD) {
    warn('purge_batch_collapsed', {
      scope,
      slugs: distinct.length,
      threshold: BATCH_THRESHOLD,
    });
    return [makePayload(scope, null)];
  }
  return distinct.map((slug) => makePayload(scope, slug));
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Attempt =
  | { ok: true; status: number; warm: unknown }
  | { ok: false; retryable: boolean; detail: Record<string, unknown> };

function requestHeaders(): Record<string, string> {
  const secret = process.env.REVALIDATE_SECRET?.trim();
  return secret
    ? { 'content-type': 'application/json', authorization: `Bearer ${secret}` }
    : { 'content-type': 'application/json' };
}

async function attempt(url: string, body: string): Promise<Attempt> {
  let res: Response;
  try {
    res = await (transport ?? fetch)(url, {
      method: 'POST',
      headers: requestHeaders(),
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : typeof err;
    return { ok: false, retryable: true, detail: { error: name } };
  }
  if (res.ok) {
    const answer = (await res.json().catch(() => null)) as { warm?: unknown } | null;
    return { ok: true, status: res.status, warm: answer?.warm };
  }
  return { ok: false, retryable: res.status >= 500, detail: { status: res.status } };
}

/** Loads the pages the purge emptied, so the next shopper finds them ready. */
async function warm(paths: unknown): Promise<void> {
  if (!Array.isArray(paths)) return;
  const origin = new URL(storefrontRevalidateUrl() ?? '').origin;
  const wanted = paths
    .filter((p): p is string => typeof p === 'string' && /^\/[a-z0-9/-]*$/.test(p) && !p.startsWith('//'))
    .slice(0, WARM_LIMIT);
  await Promise.all(
    wanted.map(async (path) => {
      try {
        const res = await (transport ?? fetch)(`${origin}${path}`, { signal: AbortSignal.timeout(WARM_TIMEOUT_MS) });
        await res.body?.cancel();
      } catch {
        /* the next visitor renders it instead */
      }
    }),
  );
}

/** One purge is sent the way it always was. Several travel together under `changes`. */
function bodyOf(payloads: readonly PurgePayload[]): string {
  if (payloads.length === 1) return payloads[0].body;
  return JSON.stringify({ changes: payloads.map(({ scope, slug }) => (slug ? { scope, slug } : { scope })) });
}

async function send(url: string, payloads: readonly PurgePayload[], mode: BackgroundMode): Promise<void> {
  const startedAt = Date.now();
  const base =
    payloads.length === 1
      ? { mode, target: url, scope: payloads[0].scope, slug: payloads[0].slug }
      : { mode, target: url, changes: payloads.map((p) => (p.slug ? `${p.scope}:${p.slug}` : p.scope)) };
  const body = bodyOf(payloads);
  for (let attempts = 1; ; attempts += 1) {
    const result = await attempt(url, body);
    const durationMs = Date.now() - startedAt;
    if (result.ok) {
      info('purge_ok', { ...base, status: result.status, attempts, durationMs });
      await warm(result.warm);
      return;
    }
    if (!result.retryable) {
      warn('purge_rejected', { ...base, ...result.detail, attempts, durationMs });
      return;
    }
    const wait = retryDelays[attempts - 1];
    if (wait === undefined) {
      warn('purge_failed', { ...base, ...result.detail, attempts, durationMs });
      return;
    }
    await delay(wait);
  }
}

let retryDelays: readonly number[] = RETRY_DELAYS_MS;

/** Test seam: the real waits add up to seconds. `null` puts them back. */
export function setRevalidateRetryDelays(delays: readonly number[] | null): void {
  retryDelays = delays ?? RETRY_DELAYS_MS;
}

/* Keyed by the request's own `waitUntil`, because workerd will not let one request
   wait on work another one started. */
const pending = new Map<WaitUntil | null, { payloads: Map<string, PurgePayload>; sent: Promise<void> }>();

/** A purge of a whole scope already covers every slug in it. */
function trimmed(payloads: Iterable<PurgePayload>): PurgePayload[] {
  const all = [...payloads];
  if (all.some((p) => p.scope === 'all')) return [makePayload('all', null)];
  const whole = new Set(all.filter((p) => p.slug === null).map((p) => p.scope));
  return all.filter((p) => p.slug === null || p.scope === 'catalog' || !whole.has(p.scope));
}

async function purge(
  scope: RevalidateScope,
  slugs: readonly (string | null | undefined)[],
  mode: BackgroundMode,
): Promise<void> {
  const url = endpoint();
  if (!url) return;
  const key = platformWaitUntil();
  let batch = pending.get(key);
  if (!batch) {
    const payloads = new Map<string, PurgePayload>();
    batch = {
      payloads,
      sent: delay(COALESCE_MS).then(() => {
        pending.delete(key);
        return send(url, trimmed(payloads.values()), mode);
      }),
    };
    pending.set(key, batch);
  }
  for (const payload of payloadsFor(scope, slugs)) batch.payloads.set(`${payload.scope}:${payload.slug ?? ''}`, payload);
  await batch.sent;
}

export function revalidateScope(
  scope: RevalidateScope,
  ...slugs: (string | null | undefined)[]
): void {
  background((mode) => purge(scope, slugs, mode));
}

export function revalidateProducts(...slugs: (string | null | undefined)[]): void {
  background((mode) => purge('catalog', slugs, mode));
}

export function revalidateCatalog(): void {
  background((mode) => purge('catalog', [], mode));
}

export function revalidateReviews(...slugs: (string | null | undefined)[]): void {
  background((mode) => purge('reviews', slugs, mode));
}

export function revalidateMarketing(): void {
  background((mode) => purge('marketing', [], mode));
}

export function revalidateAddOns(...slugs: (string | null | undefined)[]): void {
  background((mode) => purge('add-ons', slugs, mode));
}

export function revalidateBlog(...slugs: (string | null | undefined)[]): void {
  background((mode) => purge('blog', slugs, mode));
}

export function revalidateProductById(db: Db, productId: string): void {
  background(async (mode) => purge('catalog', [await slugOf(db, productId)], mode));
}

export function revalidateVariantProduct(db: Db, variantId: string): void {
  background(async (mode) => purge('catalog', [await slugOfVariantProduct(db, variantId)], mode));
}

// ------------------------------------------------------------------- lookups

async function slugOf(db: Db, productId: string): Promise<string | null> {
  try {
    const res = await db.execute(sql`SELECT slug FROM shop_products WHERE id = ${productId}`);
    const slug = res.rows[0]?.slug;
    return typeof slug === 'string' ? slug : null;
  } catch (err: unknown) {
    warn('could not read the slug to purge', {
      error: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

/**
 * `LEFT JOIN`-free and deliberately: a variant with no product is not a state
 * this schema permits, so an inner join that returns nothing means the variant
 * is gone — which is exactly what a hard delete leaves behind, and why
 * `DELETE /admin/variants/:id` passes the product id it already has instead of
 * calling this.
 */
async function slugOfVariantProduct(db: Db, variantId: string): Promise<string | null> {
  try {
    const res = await db.execute(sql`
      SELECT p.slug
        FROM shop_variants v
        JOIN shop_products p ON p.id = v.product_id
       WHERE v.id = ${variantId}`);
    const slug = res.rows[0]?.slug;
    return typeof slug === 'string' ? slug : null;
  } catch (err: unknown) {
    warn('could not read the slug to purge', {
      error: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

/** Products whose stock moved since `since`, for writes that never name a product. */
export function revalidateStockSince(db: Db, since: number): void {
  background(async (mode) => {
    const slugs = await slugsWithStockMoved(db, since);
    if (slugs.length > 0) await purge('catalog', slugs, mode);
  });
}

async function slugsWithStockMoved(db: Db, since: number): Promise<string[]> {
  try {
    const res = await db.execute(sql`
      SELECT DISTINCT p.slug
        FROM shop_inventory i
        JOIN shop_variants v ON v.id = i.variant_id
        JOIN shop_products p ON p.id = v.product_id
       WHERE i.updated_at >= ${since}`);
    return res.rows.map((r) => String(r.slug));
  } catch (err: unknown) {
    warn('could not read which stock moved', { error: err instanceof Error ? err.name : typeof err });
    return [];
  }
}

/**
 * The safety net, run by the five minute cron: purge whatever changed in the window,
 * including a banner whose start or end time passed with nobody pressing anything.
 */
export async function revalidateChangedSince(db: Db, since: number, now: number): Promise<void> {
  const res = await db.execute(sql`
    SELECT EXISTS (SELECT 1 FROM shop_products WHERE updated_at >= ${since})
        OR EXISTS (SELECT 1 FROM shop_variants WHERE updated_at >= ${since})
        OR EXISTS (SELECT 1 FROM shop_bulk_tiers WHERE updated_at >= ${since})
        OR EXISTS (SELECT 1 FROM shop_prices WHERE effective_from BETWEEN ${since} AND ${now}) AS catalog,
           EXISTS (SELECT 1 FROM shop_add_ons WHERE updated_at >= ${since}) AS add_ons,
           EXISTS (SELECT 1 FROM marketing_banners
                    WHERE updated_at >= ${since}
                       OR starts_at BETWEEN ${since} AND ${now}
                       OR ends_at BETWEEN ${since} AND ${now})
        OR EXISTS (SELECT 1 FROM shop_print_settings WHERE updated_at >= ${since}) AS marketing`);
  const row = res.rows[0] ?? {};
  revalidateStockSince(db, since);
  if (row.catalog) revalidateCatalog();
  if (row.add_ons) revalidateAddOns();
  if (row.marketing) revalidateMarketing();
}
