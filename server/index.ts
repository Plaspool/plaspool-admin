import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { getDb } from './db/client';
import type { Db } from './db/client';
import { toResponse } from './middleware/errors';
import { NotFoundError } from './repo/errors';
import { originGuard } from './middleware/origin';
import { sessionMiddleware } from './middleware/session';
import { rolePermissions } from './middleware/permissions';
import { createAuthRoutes } from './routes/auth';
import { createClerkRoutes } from './routes/clerk';
import { routes as users } from './routes/users';
import { routes as ownership } from './routes/ownership';
import { routes as posts } from './routes/posts';
import { routes as featured } from './routes/featured';
import { routes as revisions } from './routes/revisions';
import { routes as backup } from './routes/backup';
import { routes as categories } from './routes/categories';
import { routes as images } from './routes/images';
import { createEmailRoutes, createUnsubscribeRoutes } from './routes/email';
import { createPublicRoutes } from './routes/public';
import { createHealthRoutes } from './health/routes';
import type { HealthDeps } from './health/routes';
import {
  MARKETING_PREFIX,
  createMarketingPublicRoutes,
  marketingApp,
} from './marketing/app';
import { portMailer } from './shop/orders/mailer';
import { registerOrdersDefaults } from './shop/orders/ports';
import { resendMailer } from './mail/resend';
import { SHOP_PREFIX, shopApp } from './shop/app';
import { createReviewPublicRoutes } from './shop/reviews/public';
import { createDeliveryConfigRoutes } from './shop/settings/public';
import { createPaymentRoutes, createWebhookRoutes } from './shop/payments/routes';
import { createLogisticsWebhookRoutes } from './shop/logistics/webhooks';
import { runDispatch } from './shop/logistics/dispatch';
import { syncCourierStatuses } from './shop/logistics/sync';
import { refreshFeedRates } from './shop/currency/feed';
import { resolveLogisticsDeps } from './shop/logistics/deps';
import { checkoutPort } from './shop/cart/port';
import { drainCommerceEvents } from './shop/orders/repo/consumer';
import { resolveShopCustomer } from './shop/cart/identity/customers';
import { shopCors } from './shop/cart/cors';
import { assertCronRequest } from './shop/cart/cron-auth';
import { paymentPort } from './shop/payments/port';
import { drainPaymentEvents } from './shop/payments/webhook';
import { syncPaymentIntents } from './shop/payments/sync';
import { createRefund } from './shop/payments/refunds';
import { getIntent } from './shop/payments/intents';
import { providerFor } from './shop/payments/routing';
import {
  flutterwaveProvider,
  paystackProvider,
  providerKeyPresence,
} from './shop/payments/config';
import { redemptionPort } from './marketing/redemption/port';
import { creditSale } from './marketing/affiliates/repo';
import { discountPort } from './marketing/discounts/port';
import { promotionPort } from './marketing/promotions/port';
import type { Mailer } from './mail/port';
import type { PaymentProvider } from './shop/payments/provider/types';
import type { ProviderFactories } from './shop/payments/routing';
import { createConsentRoutes, createOAuthRoutes } from './mcp/oauth';
import { createGuideRoutes } from './mcp/guides';
import { createMcpRoutes } from './mcp/server';
import { createAssistantRoutes } from './shop/admin/assistant/routes';
import { internalIdentity } from './mcp/identity';
import { createSurveyRoutes } from './shop/survey/routes';
import { createPrintAdminRoutes, createPrintCustomerRoutes, createPrintLinkRoutes } from './shop/prints/routes';
import type { AppEnv } from './app-env';

export type { AppEnv } from './app-env';

/**
 * The app (spec §2).
 *
 * A FACTORY, NOT A MODULE-SCOPE SINGLETON WITH BAKED-IN DEPENDENCIES. Two
 * things force it, and both are properties the plan asks to be proved:
 *
 * - the rate limiter must bound the DEPLOYMENT, not one instance, and the only
 *   honest way to test that is to build two apps over one database and watch
 *   the count carry across them. A singleton holding a module-level handle
 *   cannot express the question.
 * - every suite in this repository runs against its own PGlite. A `getDb()`
 *   baked in at import time would dial Neon, or would need an environment
 *   variable per test file.
 *
 * `export const app` still exists below for the two callers that want the real
 * thing — the Vercel entrypoint and the dev server.
 */

export interface AppDeps {
  /**
   * The handle, or a function returning it. Defaulted to `getDb`.
   *
   * NEVER CALLED AT CONSTRUCTION, and never eagerly per request either: it is
   * invoked by the first `currentDb(c)` of a request and memoised for the rest
   * of it. So importing this module does not demand `DATABASE_URL`, and neither
   * does a request that has no reason to touch the database — see the note on
   * `dbFactory` in `server/app-env.ts` for what that was measured to fix.
   */
  db?: Db | (() => Db);
  /**
   * A factory that sees the request context, preferred over `db` when given.
   * The Cloudflare Worker reaches its Hyperdrive binding through here, so the
   * binding stays in the entrypoint and out of every route.
   */
  dbFor?: (c: Context<AppEnv>) => Db;
  /** Exact-match allow-list. Defaults to `APP_ORIGINS` (spec §6). */
  origins?: readonly string[];

  /**
   * Seams for `GET /api/health/services` — the courier adapters and the bucket
   * HEAD, which are the only two probes that could otherwise dial a real third
   * party from a test run. See `HealthDeps`.
   */
  health?: HealthDeps;

  /**
   * Outbound mail, for the password-reset flow. Defaults to `resendMailer()`.
   *
   * INJECTED FOR THE SAME REASON `checkoutPort` IS. A route that mails a
   * credential cannot be tested by having it return the credential — that shape
   * is an unauthenticated account-takeover primitive and it passes every test
   * written against it (`server/shop/cart/routes/customer.ts` has the long
   * version). So the transport is a seam in the type, and the suite supplies a
   * recorder.
   *
   * The default builds nothing and reads nothing at construction, so importing
   * this module still demands no mail configuration — see `server/mail/resend.ts`.
   */
  mailer?: Mailer;

