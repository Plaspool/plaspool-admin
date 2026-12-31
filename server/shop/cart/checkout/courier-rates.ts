import { money } from '../../../../shared/commerce/money';
import type { AddressSnapshot } from '../../../../shared/commerce/events';
import type { ShippingQuote } from '../../../../shared/commerce/ports';
import type { Db } from '../../../db/client';
import { fezStateName, shipFromMissing } from '../../logistics/address';
import { logisticsEnv } from '../../logistics/config';
import type { LogisticsEnv } from '../../logistics/config';
import { resolveLogisticsDeps } from '../../logistics/deps';
import { matchExport, readExports } from '../../logistics/exports';
import { isOffered, NEEDS_SHIP_FROM, PRICES_BY_DISTANCE, PROVIDER_IDS, QUOTE_IS_CHARGED } from '../../logistics/port';
import type { LogisticsProvider, ParcelInput, ParcelLine, ProviderId } from '../../logistics/port';
import { courierOptionId, isCourierOptionId, parseCourierOption } from '../../logistics/option-id';
import { getLogisticsSettings } from '../../logistics/repo';
import type { LogisticsSettings } from '../../logistics/repo';
import { declaredValueMinor } from '../../logistics/weights';
import type { CartLine } from '../cart/repo';
import type { CatalogPort } from '../catalog-port';

/**
 * DELIVERY PRICED BY THE COURIER, WHEN ONE IS SWITCHED ON.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THIS IS THE ONLY PLACE A NETWORK CALL ENTERS PRICING, AND IT CAN ALWAYS BE
 * DECLINED. Every function here answers `null` for "no courier price" — no
 * courier selected, none configured, or the courier refused/timed out — and
 * every caller reads `null` as "use the hand-set zone and district rates,
 * exactly as before". A shop whose courier is down keeps selling at the
 * owner's own numbers rather than showing an empty delivery step.
 *
 * That fallback is the whole reason `shop_shipping_zones` and
 * `shop_delivery_areas` stay: they are no longer the price when Fez is on,
 * they are the price when Fez cannot be reached.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * WHY NOT INSIDE THE TOTALS ENGINE: `checkout/shipping.ts` says a `zoneFor()`
 * that queried a table would put a database inside the one function that must
 * not have one. That rule is about `compute.ts`, which is pure and stays pure.
 * This module runs BEFORE it and hands the result in as an option, which is the
 * same seam the zone rows already arrive through.
 */

/**
 * ₦1,000. The courier's price is rounded UP to the next multiple of this
 * before a shopper ever sees it (the owner's call, 2026-09-09).
 *
 * ROUNDED UP, NEVER TO NEAREST: the rounding is also the margin. Fez's number
 * is what the shop PAYS, so a price rounded down is a loss taken silently on
 * every order in that band, and the amount lost would be invisible in exactly
 * the way the flat ₦3,000 was.
 */
export const ROUND_UP_TO_MINOR = 100_000;

/**
 * What one unit weighs when the catalogue does not say (the owner's rule,
 * 2026-09-09): **per unit, so weight tracks quantity.**
 *
 * `weights.ts#totalGrams` counts an unknown weight as ZERO, which is right for
 * the booking screen — it can show the operator which lines to go and fill in.
 * It is wrong here, because nobody is watching: a four-spool order would weigh
 * in at Fez's 1 kg floor, quote in the 0–5 kg band, and the shop would pay the
 * difference on a parcel it had already sold. One kilogram per unit keeps the
 * estimate on the safe side of that and makes a heavy basket cost more, which
 * is the only property that actually has to hold.
 *
 * IT IS A FLOOR UNDER A GUESS, NOT A SUBSTITUTE FOR THE REAL FIGURE. A variant
 * with `weight_grams` set always uses its own weight; this constant only ever
 * fills a hole. Filling those holes in the catalogue makes every quote tighter.
 */
export const DEFAULT_ITEM_GRAMS = 1000;

