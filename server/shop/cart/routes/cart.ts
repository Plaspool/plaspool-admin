import { Hono } from 'hono';
import { z } from 'zod';
import { pathParam, readJson, readJsonOrEmpty, str } from '../../../middleware/errors';
import { NotFoundError } from '../../../repo/errors';
import { addLine, createCart, getCart, listLines, removeLine, setLineQty } from '../cart/repo';
import { adoptCartForCustomer, openCartFor } from '../cart/merge';
import type { MergeChange } from '../cart/merge';
import { runCartMaintenance } from '../events/consumer';
import { computeTotals } from '../totals/compute';
import { unknownZoneTaxRate } from '../checkout/shipping';
import { getAddress, makeEditable } from '../checkout/repo';
import { heldReservations, releaseReservation } from '../reservations/repo';
import { evaluateCartAddOns } from '../checkout/add-ons';
import { cartCookie, clearCartCookie, setCartCookie } from '../identity/cookies';
import { currentCustomer, shopClientIp, shopDb, shopLimit } from '../shop-env';
import {
  CART_CREATE_LIMIT,
  CART_CREATE_WINDOW_MS,
  CART_WRITE_LIMIT,
  CART_WRITE_WINDOW_MS,
} from '../limits';
import type { Cart } from '../cart/repo';
import type { ShopCartDeps } from './deps';
import type { ShopEnv } from '../shop-env';
import type { Context } from 'hono';
import type { Db } from '../../../db/client';
import type { AddOnOffer } from '../../../../shared/commerce/add-ons';

/**
 * The cart surface (brief §6).
 *
 * ═══ ANONYMOUS BY DEFAULT ═══
 * Not one route here requires a customer. Contract §7: "Guest checkout is the
 * default path. A cart exists before any identity does. Do not require an
 * account to buy." The cart is identified by `__Host-shop_cart`, which carries a
 * cart id and no identity at all.
 *
 * ═══ THE CART COOKIE IS NOT A CAPABILITY ANYBODY ELSE CAN GUESS ═══
 * A cart id is the only thing standing between two strangers' baskets, so it is
 * minted the same way a session token is (16 hex characters of a v4 UUID after a
 * time prefix), and every line mutation is scoped to the cart as well as the
 * line — `repo.ts` refuses a line id that belongs to another cart even when the
 * caller holds it.
 *
 * ═══ RATE LIMITS ═══
 * Cart creation is per IP, line writes are per cart. Both go through
 * `server/middleware/ratelimit.ts`, which keeps its counters in Postgres — see
 * `limits.ts` for why that matters more here than anywhere else in the app.
 */