  /**
   * The payment provider. Defaults to the real, scrubbed Paystack adapter —
   * exactly what `resolveProvider` in `server/shop/payments/routes.ts` already
   * falls back to per request, and NEVER CALLED HERE AT CONSTRUCTION for the
   * same reason `paymentsEnv()` reads its environment lazily (`config.ts`'s own
   * header): a deployment that has not set up payments must still serve the
   * blog, and `createApp()` runs for every suite in this repository, not only
   * the ones that touch money.
   *
   * INJECTED FOR THE SAME REASON `mailer` IS. `server/shop/composition.test.ts`
   * drives money-adjacent routes through the real `createApp()` rather than a
   * hand-built router (CLAUDE.md §2 — a test app that registers its own
   * dependencies hides a missing composition-root registration), and a real
   * `PaystackProvider` dials a network `PAYSTACK_SECRET_KEY` no suite can
   * supply. `FakeProvider` swaps out the network boundary; nothing about the
   * WIRING under test is faked.
   */
  provider?: PaymentProvider | (() => PaymentProvider);

  /**
   * BOTH GATEWAYS, threaded through exactly the way `provider` above is —
   * defaulted lazily, never called at construction, and passed to the two
   * mounts below that need to choose or fix a gateway by name
   * (`chooseProvider`/`providerFor`, `routing.ts`).
   *
   * NEVER CONSTRUCTED HERE, for the identical reason `provider` never is: a
   * deployment with no Flutterwave configured must still boot and must still
   * take Paystack payments. `resolveAppFactories` below builds the default —
   * `{ paystack: () => resolveAppProvider(deps), flutterwave: flutterwaveProvider }`
   * — as two REFERENCES, and `flutterwaveProvider` (`config.ts`) only throws
   * once something actually calls it, i.e. once a Flutterwave charge or
   * webhook is actually attempted.
   *
   * Absent, a suite that injects only `provider` (every test file that
   * predates this task) keeps reaching that SAME handle through the
   * routing-aware paths, because the default's `paystack` factory is
   * `resolveAppProvider(deps)`, not a fresh `paystackProvider()`.
   */
  factories?: ProviderFactories;
}

/**
 * The prefix, in one constant.
 *
 * Every route in this app is registered under `/api` — the Vercel catch-all
 * passes the path through unmodified and the Vite dev proxy forwards `/api` to
 * port 8787, so a route mounted at `/posts` would be reachable in neither.
 */
export const API_PREFIX = '/api';

/**
 * `deps.provider ?? paystackProvider()`, called FRESH per use rather than
 * memoised on `deps` — the identical shape `resolveProvider` in
 * `server/shop/payments/routes.ts` already uses per request, so the two
 * callers this file now has (`createPaymentRoutes` below, and the `refund`
 * seam) resolve a provider the same way Payments' own routes do. Cheap:
 * `paystackProvider()` only re-wraps a stateless adapter; `paymentsEnv()`
 * underneath it memoises the parsed environment on its own.
 */
function resolveAppProvider(deps: AppDeps): PaymentProvider {
  const p = deps.provider;
  return typeof p === 'function' ? p() : (p ?? paystackProvider());
}

/**
 * `deps.factories`, or the real default — the identical shape
 * `server/shop/payments/routes.ts`'s own `resolveFactories` uses, kept as a
 * SEPARATE function here rather than imported, because `AppDeps` and
 * `PaymentDeps` are different types with different defaults for `paystack`
 * (`resolveAppProvider` here, `resolveProvider` there) even though both
 * bottom out at the same real adapters.
 *
 * `paystack` GOES THROUGH `resolveAppProvider(deps)`, NOT `paystackProvider()`
 * DIRECTLY, so a caller supplying only `deps.provider` — every composition
 * test written before this task — keeps reaching that exact handle once a
 * route switches from `resolveAppProvider(deps)` to `providerFor('paystack',
 * factories)` for the same intent.
 */
function resolveAppFactories(deps: AppDeps): ProviderFactories {
  return (
    deps.factories ?? {
      paystack: () => resolveAppProvider(deps),
      flutterwave: flutterwaveProvider,
    }
  );
}