/** How long a courier's answer for one (state, kg) may be reused. */
const CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * HOW LONG A SHOPPER WAITS FOR A COURIER BEFORE THE FLAT RATE ANSWERS.
 *
 * SHORTER THAN THE CLIENTS' OWN 8s ON PURPOSE, because this is the one call
 * path where somebody is watching a spinner. Terminal drafts a shipment and
 * then rates several carriers, and was measured timing out at 8s against its
 * sandbox (2026-09-09); Fez posts one small body and answers well inside
 * this. Waiting the client's full budget only to fall back anyway spends
 * eight seconds of a checkout to reach the same number.
 *
 * PER COURIER, NOT ONE NUMBER FOR ALL OF THEM — it used to be one constant,
 * which for two couriers of similar speed is fine and for a third is a hidden
 * policy. Travella was measured 2026-12-17 answering a quote in 2.9–3.7 s
 * alone and 4.1–9.2 s under concurrent load, so Fez's four seconds would have
 * quietly timed out EVERY Travella quote and the switch would have been dead
 * on arrival — the worst kind of silent fallback, because the courier is
 * working and we simply refuse to wait for it. The budget is therefore the
 * measured worst case rounded up, and `TRAVELLA_CHECKOUT_QUOTES` staying off
 * by default is what stops that nine seconds being paid per cold basket.
 */
const QUOTE_DEADLINE_MS: Record<ProviderId, number> = {
  fez: 4_000,
  terminal: 4_000,
  travella: 9_000,
  gigl: 10_000,
};

class QuoteTimeout extends Error {
  constructor(budgetMs: number) {
    super(`no answer within ${budgetMs}ms`);
  }
}

/**
 * The option id a courier-priced delivery carries: the provider, then the
 * price it was quoted at, in minor units — `fez:400000`.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE AMOUNT IS IN THE ID BECAUSE THE CART STORES NOTHING ELSE, and the freeze
 * re-derives an option from its id (`priceCheckout`). A zone option can be
 * re-derived because its price sits in a table; a courier's cannot, so the id
 * carries it and the number the shopper agreed to is the number that is
 * charged — no second call to Fez at the payment step, and nothing to drift.
 * It is the same decision `putAddresses` already made about the zone: "stored,
 * not re-derived at freeze time. Deriving it twice is two chances to derive it
 * differently."
 *
 * **NEVER TRUST AN AMOUNT THAT ARRIVED OVER HTTP.** `setShipping` takes an
 * `optionId` from the request body, so a shopper could post `fez:1`. It
 * therefore reads only the PREFIX off what it is given, quotes for itself, and
 * writes its own id. Nothing downstream parses an id the server did not write.
 * ═══════════════════════════════════════════════════════════════════════════
 */
export { isCourierOptionId };

/** The amount in a server-written courier option id, or `null` for any other id. */
export function amountFromCourierOptionId(optionId: string): number | null {
  return parseCourierOption(optionId)?.amountMinor ?? null;
}

/** Up to the next whole ₦1,000. Already-round amounts are left alone. */
export function roundUp(amountMinor: number, to = ROUND_UP_TO_MINOR): number {
  return Math.ceil(amountMinor / to) * to;
}

type RateLine = Pick<CartLine, 'id' | 'variantId' | 'qty'>;

/**
 * Grams for the whole basket, with `DEFAULT_ITEM_GRAMS` standing in for every
 * unit the catalogue cannot weigh. The box itself is added once.
 */
export function basketGrams(
  lines: readonly RateLine[],
  weights: Map<string, number | null>,
  packagingKg: number,
): number {
  const goods = lines.reduce((sum, line) => {
    const known = weights.get(line.variantId);
    return sum + (known == null ? DEFAULT_ITEM_GRAMS : known) * line.qty;
  }, 0);
  return goods + Math.round(packagingKg * 1000);
}

/** One courier company's price, rounded up. */
export interface CourierPrice {
  carrier: string | null;
  amountMinor: number;
  eta?: string;
  description?: string;
}

type Answer = CourierPrice[] | { refused: { code: string; message: string } } | null;

const cache = new Map<string, { prices: CourierPrice[]; at: number }>();

/** How long shoppers wait when several couriers are asked at once. */
const CHOICE_DEADLINE_MS = 8_000;
const MAX_CHOICES = 8;

/**
 * The courier's price for this basket to this address, rounded up — or `null`
 * to mean "price it by hand", which is every failure this can have.
 *
 * `taxable` IS THE ZONE'S ANSWER, NOT THE COURIER'S. Whether delivery is taxed
 * is a fact about the jurisdiction, and the zone rows already carry it; a
 * courier knows what it charges and nothing about VAT.
 */
/**
 * THREE ANSWERS, NOT TWO, and the third is what this file gained when it
 * learned to ship abroad.
 *
 *   `quoted`  - the courier priced it.
 *   `null`    - NO OPINION: no courier, none configured, a refusal, a timeout.
 *               The hand-set zone and district rates answer, as they always did.
 *   `refused` - the courier has SAID IT WILL NOT CARRY THIS. Too heavy for any
 *               bracket it publishes, or a country it does not serve.
 *
 * THE LAST TWO MUST NOT BE COLLAPSED. Falling back to a flat rate on a refusal
 * would sell a delivery the courier has already declined - the shop takes the
 * money and then finds it has no way to send the parcel. `null` means "we could
 * not ask"; `refused` means "we asked, and the answer was no".
 */