export function cartRoutes(deps: ShopCartDeps): Hono<ShopEnv> {
  const routes = new Hono<ShopEnv>();

  /**
   * Create a cart, or adopt the one the cookie already names.
   *
   * ADOPT RATHER THAN REPLACE. A double-submitted "start shopping" must not
   * strand the first basket — the shopper would watch their items vanish with no
   * explanation, which is the worst version of every failure in this brief.
   */
  routes.post('/cart', async (c) => {
    const db = shopDb(c);
    const existing = await currentCart(c, db);
    if (existing) return c.json(await view(c, db, deps, existing));

    await shopLimit(c, `shop-cart-new:${shopClientIp(c)}`, CART_CREATE_LIMIT, CART_CREATE_WINDOW_MS);
    const cart = await createCart(db, {
      currency: deps.storeCurrency,
      customerId: currentCustomer(c)?.id ?? null,
    });
    setCartCookie(c, cart.id, cart.expiresAt);
    return c.json(await view(c, db, deps, cart), 201);
  });

  /**
   * The basket. `cart: null` for a browser that has never had one.
   *
   * NO WRITE ON A READ — a `GET` that created a row would make every crawler and
   * every prefetch a cart, and would put the rate limiter on the page a shopper
   * loads most.
   */
  routes.get('/cart', async (c) => {
    const db = shopDb(c);
    let cart = await currentCart(c, db);
    if (!cart) {
      /* A signed-in shopper with no basket cookie gets the account's own, which
         is how one filled through the MCP server appears on the site. */
      const customer = currentCustomer(c);
      cart = customer ? await openCartFor(db, customer.id) : null;
      if (cart) setCartCookie(c, cart.id, cart.expiresAt);
    }
    if (!cart) return c.json({ cart: null, lines: [], preview: null, changes: [] });
    return c.json(await view(c, db, deps, cart));
  });

  routes.post('/cart/lines', async (c) => {
    const db = shopDb(c);
    const body = await readJson(c, AddLineBody);
    const cart = await requireCart(c, db);
    await limitWrites(c, cart.id);
    const base = await thawIfFrozen(db, deps, cart.id, body.baseRevision);
    const prior =
      (await listLines(db, cart.id)).find((line) => line.variantId === body.variantId)?.qty ?? 0;
    const cap = await capWrite(db, deps, {
      cartId: cart.id,
      variantId: body.variantId,
      requested: prior + body.qty,
      floor: prior,
    });
    const changes = cap.change ? [cap.change] : [];
    if (cap.applied <= prior) {
      const unchanged = (await getCart(db, cart.id)) ?? cart;
      return c.json(await view(c, db, deps, unchanged, changes), 201);
    }
    const { cart: after } = await addLine(db, {
      cartId: cart.id,
      variantId: body.variantId,
      qty: cap.applied - prior,
      baseRevision: base,
    });
    return c.json(await view(c, db, deps, after, changes), 201);
  });

  routes.patch('/cart/lines/:id', async (c) => {
    const db = shopDb(c);
    // THE PATH SEGMENT IS JUDGED FIRST — before the body, before the cookie,
    // before any database read. See the note on `pathParam` below.
    const lineId = pathParam(c, 'id');
    const body = await readJson(c, SetQtyBody);
    const cart = await requireCart(c, db);
    await limitWrites(c, cart.id);
    const base = await thawIfFrozen(db, deps, cart.id, body.baseRevision);
    const target = (await listLines(db, cart.id)).find((line) => line.id === lineId);
    /* An unknown line id is `setLineQty`'s answer to give, not this route's. */
    const cap = target
      ? await capWrite(db, deps, {
          cartId: cart.id,
          variantId: target.variantId,
          requested: body.qty,
          floor: 1,
        })
      : { applied: body.qty, change: null };
    const changes = cap.change ? [cap.change] : [];
    if (target && cap.applied === target.qty) {
      const unchanged = (await getCart(db, cart.id)) ?? cart;
      return c.json(await view(c, db, deps, unchanged, changes));
    }
    const { cart: after } = await setLineQty(db, {
      cartId: cart.id,
      lineId,
      qty: cap.applied,
      baseRevision: base,
    });
    return c.json(await view(c, db, deps, after, changes));
  });

  /**
   * `pathParam` FIRST, and this ordering is a fix rather than a preference.
   *
   * It used to resolve the cart before reading `:id`, so
   * `DELETE /api/shop/cart/lines/%00` from a browser with no cart cookie
   * answered 404 (no cart) instead of 400 (that is not a storable id). Found by
   * `server/nul-bytes.test.ts` — which walks every REGISTERED route — the moment
   * these routes were mounted into the real app, and by nothing before that,
   * because Cart's own suite always had a cart in hand.
   *
   * The ordering is right independently of that test: a NUL in the URL is a 400
   * whatever the caller's session state, and a malformed request should be
   * refused on its own terms rather than after a database read it did not earn.
   */
  routes.delete('/cart/lines/:id', async (c) => {
    const db = shopDb(c);
    const lineId = pathParam(c, 'id');
    const body = await readJsonOrEmpty(c, BaseOnlyBody);
    const cart = await requireCart(c, db);
    await limitWrites(c, cart.id);
    const base = await thawIfFrozen(db, deps, cart.id, body.baseRevision);
    const after = await removeLine(db, {
      cartId: cart.id,
      lineId,
      baseRevision: base,
    });
    // An unreleased hold still expires by itself, so it never fails the removal.
    await freeRemovedItems(db, deps, cart.id).catch(() => undefined);
    return c.json(await view(c, db, deps, after));
  });

  return routes;
}

// ------------------------------------------------------------------- helpers

async function limitWrites(c: Context<ShopEnv>, cartId: string): Promise<void> {
  // Keyed on the CART, not the IP: a shared office is one address and many
  // shoppers, and a per-IP limit would make the shop look broken at exactly the
  // moment it is busiest.
  await shopLimit(c, `shop-cart-write:${cartId}`, CART_WRITE_LIMIT, CART_WRITE_WINDOW_MS);
}

/** Give back stock held for items that are no longer in the cart. */
async function freeRemovedItems(db: Db, deps: ShopCartDeps, cartId: string): Promise<void> {
  const held = await heldReservations(db, cartId);
  if (held.length === 0) return;
  const kept = new Set((await listLines(db, cartId)).map((line) => line.variantId));
  for (const hold of held) {
    if (!kept.has(hold.variantId)) await releaseReservation(db, deps.catalog, hold.id);
  }
}