export function createApp(deps: AppDeps = {}): Hono<AppEnv> {
  const { db, dbFor } = deps;
  const resolveDb: () => Db =
    typeof db === 'function' ? (db as () => Db) : db ? () => db : getDb;

  const app = new Hono<AppEnv>();

  /*
   * ORDER EMAIL, WIRED TO A REAL TRANSPORT — the single line HANDOFF §1.11 calls
   * the biggest gap in this repository.
   *
   * `server/shop/orders/*` has a complete transactional outbox: four message kinds,
   * dedupe keys, intents INSERTed in the same statement as the state change, an
   * eight-attempt retry and a CAS claim. It delivered NOTHING, because its default
   * `Mailer` is `LoggingMailer` and nobody had ever called `registerOrdersDeps`.
   * `portMailer` adapts that subsystem's `{ to, subject, body }` to the
   * `{ to, subject, text, html }` shape `server/mail/port.ts` defines, so the
   * transport the password-reset flow already uses now carries order mail too.
   *
   * `registerOrdersDefaults` AND NOT `registerOrdersDeps`, because this line runs
   * inside every server suite: `server/test/http.ts` builds the real `createApp()`,
   * so a last-write-wins registration here would replace a fake a suite had already
   * registered and the suite would go on passing against a recorder nothing called.
   *
   * `deps.mailer ?? resendMailer()` — one transport for the whole deployment, so a
   * suite injecting a recorder for the auth routes gets order mail through the same
   * recorder rather than through a second, invisible one. Neither call reads the
   * environment: `resendMailer()` is lazy by construction (see its header), so this
   * still boots on a deployment with no mail configured.
   */
  /*
   * THE OTHER TWO THIRDS OF THE SAME GAP, wired in the same call.
   *
   * `OrdersDeps` has three seams and this line used to fill one. The other two
   * defaulted to absent, and "absent" is not inert:
   *
   * - `customer` fell back to `NO_CUSTOMER`, so `GET /api/shop/orders` threw
   *   `UnauthenticatedError` for EVERY caller — including one holding a valid
   *   `__Host-shop_session`. A customer could place an order and then never see
   *   it. `resolveShopCustomer` is Cart's, reading the same cookie through the
   *   same `resolveCustomerSession` as `shopSessionMiddleware`, so a session
   *   slides its expiry identically on both paths.
   * - `payments` fell back to `null`, so `orderDetail` short-circuited before it
   *   read `paymentIntentId` and the admin payment panel was null on every order
   *   ever placed. That one is worse than a missing feature: an operator reads a
   *   null panel as "never paid" rather than as "never wired".
   *
   * THIS FILE IS ALLOWED TO KNOW ALL THREE and nothing else is. Contract §2 R3
   * forbids Orders importing Cart or Payments directly, which is exactly why the
   * three arrive as ports; the composition root is where the halves are joined,
   * as the `createPaymentRoutes({ checkout: checkoutPort() })` line below already
   * does for Cart and Payments.
   *
   * `registerOrdersDefaults` AND NOT `registerOrdersDeps`, because this line runs
   * inside every server suite: `server/test/http.ts` builds the real `createApp()`,
   * so a last-write-wins registration here would replace a fake a suite had already
   * registered and the suite would go on passing against a recorder nothing called.
   * Fill-only-absent keeps `server/shop/orders/test/app.ts`'s own resolver winning.
   *
   * `deps.mailer ?? resendMailer()` — one transport for the whole deployment, so a
   * suite injecting a recorder for the auth routes gets order mail through the same
   * recorder rather than through a second, invisible one. Neither call reads the
   * environment: `resendMailer()` is lazy by construction (see its header), so this
   * still boots on a deployment with no mail configured, and `paymentPort` is a
   * plain object that dials nothing until `status()` is called.
   */
  /*
   * THE FOURTH SEAM ON `OrdersDeps`, WIRED IN THE SAME CALL AND FOR THE SAME
   * REASON: `GET /admin/sweep` and `POST /admin/sweep` (Orders' routes) must be
   * able to drain Payments' stored-but-unprocessed webhook events before they
   * sweep `commerce_events`, and contract §2 R3 forbids Orders importing
   * Payments directly to do it. `drainPaymentEvents` is the exact function
   * `POST /shop/admin/payments/events/drain` already calls by hand; `checkout:
   * checkoutPort()` is the same Cart port `createPaymentRoutes` below is handed,
   * so a completed checkout drained on the schedule sees the same Cart state a
   * manual drain would.
   */
  registerOrdersDefaults({
    mailer: portMailer(deps.mailer ?? resendMailer()),
    customer: resolveShopCustomer,
    payments: paymentPort,
    drainPayments: async (db, now) => ({
      count: (await drainPaymentEvents(db, 50, now, { checkout: checkoutPort() })).length,
    }),
    /* SpoolPoints. Orders spends them at the capture and gives them back on a
     * cancellation or a refund; see the seam comment below. */
    redemption: (db) => redemptionPort(db),
    /* Discount codes. Orders only COUNTS a use, at the capture — it never
       decides whether a code applies; the freeze settled that (admin#100). */
    discounts: (db) => discountPort(db),
    creditSale,
    /*
     * THE FIFTH SEAM (task-d3): ISSUE A REFUND. `POST /admin/orders/:id/cancel`
     * calls this, through `RefundIssuer` (`shop/orders/ports.ts`), to refund a
     * paid order BEFORE it cancels it — contract §2 R3 forbids Orders importing
     * Payments directly, so this closure is the only place that does, exactly
     * as `drainPayments` above already is for the same reason.
     *
     * `createRefund` IS THE SAME FUNCTION `POST /shop/admin/payments/intents/
     * :id/refunds` calls (`payments/routes.ts`) — not a second implementation
     * of the sum-check or the provider-call ordering, both of which stay
     * exactly where `refunds.ts`'s header says they must.
     *
     * RESOLVES THE GATEWAY PER INTENT, EXACTLY AS THAT ROUTE ALREADY DOES —
     * `resolveAppProvider(deps)` alone (the previous shape here) is the single
     * globally-configured handle (`deps.provider ?? paystackProvider()`) with
     * no reference to which intent is being refunded. `shop_payment_settings.
     * active_provider` is an admin-editable switch and can disagree with
     * `shop_payment_intents.provider` — fixed forever at creation — the instant
     * an owner flips it after a payment already went through the OTHER
     * gateway; passing the switch's handle here would refund a Flutterwave
     * charge through Paystack's API with a Flutterwave reference. `getIntent`
     * is read FIRST, purely to learn `intent.provider` — the row's own
     * recorded gateway — before `createRefund` is ever called, then
     * `providerFor(intent.provider, factories)` (`routing.ts`) resolves the
     * FIXED handle for that gateway and never re-routes on today's switch
     * (`providerFor` takes no `db`, reads no settings row, by design). If the
     * intent cannot be found, this throws NAMED (`NotFoundError`) rather than
     * silently falling back to a default gateway — a wrong-gateway refund is
     * the bug being fixed, so a fallback here would only reintroduce it under
     * a different name.
     */
    refund: async (db, args) => {
      const intent = await getIntent(db, args.intentId);
      if (!intent) throw new NotFoundError(args.intentId);
      const result = await createRefund(
        db,
        providerFor(intent.provider, resolveAppFactories(deps)),
        args,
      );
      return { refundId: result.refund.id, status: result.refund.status };
    },
    /*
     * THE SIXTH SEAM: ASK THE COURIERS WHERE THE PARCELS ARE.
     *
     * The BACKSTOP behind the two webhook routes mounted below, not the
     * mechanism — a callback can be lost to a deploy, a cold start or a URL
     * nobody registered, and without this a parcel delivered on Tuesday still
     * reads "Pending Pick-Up" on Friday and its customer never got a shipment
     * email. Bounded to one page of parcels per run, sharing `runSweep`'s
     * `maxDuration: 30` with the payment drain and the commerce sweep.
     *
     * INJECTED RATHER THAN IMPORTED, exactly as `drainPayments` above is and for
     * the same rule: `GET /admin/sweep` is Orders' route, and Orders does not
     * import Logistics. This closure is the only place that knows both halves.
     *
     * `resolveLogisticsDeps()` IS CALLED PER SWEEP, not once here — a courier's
     * credentials can change under a running process (`resetLogisticsEnv`), and
     * a resolution captured at boot would keep answering with the adapters that
     * existed then.
     */
    syncCouriers: (db, now) => syncCourierStatuses(db, resolveLogisticsDeps(), now),
    /*
     * THE SEVENTH SEAM: ASK THE GATEWAYS WHETHER THESE PAYMENTS WENT THROUGH.
     *
     * The backstop behind the payment webhook, and NOT the same thing as
     * `drainPayments` above — that one finishes events we already stored, and a
     * delivery that never arrived leaves nothing to finish. Without this, a
     * capture whose webhook was lost is invisible on this side and settled on
     * the gateway's: no order, no email, nothing stuck anywhere to notice.
     *
     * `providerFor(name, resolveAppFactories(deps))` PER INTENT, never
     * `resolveAppProvider(deps)` — the same rule the refund seam above spells
     * out at length. The gateway that took a payment is fixed on its row, and
     * an owner who flips the active-gateway switch must not cause us to ask
     * Paystack about a Flutterwave reference. `providerKeyPresence` is what
     * makes "not set up here" a recorded per-intent failure rather than a throw
     * that would take the whole sweep down with it.
     *
     * `resolveAppFactories(deps)` IS CALLED PER SWEEP for `syncCouriers`'s
     * reason: keys can change under a running process, and a resolution captured
     * at boot would keep answering with the adapters that existed then.
     */
    syncIntents: (db, now) =>
      syncPaymentIntents(
        db,
        {
          providerFor: (name) => {
            const factories = resolveAppFactories(deps);
            return providerKeyPresence()[name] ? providerFor(name, factories) : null;
          },
          checkout: checkoutPort(),
        },
        now,
      ),
    /*
     * THE DAILY EXCHANGE RATES, refreshed by the same sweep (1160) — the
     * external ten-minute cron is the schedule, so no third Vercel cron is
     * needed (Hobby allows two, both taken). Due-gated inside: a feed is asked
     * only when a switched-on currency's daily rate is twelve hours old.
     */
    refreshRates: (db, now) => refreshFeedRates(db, { now }),
    dispatchParcels: (db, now) => runDispatch(db, resolveLogisticsDeps(), now),
  });

  /*
   * FIRST, SO EVERYTHING AFTER IT HAS ONE. Spec §8: every response carries a
   * `requestId`, logged alongside the stack, and a 500 never leaks the stack
   * itself — the id is the only thread between what the caller saw and what the
   * log holds.
   *
   * Minted here and never read from the request. Echoing a caller-supplied
   * `X-Request-Id` would let anyone write arbitrary ids into the log and
   * collide them with somebody else's incident.
   */
  app.use('*', async (c, next) => {
    const requestId = randomUUID();
    c.set('requestId', requestId);
    await next();
    c.res.headers.set('x-request-id', requestId);
  });

  app.onError((err, c) => toResponse(err, c.get('requestId') ?? ''));

  /*
   * An unrouted path answers with the same shape as everything else. `gone` is
   * spec §8's only 404 and the client's retry policy stops on 404 either way,
   * so a typo'd URL fails immediately instead of being retried five times as a
   * transient error.
   */
  // `NotFoundError` carries an id only for its message, which is never sent —
  // spec §8's 404 body is `{ error: 'gone' }` and nothing else.
  app.notFound((c) =>
    toResponse(new NotFoundError(c.req.path), c.get('requestId') ?? ''),
  );

  /*
   * BEFORE the database middleware, deliberately. A liveness probe that cannot
   * answer without `DATABASE_URL` reports the environment, not the process, and
   * `server/dev.ts` is expected to serve it with no environment at all.
   */
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true }));

  /*
   * LAZY, AND MEMOISED PER REQUEST. `resolveDb` is not called here; the closure
   * is published and `currentDb(c)` calls it on first use. A request that never
   * touches the database — an unrouted path, an anonymous 401, the 403 below —
   * never builds a client, so its answer cannot be turned into a 500 by an
   * environment it did not need.
   *
   * IT SITS ABOVE `originGuard` ONLY BECAUSE THE WEBHOOK BELOW DOES. The
   * ordering note this comment used to carry — "origin first, then the
   * database", measured on a booted dev server where a database-first middleware
   * turned a forged-origin 403 into a 500 — is about RESOLVING a handle, and
   * nothing here resolves one. Publishing a closure cannot fail, so the 403 is
   * still the cheapest possible refusal and still does not depend on
   * `DATABASE_URL` being usable.
   */
  app.use('*', async (c, next) => {
    let handle: Db | null = internalIdentity(c.req.raw)?.db ?? null;
    c.set('dbFactory', () => (handle ??= dbFor ? dbFor(c) : resolveDb()));
    await next();
  });

  /*
   * THE PAYMENTS WEBHOOK, AND IT IS ABOVE `originGuard` DELIBERATELY.
   *
   * A provider webhook is a server-to-server POST with no `Origin` header, and
   * the guard below refuses exactly that on an unsafe method. Mounted after it,
   * this route is a 403 with zero rows in `shop_payment_events` — measured, and
   * written up as AMENDMENTS A-PAY-001.
   *
   * The exemption costs nothing an attacker can use. CSRF borrows a victim's
   * AMBIENT authority — their cookie — and this route reads no cookie, resolves
   * no session and trusts nothing about the caller: its entire authority is an
   * HMAC-SHA512 over the raw body, which a cross-origin form post cannot
   * produce. It is also one route wide. Its twin on the storefront,
   * `POST /api/shop/payments/intents`, is mounted with everything else below and
   * is still a 403 without an `Origin`.
   *
   * BELOW THE DATABASE FACTORY, because it needs one: `storeEvent` commits the
   * event before the response is acknowledged. It is deliberately ABOVE the
   * session middleware — this route resolves no session and must not, since
   * reading a cookie is the one thing that would make the origin exemption
   * unsafe.
   */
  /*
   * `createWebhookRoutes({ … })` AND NOT THE PRE-BUILT `webhookRoutes` EXPORT.
   *
   * THIS LINE WAS THE PRODUCTION BUG (admin#27). The pre-built export is
   * `createWebhookRoutes()` with no dependencies, so the highest-severity route
   * in the system ran with an unwired `CheckoutPort` — and once capture learned
   * to complete a checkout, mounting the dependency-free export would have meant
   * the fix worked in every test and did nothing at all in production. That is
   * the exact shape of the two bugs this codebase has now shipped twice: a test
   * app registering what the composition root did not.
   *
   * The same reasoning `createPaymentRoutes({ checkout: checkoutPort() })` below
   * carries: THIS FILE is the only place allowed to know both halves of the
   * seam, and it hands Cart's real port to Payments rather than letting Payments
   * import Cart.
   */
  app.route(
    API_PREFIX,
    createWebhookRoutes({
      checkout: checkoutPort(),
      /*
       * THE FLUTTERWAVE WEBHOOK RIDES THE SAME MOUNT (Task 10). One call to
       * `createWebhookRoutes` now registers BOTH `POST /shop/payments/webhook`
       * (Paystack, unchanged) and `POST /shop/payments/webhook/flutterwave` —
       * see the long note on that function for why the split into two
       * differently-named URLs, each statically bound to its own gateway, is
       * what keeps a forged or misrouted delivery from ever being verified
       * against the wrong key.
       */
      factories: resolveAppFactories(deps),
      /*
       * THE INLINE OUTBOX DRAIN (admin#29). Bounded to a handful of rows —
       * enough for the two events one checkout produces, not a backlog — and its
       * failure is swallowed inside the route. A Hobby cron runs DAILY with up
       * to an hour of jitter, so without this a paying customer would wait until
       * tomorrow to see an order; with it the cron is the backstop for parked
       * and failed events, which is what a backstop should be.
       */
      sweepEvents: (db, origin) =>
        drainCommerceEvents(
          db,
          /* The inline drain applies `payment.captured` too, so it must be able to
           * spend points — otherwise whether a debit happens would depend on
           * which drain got there first. */
          {
            origin,
            redemption: (handle) => redemptionPort(handle),
            /* And the discount code's use, counted on the same event — so
               whether a campaign's tally moves does not depend on which drain
               reached the capture first. */
            discounts: (handle) => discountPort(handle),
            creditSale,
          },
          { limit: 10, passes: 2, budgetMs: 5_000 },
        ),
    }),
  );

  /*
   * THE COURIERS' WEBHOOKS, DIRECTLY AFTER THE PAYMENTS ONE AND FOR THE
   * IDENTICAL REASON.
   *
   * Fez and Terminal call us server-to-server with no `Origin` and no cookie,
   * so mounted below `originGuard` both endpoints would be a 403 on every
   * genuine event and each courier would retry it for days — the exact shape of
   * AMENDMENTS A-PAY-001, one subsystem later. The exemption is safe here for
   * the same reason it is safe above: neither route reads a cookie, resolves a
   * session or trusts anything about the caller, and their whole authority is a
   * signature over the raw body that a cross-origin form post cannot produce.
   *
   * NO DEPENDENCIES ARE PASSED, and that is not the trap `createWebhookRoutes`
   * above documents. Logistics resolves its couriers and its clock through
   * `resolveLogisticsDeps()` PER REQUEST (`shop/logistics/deps.ts`), so there is
   * no seam here that a mount could leave unwired — the catalog port is
   * registered by `shopApp()` and the adapters are built from the environment.
   *
   * BELOW THE DATABASE FACTORY, because a delivery writes a parcel and a log
   * row; ABOVE `sessionMiddleware`, which is a property rather than an
   * accident — reading a cookie is the one thing that would make the origin
   * exemption unsafe.
   */
  app.route(API_PREFIX, createLogisticsWebhookRoutes());

  /*
   * UNSUBSCRIBE, AND IT IS ABOVE `originGuard` FOR THE SAME REASON THE WEBHOOK IS.
   *
   * `POST /api/public/unsubscribe?token=` is a mutation with no `Origin` header to
   * offer. RFC 8058 one-click unsubscribe is a server-to-server POST issued by the
   * recipient's mail PROVIDER, and the guard below refuses exactly that on an
   * unsafe method — mounted underneath it, the button in every message we send
   * would be a 403.
   *
   * The exemption costs nothing an attacker can use, and it is the same argument
   * the webhook above sets out. CSRF borrows a victim's AMBIENT authority — their
   * cookie — and this route reads no cookie, resolves no session and trusts nothing
   * about the caller: its entire authority is a 256-bit HMAC in the query string,
   * which a cross-origin form post cannot produce, and anyone who already has the
   * token can call the endpoint directly rather than through a victim's browser.
   *
   * IT IS DELIBERATELY NOT PART OF `createPublicRoutes` BELOW, despite sharing the
   * `/api/public/` prefix. That router exists to be CACHEABLE — every response
   * carries `Cache-Control: public`, which is only safe because the router is
   * mounted above the session middleware and is therefore structurally incapable of
   * varying by cookie (threat T6). A mutation inside it would put "may be stored by
   * a shared cache" and "flips a column" in one file, which is the confusion that
   * router was separated out to prevent. `server/routes/email.ts` carries the long
   * version of this decision.
   *
   * BELOW THE DATABASE FACTORY, because it resolves a subscriber and writes one
   * column. ABOVE `sessionMiddleware`, which is a property rather than an accident:
   * `c.get('user')` is undefined here, so this route cannot come to depend on who is
   * signed in — and the person clicking is, almost by definition, signed in to
   * nothing.
   */
  app.route(API_PREFIX, createUnsubscribeRoutes());

  /*
   * THE PUBLIC READING API, AND IT IS ABOVE `sessionMiddleware` DELIBERATELY.
   *
   * Every response under `/api/public/*` carries `Cache-Control: public`, so it
   * may be stored by a shared cache and handed to a different reader. A public
   * cached response that is ABLE to vary by cookie is therefore one bug away
   * from serving reader A's view to reader B (plan threat T6) — and "we
   * remembered not to read the session" is a convention, not a guarantee.
   *
   * Mounted here, `c.get('user')` is `undefined` on every request that reaches
   * the router: the middleware that would resolve a session has not run and
   * cannot be reached from inside it. The route is STRUCTURALLY incapable of
   * personalising, so the caching is safe by construction rather than by
   * review.
   *
   * ALSO ABOVE `originGuard`, which is irrelevant to it either way: every public
   * route is a GET and the guard returns `next()` for safe methods before it
   * looks at anything. The one cost is that `c.set('origins', …)` never runs for
   * these requests — so `deps.origins` is handed to the router HERE instead.
   * Reading `configuredOrigins()` from inside a handler ignored this app's own
   * allow-list, which made the feed advertise a different host than the one the
   * app was built for.
   *
   * BELOW THE DATABASE FACTORY, because every route here queries.
   */
  app.route(API_PREFIX, createPublicRoutes({ origins: deps.origins }));

  /*
   * THE PUBLIC MARKETING READS — the live banners a page asks for by placement,
   * and the rewards copy the storefront renders its own "send your empties back"
   * page from entirely out of config (marketing spec D8).
   *
   * BESIDE `createPublicRoutes` AND ABOVE `sessionMiddleware`, FOR THAT
   * ROUTER'S OWN REASON. Both of these responses carry `Cache-Control: public`,
   * so a shared cache may store one and hand it to a different reader — and a
   * cacheable response that is ABLE to vary by cookie is one bug away from
   * serving one reader's view to another (threat T6). Mounted here,
   * `c.get('user')` is `undefined` on every request that reaches the router,
   * because the middleware that would resolve a session has not run and cannot
   * be reached from inside it. Cookieless by CONSTRUCTION, not by review.
   *
   * A SECOND ROUTER RATHER THAN TWO MORE ROUTES IN `createPublicRoutes`, because
   * that file belongs to the blog's reading API and this one is versioned,
   * cached and evolved with the marketing contract. Same mount, same guarantee,
   * separate ownership.
   *
   * THERE IS NO PUBLIC MUTATION IN IT. A customer asking for a pickup posts to
   * `POST /api/marketing/me/returns`, under their own shop session, in the
   * marketing app below — not a cookieless route, so never a candidate for
   * this router. A mutation inside a cacheable router puts "may be stored by a
   * shared cache" and "writes a row" in one file, which is the confusion this
   * split exists to prevent (see `createUnsubscribeRoutes` above, which makes
   * the same argument from the other direction).
   */
  app.route(API_PREFIX, createMarketingPublicRoutes());

  /*
   * THE PUBLIC REVIEW READS — the approved reviews and the rating aggregate a
   * product page renders. Beside the two public routers above and ABOVE
   * `sessionMiddleware` for their shared reason: every response here carries
   * `Cache-Control: public`, and mounted here it is cookieless by
   * construction, not by review. The one review mutation — the customer
   * submission — is NOT in it; that lives in the shop app below, under
   * `originGuard` and two rate budgets. See `server/shop/reviews/public.ts`.
   */
  app.route(API_PREFIX, createReviewPublicRoutes());

  /*
   * THE PUBLIC DELIVERY CONFIG — the address form as data (migration 0760),
   * which the storefront renders its checkout address step from.
   *
   * Beside the three public routers above and ABOVE `sessionMiddleware` for
   * their shared reason: the response carries `Cache-Control: public`, and
   * mounted here `c.get('user')` is structurally `undefined`, so cookieless by
   * construction rather than by review. Every field in it is a property of the
   * SHOP — which questions the form asks, what the limits are, where the
   * district list lives — and nothing per-viewer may be added to it.
   *
   * THE WRITE IS NOT IN IT. `PATCH /api/shop/admin/delivery-settings` lives in
   * the shop app below, behind a session and the `settings` domain. A mutation
   * inside a cacheable router puts "may be stored by a shared cache" and
   * "writes a row" in one file, which is the confusion this split prevents.
   */
  app.route(API_PREFIX, createDeliveryConfigRoutes());

  /*
   * THE SERVICE HEALTH READ — every connected third party, and separately whether its
   * secrets are SET and whether it answers as HEALTHY. `server/health/routes.ts`
   * carries the argument for each probe; the mount is the part this file owns.
   *
   * ABOVE `originGuard` AND `sessionMiddleware`, WHICH IS WHAT MAKES IT PUBLIC.
   * `GET /api/health` above is the liveness probe and answers `{ ok: true }` before
   * anything is read at all; this is the readiness probe, and a deployment whose
   * `SESSION_SECRET` is missing or too short cannot mint a session, so a route that
   * required one could not report the failure it exists to find. Mounted under the
   * session middleware instead, it would answer 401 for the exact broken
   * configurations it is supposed to name. It is a GET, so the origin guard would have
   * let it through anyway — being above it only also skips `getEnv()` on the guard's
   * path, which is the difference between "the environment is invalid, and here is
   * which service that breaks" and a 500 that says nothing.
   *
   * NOT CACHEABLE, THOUGH IT SITS BESIDE THREE ROUTERS THAT ARE. Those carry
   * `Cache-Control: public` because they are cookieless by construction; this one
   * deliberately answers identically to everyone, which is a different reason not to
   * cache it — a shared cache holding a green verdict for sixty seconds after a key
   * was rotated is a monitor trained to lie. `no-store` is set on the response.
   *
   * BELOW THE DATABASE FACTORY, because the first service it asks is the database.
   * `dbFactory` is lazy, so nothing is dialled unless the probe runs.
   */
  app.route(API_PREFIX, createHealthRoutes(deps.health ?? {}));

  /* MCP: OAuth, the two servers and print links are bearer-authenticated, so they sit above the origin guard. */
  app.route('/', createOAuthRoutes());
  app.route('/', createMcpRoutes(() => app));
  app.route(API_PREFIX, createPrintLinkRoutes(() => app, deps.mailer ?? resendMailer()));

  app.use(`${API_PREFIX}/*`, originGuard(deps.origins));

  app.use(`${API_PREFIX}/*`, sessionMiddleware());

  /*
   * THE DOMAIN GATE (migration 0680), DIRECTLY UNDER THE SESSION RESOLVE. It
   * acts only when an ADMIN session resolved and only tightens — a customer or
   * anonymous request matches no admin user and falls through to each route's
   * own guards unchanged. One table over mounted paths instead of six roles'
   * worth of per-route edits; `server/middleware/permissions.ts` carries the
   * argument, including why the admin catch-all is owner/developer-only.
   */
  app.use(`${API_PREFIX}/*`, rolePermissions());

  app.route(API_PREFIX, createAuthRoutes({ mailer: deps.mailer }));
  /*
   * THE CLERK BRIDGE (2026-08-31): Google sign-in traded for the ordinary
   * session cookie, invite-only preserved. Entirely inert until
   * CLERK_SECRET_KEY is set — status answers false, exchange answers 501 —
   * so a deployment without Clerk changes nothing. `server/routes/clerk.ts`
   * carries the design.
   */
  app.route(API_PREFIX, createClerkRoutes());
  /*
   * THE TEAM ROUTES, and they are a separate router from auth deliberately.
   * `server/routes/auth.ts` is about the credential in front of you — who you
   * are, what you may present, and the enumeration property that shapes every
   * route in it. `/api/users` is about somebody ELSE's account, is owner-only
   * throughout, and needs no mailer, so it takes no part in the factory above.
   */
  app.route(API_PREFIX, createConsentRoutes());
  app.route(API_PREFIX, createGuideRoutes());
  app.route(API_PREFIX, createSurveyRoutes());
  app.route(API_PREFIX, createPrintCustomerRoutes(deps.mailer ?? resendMailer()));
  app.route(API_PREFIX, createPrintAdminRoutes(deps.mailer ?? resendMailer()));
  app.route(API_PREFIX, users);
  /*
   * OWNERSHIP TRANSFER — its own router because two of its routes are NOT
   * admin-only: the recipient accepts or declines while still holding whatever
   * role they had, which is very often `writer`. `routes/users.ts` promises
   * `requireAdmin()` on every route and this would have quietly broken that.
   */
  app.route(API_PREFIX, ownership);
  app.route(API_PREFIX, posts);
  /*
   * CURATION — the featured rail's admin side, mounted AFTER `posts` and it does
   * not matter, because the two share no path: `posts` owns `/posts/:id/publish`
   * and the rest of the lifecycle, this owns `/posts/:id/feature`, and Hono
   * matches a literal segment before it would need to disambiguate them.
   *
   * A SEPARATE ROUTER RATHER THAN FOUR MORE ROUTES IN `posts`, because the
   * permission rule is different and that difference is the whole design. Every
   * route in `posts` authorizes against the post's AUTHOR; every mutation here
   * is owner-only, because the rail is the front of the blog rather than
   * anybody's post. Sharing a file would put both rules one copy-paste apart.
   */
  app.route(API_PREFIX, featured);
  app.route(API_PREFIX, revisions);
  app.route(API_PREFIX, backup);
  /*
   * MANAGED CATEGORIES, and it is the only router here that brings its own
   * `onError` — one that renders a `precondition_failed` carrying a category
   * rather than a post, and falls through to `toResponse` for every other row of
   * the §8 table. `app.route()` wraps a sub-app's handlers in its error handler
   * only when the sub-app has a non-default one, so this mount reads exactly like
   * the four above it and behaves differently only for that one error class. The
   * shop app is mounted below on the same principle.
   */
  app.route(API_PREFIX, categories);
  /*
   * Mounted like every other router, and note what that does NOT do: importing
   * this module builds no S3 client. `server/storage/r2.ts` constructs one on
   * first use, so a deployment with no R2 configuration still boots and still
   * serves `GET /api/posts` — the media routes are the only ones that fail, and
   * they fail with a named error rather than taking the import down.
   */
  app.route(API_PREFIX, images);

  /*
   * EMAIL MARKETING — templates, subscribers and broadcasts, under
   * `/api/admin/email/*` and owner-only throughout.
   *
   * A FACTORY, LIKE `createAuthRoutes`, AND FOR THE SAME REASON: a route that
   * delivers a message to an address cannot be tested by having it hand the message
   * back, so the transport is a seam in the type and the suite supplies a recorder.
   * It takes the SAME `deps.mailer` the auth routes take, so a deployment has one
   * mail transport rather than three.
   *
   * It brings its own `onError`, like the categories router: one that renders a
   * `precondition_failed` carrying a broadcast or a template rather than a post,
   * falling through to `toResponse` for every other row of the §8 table.
   *
   * The PUBLIC half of this feature — the unsubscribe link — is a separate router
   * mounted far above, next to the payments webhook. See the note there.
   */
  app.route(API_PREFIX, createEmailRoutes({ mailer: deps.mailer }));

  /*
   * MARKETING — rewards programs, the return-and-award lifecycle, the points
   * ledger with its balances, website banners and discount codes, under
   * `/api/marketing` (marketing spec §Frozen API contract).
   *
   * The lifecycle is described here by what it DOES rather than by the thing the
   * first program happens to collect. Every noun a customer reads is a column on
   * `marketing_programs` (spec D2), the preset ships renameable, and a comment
   * naming the shipped wording is the first place a rename would start lying.
   *
   * ONE LINE, LIKE THE SHOP'S, AND FOR THE SAME REASON. `marketingApp()` is a
   * sub-app that the marketing subsystems mount their own routers into, so a
   * feature built by several agents in sequence costs this file a single edit
   * rather than one per subsystem.
   *
   * It inherits everything above it — the request id, the origin guard, the lazy
   * database factory, the session middleware — because it is mounted after them,
   * and it re-declares none of them. Auth is attached PER ROUTE inside it, never
   * as a blanket `use('*')`, so an unrouted path under this prefix is still the
   * 404 it should be rather than a 401 (`server/routes/posts.ts` measured that
   * one). The only thing it adds to the chain is an `onError` rendering
   * marketing's own conflict codes with the payloads their screens read —
   * `invalid_transition` carrying the re-read request, `return_already_open`
   * carrying the id to link to — falling through to `toResponse` for every other
   * row of the §8 table.
   *
   * `deps.mailer`, exactly as the email routes take it: ONE transport for the
   * deployment, so a suite that injects a recorder sees the return-award
   * notifications through the same recorder rather than through a second,
   * invisible one. Nothing is read at construction — the sweep is the only
   * consumer and it runs per request.
   *
   * ═══════════════════════════════════════════════════════════════════════════
   * THE REDEMPTION SEAM IS WIRED, AND THIS FILE IS WHERE THE TWO HALVES MEET
   * (admin#2). It was left out of v1 on purpose; `redemptionPort` below is the
   * line this comment used to promise.
   *
   * Spending points at checkout is a `PointsRedemptionPort` — declared in
   * `shared/marketing/redemption.ts`, implemented over the ledger in
   * `server/marketing/`, and consumed by the cart. Marketing may not import
   * `server/shop/**` and the shop may not import `server/marketing/**` (spec
   * D9), so the two halves can only meet in a composition root — this file, the
   * way `createPaymentRoutes({ checkout: checkoutPort() })` below joins Cart and
   * Payments. `ShopCartDeps.redemption` and `OrdersDeps.redemption` take it from
   * here and from nowhere else.
   *
   * A FACTORY, NOT A PORT: `redemptionPort` closes over a request's database
   * handle because the frozen interface takes none — the browser bundle compiles
   * it and it therefore cannot name a server-only type.
   *
   * ═══ THE GAP D9 NAMES, AND WHAT WAS DECIDED ABOUT IT ═══
   *
   * A QUOTE DOES NOT RESERVE. The discount is decided at the freeze and the
   * points are debited at the capture, and a balance can fall in between — a
   * concurrent checkout, an admin clawback.
   *
   * THE DECISION: the customer is charged the total they agreed to, always. When
   * `redeem()` answers `insufficient_balance` the order is still created, still
   * paid and still confirmed, and the shortfall is recorded against the
   * consumption row with the `anomaly:` prefix so one `LIKE` finds it. The shop
   * absorbs a discount it could not fund; the customer is never charged twice and
   * never left paid-with-no-order, which is the failure this whole pipeline
   * exists to prevent. `server/shop/orders/repo/consumer.ts` (`spendPoints`)
   * carries the full reasoning at the point it happens.
   *
   * The escape hatch, if the gap ever bites at real volume, is the reservation
   * ledger kind `shared/marketing/redemption.ts` names — which is why `release()`
   * already exists. It is not built, deliberately.
   * ═══════════════════════════════════════════════════════════════════════════
   */
  app.route(
    `${API_PREFIX}${MARKETING_PREFIX}`,
    marketingApp({
      mailer: deps.mailer,
      assertCron: assertCronRequest,
      /*
       * THE CUSTOMER HALF OF SPOOLPOINTS (admin#2). `/me/points` and
       * `/me/points/ledger` let a signed-in shopper read their own balance and
       * history; the operator routes beside them are `auth`-gated and keyed by a
       * path email, which serves an admin screen and cannot serve a shopper.
       *
       * BOTH OF THESE ARE CART'S AND ARE HANDED IN HERE, because spec D9 forbids
       * marketing importing `server/shop/**` — the same reason `redemptionPort`
       * travels the other way in the seam described below. `resolveShopCustomer`
       * is the identical resolver `registerOrdersDefaults` gets, so a session
       * slides its expiry the same way on every customer-facing route.
       *
       * `shopCors()` IS SCOPED BY THE RECEIVING ROUTER TO `/me/points/*`,
       * `/me/returns/*` AND `/me/banners/*`, AND NOTHING ELSE. It is passed
       * rather than applied at the marketing app's root deliberately: that app
       * is almost entirely operator routes, and giving them a credentialed
       * cross-origin surface as a side effect of adding the customer-facing ones
       * is the widening `server/shop/orders/routes.ts` examined and refused to
       * make.
       */
      customer: resolveShopCustomer,
      cors: shopCors<AppEnv>(),
    }),
  );

  /*
   * PAYMENTS' STOREFRONT AND ADMIN ROUTES — behind the guard and the session,
   * like everything else, and unlike the webhook above.
   *
   * MOUNTED AT `API_PREFIX` RATHER THAN INTO `shopApp()`, despite the marker in
   * `server/shop/app.ts` inviting the opposite. Payments' routes carry their own
   * full paths (`/shop/payments/intents`, `/shop/admin/payments/...`), and
   * `shopApp()` is itself mounted at `${API_PREFIX}${SHOP_PREFIX}` — so routing
   * them into it yields `/api/shop/shop/payments/intents`. Both mounts are
   * legal Hono; only this one produces contract §10's `/api/shop/*`. It also
   * keeps the pair adjacent to its webhook, which cannot live in the shop app
   * at all because the shop app is mounted below the guard.
   *
   * `createPaymentRoutes` RATHER THAN THE PRE-BUILT `routes` EXPORT, because
   * that export carries the default `unwiredCheckoutPort()` — which rejects
   * every call by design, so a payment attempt against it fails loudly instead
   * of reporting every checkout as missing.
   *
   * THIS IS THE COMPOSITION ROOT, and it is the only place allowed to know both
   * halves of the seam: contract R2 forbids anything under
   * `server/shop/payments/` importing `server/shop/cart/`, and nothing there
   * does — Cart's `checkoutPort()` is handed in from here, exactly as
   * `catalogPort` is handed to Cart in `server/shop/app.ts`.
   */
  app.route(
    API_PREFIX,
    createPaymentRoutes({
      checkout: checkoutPort(),
      // `undefined` here is exactly what `createPaymentRoutes` already defaults
      // on its own, so this changes nothing when `deps.provider` is unset.
      provider: deps.provider,
      // BOTH GATEWAYS, for `POST /shop/payments/intents`'s routing decision
      // and for resolving `/confirm`, refunds and cancel back to the gateway
      // that actually took an existing intent's money — see `resolveAppFactories`.
      // The `refund` seam above resolves through this SAME function
      // (`providerFor(intent.provider, resolveAppFactories(deps))`), not
      // through `resolveAppProvider` alone, precisely so a Flutterwave-paid
      // intent refunds through Flutterwave even when `provider`/`deps.provider`
      // above still names Paystack.
      factories: resolveAppFactories(deps),
      // The `/confirm` route is a genuine capture path too — a customer back
      // from Paystack whose webhook is late reaches `captured` there.
      sweepEvents: (db, origin) =>
        drainCommerceEvents(
          db,
          /* The inline drain applies `payment.captured` too, so it must be able to
           * spend points — otherwise whether a debit happens would depend on
           * which drain got there first. */
          {
            origin,
            redemption: (handle) => redemptionPort(handle),
            /* And the discount code's use, counted on the same event — so
               whether a campaign's tally moves does not depend on which drain
               reached the capture first. */
            discounts: (handle) => discountPort(handle),
            creditSale,
          },
          { limit: 10, passes: 2, budgetMs: 5_000 },
        ),
    }),
  );

  /*
   * COMMERCE, UNDER `/api/shop` (commerce contract §10). ONE LINE, and it is the
   * only edit this file takes for the whole of commerce — that is why the
   * contract names a single owner for it (§3).
   *
   * `shopApp()` is a sub-app that Cart, Payments and Orders mount THEIR routers
   * into (`server/shop/app.ts`), so four concurrently-built subsystems reach the
   * network through one seam rather than four edits to this file.
   *
   * It inherits everything above it — the request id, the origin guard, the lazy
   * database factory, the session middleware — because it is mounted after them,
   * and it deliberately does not re-declare any of them. The storefront routes
   * are public and the admin routes carry `requireAuth()` per route; the shop
   * app adds nothing to the chain except an `onError` that renders Catalog's two
   * conflict errors with a `product` rather than a `post`, falling through to
   * `toResponse` for every other row of the §8 table.
   */
  app.route(`${API_PREFIX}${SHOP_PREFIX}`, createAssistantRoutes(() => app));
  app.route(
    `${API_PREFIX}${SHOP_PREFIX}`,
    shopApp({
      redemption: (db) => redemptionPort(db),
      /* Discount codes (admin#100 Part B) — marketing's second port into the
         shop, injected here for the reason the first one is: this is the only
         file that may know both halves. */
      discounts: (db) => discountPort(db),
      /* Automatic promotions (spec 2026-12-24) — marketing's third port into the
         shop, and the only file allowed to know it exists on both sides. */
      promotions: (db) => promotionPort(db),
    }),
  );

  return app;
}

/** The real app, for `api/index.ts` and `server/dev.ts` — built on first use, never
 *  at module load, because `worker/index.ts` imports this file and a Worker's global
 *  scope has no `process.env` yet. */
let built: Hono<AppEnv> | null = null;

export const app = new Proxy({} as Hono<AppEnv>, {
  get: (_target, property) => {
    built ??= createApp();
    const value = built[property as keyof Hono<AppEnv>];
    return typeof value === 'function' ? (value as () => unknown).bind(built) : value;
  },
  has: (_target, property) => {
    built ??= createApp();
    return property in built;
  },
}) as Hono<AppEnv>;

export default app;