export type CourierOutcome =
  | { kind: 'quoted'; options: ShippingQuote[] }
  | { kind: 'refused'; code: string; message: string }
  | null;

interface RateRequest {
  lines: readonly RateLine[];
  address: AddressSnapshot;
  currency: string;
  taxable: boolean;
  /**
   * TITLE, SKU, PRICE AND WEIGHT PER LINE, all four of which a courier
   * wants and none of which Cart owns. Terminal refuses a parcel whose
   * items have no description or no value (both measured against its
   * sandbox, 2026-09-09); Fez reads only the weight. Asking Catalog once
   * per line is what `priceCheckout` already does a few lines further on.
   */
  catalog: CatalogPort;
}

/** The couriers a shopper may be quoted, in the order the shop lists them. */
export function checkoutCouriers(settings: LogisticsSettings): ProviderId[] {
  const wanted = settings.courierChoice
    ? PROVIDER_IDS.filter((id) => settings.choiceCouriers === null || settings.choiceCouriers.includes(id))
    : settings.provider === 'manual' ? [] : [settings.provider];
  return wanted.filter((id) => canQuote(settings, id));
}

export function canQuote(settings: LogisticsSettings, id: ProviderId): boolean {
  if (!isOffered(id) || resolveLogisticsDeps().providerFor(id) === null || !checkoutPricingAllowed(id)) return false;
  return !NEEDS_SHIP_FROM[id] || shipFromMissing(settings.shipFrom).length === 0;
}

/** Whole kilos, the weight a price is kept against. */
export function billedKg(lines: readonly RateLine[], weights: Map<string, number | null>, packagingKg: number): number {
  return Math.max(1, Math.ceil(basketGrams(lines, weights, packagingKg) / 1000));
}