/** Stock this cart's own checkout is holding. The catalogue counts it as gone,
 * but it is this shopper's to buy. */
async function ownHolds(db: Db, cartId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const held of await heldReservations(db, cartId)) {
    out.set(held.variantId, (out.get(held.variantId) ?? 0) + held.qty);
  }
  return out;
}

/**
 * The largest quantity of a variant this basket may hold, and the report that
 * says it is fewer than the shopper asked for.
 *
 * ═══ THE MERGE RULE, REUSED ═══
 * `cart/merge.ts` rule 3 — "cap at available stock, AND SAY SO" — has always
 * governed the guest→account merge, and nothing governed a plain add. So a
 * shopper pressing "add" repeatedly on a cached page walked the line past the
 * shelf, and the refusal only ever arrived at checkout as a 409. Same ceiling,
 * same `{ kind:'capped', requested, applied, available }` report, so the
 * storefront has one shape to render for both.
 *
 * QUOTE, NOT RESERVE, for merge's reason: a basket is not a purchase, and
 * holding at add time lets one person with two tabs hold stock for a week. The
 * number is a display figure and `startCheckout` re-checks it in a conditional
 * statement when it binds.
 *
 * NO EXCEPTION — `cart/errors.ts` says an insufficient-stock error is
 * deliberately absent, because "only 2 left" is a return value with a number in
 * it. `errors.ts`'s table is unchanged and so is every client retry policy.
 */
async function capWrite(
  db: Db,
  deps: ShopCartDeps,
  a: { cartId: string; variantId: string; requested: number; floor: number },
): Promise<{ applied: number; change: MergeChange | null }> {
  const quote = await deps.catalog.quote(db, a.variantId);
  // A variant that cannot be quoted is rendered "no longer available" rather
  // than refused (brief §3), and a backorderable one has no shelf to hit: both
  // take the quantity the shopper asked for.
  if (!quote || quote.backorderable) return { applied: a.requested, change: null };

  const own = await ownHolds(db, a.cartId);
  const available = Math.max(0, quote.available + (own.get(a.variantId) ?? 0));
  const applied = Math.max(a.floor, Math.min(a.requested, available));
  if (applied >= a.requested) return { applied: a.requested, change: null };
  return {
    applied,
    change: { variantId: a.variantId, kind: 'capped', requested: a.requested, applied, available },
  };
}

/**
 * Give a frozen basket back before writing to it, and report the revision the
 * write must now chain off.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * EDITING THE BASKET IS BACKING OUT OF PAYMENT.
 *
 * `putAddresses` has said this about an address since PR #104 — "editing a
 * delivery address IS backing out of payment, said in the only vocabulary a
 * checkout form has". It is at least as true of the basket, and until this
 * existed the basket was the ONE surface with no way to say it.
 *
 * ═══ WHY THE CHECKOUT PAGE'S OWN THAW DOES NOT COVER THIS ═══
 *
 * The storefront thaws from two events, and both miss the same shopper:
 *
 *   - `pagehide` fires a `POST /checkout/cancel`, but SKIPS the Paystack
 *     hand-off deliberately — thawing there would unfreeze the cart in the same
 *     breath as sending the shopper to pay for it, which is a far worse bug.
 *   - `pageshow` thaws only when `event.persisted` is true, i.e. on a bfcache
 *     Back and nothing else.
 *
 * So "went to Paystack, did not pay, came back to the shop by any other route"
 * — a fresh navigation, a new tab, Paystack's own cancel redirect, or a mobile
 * browser that evicted the page — reaches neither, and lands on the cart page
 * holding a `converting` cart. Widening either trigger is not available: the
 * first is load-bearing, and the second cannot observe a journey that never
 * returns to the checkout page at all.
 *
 * From there nothing recovered it. The three line writes are guarded on
 * `status = 'open'` and answered `409 precondition_failed` for ever;
 * `LIVE_STATUSES` below keeps handing the frozen cart back to the cookie rather
 * than retiring it the way a `converted` one is; and `POST /cart` returns the
 * cart that already exists. There was no button in the shop that fixed it, and
 * a real shopper sat on it for a day before reporting it (2026-09-07).
 *
 * ═══ THE MONEY GUARD COMES WITH IT, WHICH IS THE POINT OF SHARING ═══
 *
 * `makeEditable` is a no-op on an ordinary open cart — every request that was
 * not frozen reaches its write with precisely what it had before, and consults
 * Payments not at all. On a frozen one it asks Payments first and REFUSES with
 * `checkout_paid` at `authorized` or above, because a captured intent on a
 * `converting` cart is a paid order waiting for the sweep and emptying its
 * basket would build that order from lines nobody was charged for. Reusing the
 * checkout's function rather than flipping the status here is what makes that
 * guard impossible to forget.
 *
 * `deps` satisfies `ThawDeps` structurally — the port and nothing else, so this
 * costs no extra query on the shop's hottest write path.
 * ═══════════════════════════════════════════════════════════════════════════
 */