/** What one courier charges to carry these lines. `null` means it could not be asked. */
export async function askCourier(
  db: Db,
  settings: LogisticsSettings,
  provider: ProviderId,
  a: RateRequest,
  fresh = false,
): Promise<Answer> {
  const adapter = resolveLogisticsDeps().providerFor(provider);
  if (!adapter) return null;
  try {
    const quotes = await Promise.all(
      a.lines.map((line) => a.catalog.quote(db, line.variantId).then((q) => ({ line, q }))),
    );
    const weights = new Map(quotes.map(({ line, q }) => [line.variantId, q?.shippingWeightGrams ?? null]));
    const kg = billedKg(a.lines, weights, settings.packaging.weightKg);

    if (a.address.countryCode.trim().toUpperCase() !== HOME_COUNTRY) {
      return await exportPrice(db, provider, adapter, a, kg, settings.shipFrom?.region ?? null);
    }

    const region = a.address.region ?? a.address.city;
    const local = PRICES_BY_DISTANCE[provider] && fezStateName(region) === fezStateName(settings.shipFrom?.region ?? '');
    const street = local ? `:${a.address.line1}:${a.address.city}`.toLowerCase() : '';
    const key = `${provider}:${region.toLowerCase()}${street}:${kg}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (!fresh && hit && now - hit.at < CACHE_TTL_MS) return hit.prices;

    /* A LINE THE CATALOGUE CANNOT WEIGH IS SENT AS 1 KG, not dropped and not
       zero: a parcel priced light is a parcel the shop pays the difference on. */
    const items: ParcelLine[] = quotes.map(({ line, q }) => ({
      orderLineId: line.id,
      variantId: line.variantId,
      title: q?.title || 'Item',
      sku: q?.sku || line.variantId,
      qty: line.qty,
      unitMinor: q?.price.amount ?? 0,
      weightGrams: q?.shippingWeightGrams ?? DEFAULT_ITEM_GRAMS,
    }));
    const input: ParcelInput = {
      fulfillmentId: 'quote',
      orderNumber: 'quote',
      to: {
        name: a.address.name,
        phone: a.address.phone,
        email: null,
        line1: a.address.line1,
        line2: a.address.line2,
        city: a.address.city,
        region: a.address.region ?? '',
        postalCode: a.address.postalCode,
        countryCode: a.address.countryCode,
        routingCity: a.address.routingCity ?? null,
      },
      from: settings.shipFrom,
      items,
      valueMinor: declaredValueMinor(items),
      packaging: settings.packaging,
      packagingRef: settings.terminalPackagingId,
    };

    const budget = settings.courierChoice ? Math.min(QUOTE_DEADLINE_MS[provider], CHOICE_DEADLINE_MS) : QUOTE_DEADLINE_MS[provider];
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      adapter.quote(input),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new QuoteTimeout(budget)), budget);
      }),
    ]).finally(() => clearTimeout(deadline));

    /* The cheapest is picked on the courier's own price, before rounding. */
    const best = new Map<string, CourierPrice>();
    for (const o of [...result.options].sort((x, y) => x.amountMinor - y.amountMinor)) {
      if (best.has(o.carrier)) continue;
      best.set(o.carrier, { carrier: o.carrier, amountMinor: roundUp(o.amountMinor), ...(o.eta ? { eta: o.eta } : {}) });
    }
    const prices = [...best.values()];
    if (prices.length === 0) return null;
    cache.set(key, { prices, at: now });
    return prices;
  } catch (err) {
    console.warn(
      `[courier-rates] ${provider} did not quote; falling back to the hand-set rate:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/** Terminal carries for many companies, so a shopper picks the company. The others are one company each. */
const CARRIES_FOR_MANY: Record<ProviderId, boolean> = { fez: false, terminal: true, travella: false, gigl: false };

export async function courierShippingOptions(
  db: Db,
  a: RateRequest & {
    /** Ask only this courier, for a shopper who has already picked it. */
    only?: ProviderId;
  },
): Promise<CourierOutcome> {
  if (a.lines.length === 0) return null;

  let settings: LogisticsSettings;
  try {
    settings = await getLogisticsSettings(db);
  } catch {
    return null;
  }
  const couriers = checkoutCouriers(settings).filter((id) => a.only === undefined || id === a.only);
  const answers = await Promise.all(
    couriers.map(async (provider) => ({ provider, answer: await askCourier(db, settings, provider, a) })),
  );

  const options = answers.flatMap(({ provider, answer }) =>
    !Array.isArray(answer)
      ? []
      : (settings.courierChoice ? answer : answer.slice(0, 1)).map((price) =>
          toQuote(
            provider,
            { ...price, carrier: settings.courierChoice && CARRIES_FOR_MANY[provider] ? price.carrier : null },
            a.currency,
            a.taxable,
          ),
        ),
  );
  if (options.length > 0) {
    options.sort((x, y) => x.amount.amount - y.amount.amount);
    const seen = new Set<string>();
    return {
      kind: 'quoted',
      options: options
        .filter((o) => !seen.has(o.label.toLowerCase()) && seen.add(o.label.toLowerCase()))
        .slice(0, MAX_CHOICES),
    };
  }
  for (const { answer } of answers) {
    if (answer && !Array.isArray(answer)) return { kind: 'refused', ...answer.refused };
  }
  return null;
}

/**
 * THE ESTIMATE IS ITS OWN FIELD AND NOT PART OF THE LABEL, so a storefront can
 * style it apart from the courier's name — and so nothing has to parse a
 * display string to get at it. It was glued into the label first; a label that
 * two different reads of the same option word differently is a label somebody
 * eventually writes a regex against.
 */
function toQuote(
  provider: ProviderId,
  price: CourierPrice,
  currency: string,
  taxable: boolean,
): ShippingQuote {
  const id = courierOptionId({ provider, amountMinor: price.amountMinor, carrier: price.carrier });
  return {
    id,
    label: courierLabel(id),
    amount: money(price.amountMinor, currency),
    taxable,
    description: price.description ?? DOOR_DESCRIPTION,
    ...(price.eta ? { eta: price.eta } : {}),
  };
}

/** The country the shop itself operates in. Everything else is an export. */
const HOME_COUNTRY = 'NG';

/**
 * What the ordinary courier option actually is, said plainly.
 *
 * IT IS DOOR DELIVERY, and that is a fact about the request rather than a
 * hope: the domestic cost call carries a `locker` flag that defaults to
 * false, and we never set it. When locker collection becomes a second option
 * this sentence is what tells the two apart on the screen.
 */
const DOOR_DESCRIPTION = 'A rider brings it to the address you gave.';

/**
 * A PARCEL LEAVING THE COUNTRY, priced against the courier's export catalogue.
 *
 * REFUSES RATHER THAN FALLING BACK when the courier publishes no row that
 * fits. A basket heavier than every bracket is one the courier has already
 * declined, and quoting the shop's flat international rate over that would
 * sell a delivery nobody can perform. `null` is kept for "we could not ask"
 * alone - an empty cache, or a courier with no international arm.
 */
async function exportPrice(
  db: Db,
  provider: ProviderId,
  adapter: LogisticsProvider,
  a: { address: AddressSnapshot },
  kg: number,
  pickUpState: string | null,
): Promise<Answer> {
  if (!adapter.exports) return null;
  const cached = await readExports(db, provider);
  if (cached === null || cached.destinations.length === 0) return null;

  const match = matchExport(cached, a.address.countryCode, kg);
  if (!match.ok) {
    if (match.reason === 'not_carried') {
      return { refused: { code: 'country_not_carried', message: `${COURIER_LABEL[provider]} doesn't deliver to this country yet.` } };
    }
    return {
      refused: {
        code: 'too_heavy',
        message: match.maxKg === null
          ? 'This order is too heavy to send abroad. Try ordering fewer items, or get in touch.'
          : `We can only send up to ${match.maxKg} kg to this country. Try ordering fewer items, or get in touch.`,
      },
    };
  }

  const key = `${provider}:export:${match.destination.id}:${match.weight.id}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.prices;
  const priced = await adapter.exports.quote({
    destinationId: match.destination.id,
    weightId: match.weight.id,
    pickUpState,
  });
  const prices = [{
    carrier: null,
    amountMinor: roundUp(priced.amountMinor),
    description: `Sent out of Nigeria to ${match.destination.place}.`,
  }];
  cache.set(key, { prices, at: now });
  return prices;
}

/** What the shopper sees. Not `PROVIDER_LABEL` from the admin: that file is UI. */
const COURIER_LABEL: Record<ProviderId, string> = {
  fez: 'Fez Delivery',
  terminal: 'Courier delivery',
  /* Generic on purpose, like Terminal's. The admin screen can name the brand —
     it is an operator reading a configuration — but a shopper at a checkout
     does not gain anything from knowing which of two unnamed riders is
     coming, and a name they cannot verify is a promise about a stranger. */
  travella: 'Courier delivery',
  gigl: 'GIG Logistics',
};

/**
 * MAY THIS COURIER BE QUOTED WHILE A SHOPPER WAITS?
 *
 * `QUOTE_IS_CHARGED` is the money fact, and for Fez and Terminal it is enough:
 * both answer for free, so asking is a rounding decision rather than a purchase.
 * Travella debits ₦100 for a quote that SUCCEEDS — measured 2026-12-17 as an
 * `api_price_check` line in its own wallet ledger — so on a public checkout a
 * quote is money spent on something the shopper never agreed to buy, repeated on
 * every cold cache and every new state. That deserves an explicit switch.
 *
 * THE MAP IS `Record<ProviderId, …>` rather than an `if (provider ===
 * 'travella')` so a fourth courier that also charges has to be classified here
 * before it can price a checkout.
 *
 * READS `logisticsEnv()` DIRECTLY, the same way `deps.ts#providerFor` does —
 * there is no env seam to inject, and a suite that registers a fake Travella
 * adapter must also set `TRAVELLA_CHECKOUT_QUOTES=1` and call
 * `resetLogisticsEnv()` or this gate closes before the fake is ever asked.
 */
const CHECKOUT_OPT_IN: Record<ProviderId, (env: LogisticsEnv) => boolean> = {
  fez: () => true,
  terminal: () => true,
  travella: (env) => env.travella?.checkoutQuotes === true,
  gigl: () => true,
};

/** Said once per process: an off switch that never mentions itself is how a
 *  courier that prices nothing reads like a courier that is broken. */
const announced = new Set<ProviderId>();

function checkoutPricingAllowed(provider: ProviderId): boolean {
  if (!QUOTE_IS_CHARGED[provider]) return true;
  if (CHECKOUT_OPT_IN[provider](logisticsEnv())) return true;
  if (!announced.has(provider)) {
    announced.add(provider);
    console.warn(
      `[courier-rates] ${provider} charges for a quote, so checkout pricing is off until ` +
        `TRAVELLA_CHECKOUT_QUOTES is set; shoppers get the hand-set rate.`,
    );
  }
  return false;
}

/** Clears the memo. For a settings change that should take effect at once. */
export function resetCourierRateCache(): void {
  cache.clear();
}

/** The shopper-facing name behind a stored courier option id. */
export function courierLabel(optionId: string): string {
  const option = parseCourierOption(optionId);
  return option?.carrier ?? COURIER_LABEL[option?.provider ?? 'terminal'];
}