async function thawIfFrozen(
  db: Db,
  deps: ShopCartDeps,
  cartId: string,
  baseRevision: number | undefined,
): Promise<number | undefined> {
  return makeEditable(db, deps, { cartId, baseRevision });
}

/**
 * Statuses a browser may still be holding as "my basket".
 *
 * `converting` IS ONE OF THEM: that is a cart mid-payment, and the shopper is
 * looking at the page that will either finish or fail — a payment that fails
 * sends it back to `open` and they still have their basket. `converted` and
 * `abandoned` are terminal, and `currentCart` retires the cookie naming one.
 *
 * ═══ THAT SECOND SENTENCE WAS A LIE FOR THE WHOLE LIFE OF THIS FILE ═══
 *
 * Nothing sent a cart back to `open`. `converting → open` was in the
 * transition allow-list and `setCartStatus` was never called with it outside a
 * test, so keeping `converting` here did not preserve a basket — it PINNED a
 * dead one. A shopper who reached Paystack and did not pay got the same
 * unusable cart back from every `GET /cart` for ever, and every address edit
 * answered `409 precondition_failed / update_cart`, while `converted` and
 * `abandoned` at least cleared the cookie and gave them a fresh basket.
 *
 * It is true NOW: `thawCheckout` performs that transition, `POST
 * /checkout/cancel` exposes it, and an address or shipping edit does it
 * implicitly. Keeping `converting` live is therefore load-bearing rather than
 * aspirational — it is what lets the shopper come back to the cart the cancel
 * is about to reopen.
 *
 * ═══ AND SINCE 2026-09-07, SO DOES EVERY LINE WRITE ON THIS FILE ═══
 *
 * The paragraph above was still only half true while the only thaws lived on
 * the CHECKOUT page. A shopper who left for Paystack and came back to the shop
 * rather than to that page reached this constant holding a `converting` cart
 * and had nothing that could reopen it — see `thawIfFrozen` for the two
 * storefront triggers that miss the journey. Now the basket reopens it too, so
 * every surface a returning shopper can actually reach has a way out.
 */
const LIVE_STATUSES: readonly Cart['status'][] = ['open', 'converting'];

/** The cart the cookie names, or null. Never creates one. */
async function currentCart(c: Context<ShopEnv>, db: Db): Promise<Cart | null> {
  const id = cartCookie(c);
  if (!id) return null;
  const cart = await getCart(db, id);
  /*
   * A cookie naming a cart that no longer exists — swept, or from another
   * deployment — resolves to null rather than 404ing. The shopper gets an empty
   * basket and can fill it again, which is what they would do anyway; a 404 on
   * the shop's landing page is a dead end they cannot clear without knowing
   * about cookies.
   */
  if (!cart) return null;

  /*
   * ═══ A CART THAT HAS BECOME AN ORDER IS NOT THIS BROWSER'S BASKET ═══
   *
   * `converted` is TERMINAL — `cart/repo.ts` gives it no outgoing edge at all,
   * because it has become an order and Orders owns what happens next. But
   * nothing retired the cookie that named it, so the browser went on presenting
   * a dead cart as its live basket:
   *
   *   - `GET /cart` answered the converted cart, lines and all, with a live
   *     price preview — so the drawer redrew a basket the shopper had already
   *     paid for, indefinitely.
   *   - every line write was then correctly refused with
   *     `409 precondition_failed`, so "Remove" did nothing.
   *   - checkout could not start again, and the shopper had no way to clear it
   *     that did not involve knowing what a cookie is.
   *
   * `clearCartCookie` existed for this and had NEVER been called from anywhere
   * in the server. This is the call site it was written for.
   *
   * THE SAME ANSWER AS A SWEPT CART, and deliberately so: from the shopper's
   * side "your basket is gone because you bought it" and "your basket is gone
   * because it expired" are the same situation — an empty basket they can fill
   * again. The order itself is not lost; it is in `/account/orders` and in the
   * receipt email, which is where an order belongs.
   *
   * `POST /cart` calls this too, so a shopper who adds something after checking
   * out gets a genuinely new cart: this clears the stale cookie and the create
   * path writes a fresh one over it in the same response.
   */
  if (!LIVE_STATUSES.includes(cart.status)) {
    clearCartCookie(c);
    return null;
  }

  return cart;
}

async function requireCart(c: Context<ShopEnv>, db: Db): Promise<Cart> {
  const cart = await currentCart(c, db);
  if (!cart) throw new NotFoundError(cartCookie(c) ?? 'cart');
  return cart;
}

/**
 * The cart as a storefront needs it: lines resolved through `CatalogPort`, an
 * indicative total, and whatever the merge changed.
 *
 * ═══ AN UNRESOLVABLE LINE IS RENDERED, NOT DROPPED ═══
 * Brief §3: "render an unresolvable line as 'no longer available' rather than
 * dropping it. A line that vanishes with no explanation is the worst version of
 * this." So the line comes back with `available: false` and no price, and the
 * preview total is `null` — because there is no honest number for a basket
 * containing something that cannot be priced.
 *
 * ═══ THE PREVIEW IS NOT THE PRICE ═══
 * It is computed live on every read and is explicitly not what anyone is
 * charged. The tax rate is the NAMED zero rate until an address exists, so a
 * shopper never sees a domestic-VAT figure that the real checkout then changes.
 * `freezeCheckout` is the only thing that produces a number that binds.
 */
async function view(
  c: Context<ShopEnv>,
  db: Db,
  deps: ShopCartDeps,
  cart: Cart,
  extra: readonly MergeChange[] = [],
): Promise<Record<string, unknown>> {
  /*
   * MAINTENANCE LAZILY ON READ (brief §4) — drain the outbox, then sweep. Small
   * bound and best-effort: this is nobody's request, so a failure must not cost
   * a shopper their basket page.
   *
   * THE LAZY DRAIN IS STILL LOAD-BEARING NOW THAT A CRON EXISTS, because of what
   * the cron can be. `vercel.json` schedules `/api/shop/admin/cart/maintenance`,
   * but **Vercel's Hobby plan caps a cron at ONCE PER DAY** — a more frequent
   * expression fails the deployment outright — and invokes it anywhere inside
   * the named hour. Against a 15-minute reservation TTL that is a backstop, not
   * a mechanism: a capture landing at 09:00 would wait until the next morning.
   *
   * Any shopper loading any basket drains a few events, so on a shop with
   * traffic a capture is committed within seconds. On a shop with none, nothing
   * runs at all — which is safe rather than merely lucky, because the sweeper
   * runs on the same call and therefore cannot expire a hold the drain has not
   * had a chance to commit first. The daily cron then catches up.
   *
   * FIVE, not the drain's own 25: this runs on the page a storefront loads most,
   * and the cron route is where a backlog is supposed to be cleared.
   */
  await runCartMaintenance(db, deps.catalog, { limit: 5 }).catch(() => undefined);

  // A signed-in shopper carrying an anonymous cart gets it attached, and their
  // previous basket merged in, on the next read — see `cart/merge.ts` for why
  // the redeem route does not do this itself.
  const customer = currentCustomer(c);
  let changes: unknown[] = [...extra];
  let current = cart;
  if (customer && cart.customerId !== customer.id) {
    const outcome = await adoptCartForCustomer(db, deps.catalog, {
      guestCartId: cart.id,
      customerId: customer.id,
    });
    changes = [...changes, ...outcome.changes];
    if (outcome.cartId !== cart.id) {
      const merged = await getCart(db, outcome.cartId);
      if (merged) {
        current = merged;
        setCartCookie(c, merged.id, merged.expiresAt);
      }
    } else {
      current = (await getCart(db, cart.id)) ?? cart;
    }
  }

  const [lines, own] = await Promise.all([
    listLines(db, current.id),
    ownHolds(db, current.id),
  ]);
  const quoted = await Promise.all(
    lines.map(async (line) => ({ line, quote: await deps.catalog.quote(db, line.variantId) })),
  );

  const lineInputs = quoted.map(({ line, quote }) => ({
    variantId: line.variantId,
    // See the note in `checkout/repo.ts`: variantId, never ''.
    productId: quote?.productId ?? line.variantId,
    qty: line.qty,
    unit: quote ? quote.price : null,
    bulkTiers: quote?.bulkTiers ?? [],
    // So the basket preview and the freeze scope a code the same way.
    category: quote?.category ?? '',
    tags: quote?.tags ?? [],
  }));

  const computed = computeTotals({
    currency: current.currency,
    lines: lineInputs,
    shipping: null,
    tax: unknownZoneTaxRate(),
    adjustments: [],
  });

  /*
   * THE ADD-ONS (spec §6): offers for the drawer, and any applied one inside
   * the preview total so the basket and the checkout agree. Only when the
   * deployment wired the port — absent, the key is absent, which the
   * storefront reads as "no add-ons".
   */
  let preview = computed.ok ? computed.totals : null;
  let addOns: AddOnOffer[] | undefined;
  if (deps.addOns) {
    const address = await getAddress(db, current.id, 'shipping');
    const evaluated = await evaluateCartAddOns(db, deps.addOns, {
      cart: current,
      quotes: quoted,
      address,
      subtotalMinor: computed.ok ? computed.totals.subtotal.amount : 0,
    });
    addOns = evaluated.offers;
    if (computed.ok && evaluated.applied.length > 0) {
      const charged = computeTotals({
        currency: current.currency,
        lines: lineInputs,
        shipping: null,
        tax: unknownZoneTaxRate(),
        adjustments: [],
        addOns: evaluated.applied,
      });
      preview = charged.ok ? charged.totals : null;
    }
  }

  return {
    cart: {
      id: current.id,
      currency: current.currency,
      status: current.status,
      revision: current.revision,
      expiresAt: current.expiresAt,
      email: current.email,
      shippingOptionId: current.shippingOptionId,
      taxZone: current.taxZone,
      customerId: current.customerId,
      /* The applied code, so it survives a reload (storefront#113). */
      discountCode: current.discountCode,
    },
    lines: quoted.map(({ line, quote }) => ({
      id: line.id,
      variantId: line.variantId,
      qty: line.qty,
      available: quote !== null,
      sku: quote?.sku ?? null,
      title: quote?.title ?? null,
      optionValues: quote?.optionValues ?? null,
      unit: quote?.price ?? null,
      inStock: quote ? quote.available + (own.get(line.variantId) ?? 0) : 0,
      backorderable: quote?.backorderable ?? false,
    })),
    /*
     * `null` rather than a partial total whenever ANY line cannot be priced. A
     * basket showing "£19.99" beside three items, one of which is unavailable,
     * is a number that will change; showing none is the honest state and it is
     * what makes the "no longer available" badge worth reading.
     */
    preview,
    /*
     * THE CAPABILITY FLAG (storefront#113). "The field must not render until the
     * API advertises the capability. Shipping an input that 404s is worse than
     * shipping nothing."
     *
     * DERIVED FROM THE DEPENDENCY, never a constant. A hardcoded `true` would be
     * a promise this deployment might not keep — the apply route answers 501
     * without the port — and the storefront would render a field that fails. It
     * is on the cart view because that is the read the checkout page already
     * makes, so the field appears the day this deploys with no storefront
     * deploy, which is exactly what the issue asks for.
     */
    discountCodesEnabled: deps.discounts !== undefined,
    ...(addOns === undefined ? {} : { addOns }),
    changes,
  };
}

// -------------------------------------------------------------------- bodies

/**
 * `baseRevision` is OPTIONAL on every mutation, and that is a deliberate
 * asymmetry with `PATCH /api/posts/:id`.
 *
 * A writer's editor always knows the revision it loaded; a storefront's "add to
 * basket" button is pressed from a cached page and a rendered email, and
 * demanding a token there would turn an ordinary purchase into a 400. When it IS
 * supplied — the basket page, which has just rendered one — the CAS uses it and
 * a second tab's concurrent edit produces a 409 carrying the current cart.
 */
const Base = z.number().int().positive().optional();

const AddLineBody = z
  .object({
    variantId: str().min(1).max(128),
    // Bounded well below anything a shop sells one of: an unbounded quantity is
    // an integer overflow looking for a place to happen, and `qty * unit` is
    // multiplied inside `Money`, which refuses anything past 2^53.
    qty: z.number().int().min(1).max(10_000),
    baseRevision: Base,
  })
  .strict();

const SetQtyBody = z
  .object({ qty: z.number().int().min(1).max(10_000), baseRevision: Base })
  .strict();

const BaseOnlyBody = z.object({ baseRevision: Base }).strict();
