export type ProviderId = 'fez' | 'terminal' | 'travella' | 'gigl';

/**
 * THE SAME UNION AS A TUPLE, because `zod` needs literals it can hold and a
 * `Record<ProviderId, …>` cannot give it any.
 *
 * The assertion below is what keeps the two in step in BOTH directions, and it is
 * here rather than at each `z.enum` call site so a courier cannot be added to the
 * type and left out of the API. `routes.ts` and `webhooks.ts` used to hand-write
 * `['fez', 'terminal']` twice each; a third courier would have passed typecheck,
 * been offered by the settings screen, and been refused by the schema on save.
 *
 * A missing name makes `_PROVIDERS_ARE_THE_UNION` resolve to `never` and the
 * `= true` below stops compiling. An extra one fails where the tuple is used as
 * `readonly ProviderId[]`.
 */
export const PROVIDER_IDS = ['fez', 'terminal', 'travella', 'gigl'] as const;
/**
 * The couriers the shop offers. To bring one back, uncomment its line.
 * A parcel already booked with a commented-out courier keeps being tracked.
 */
export const OFFERED_PROVIDER_IDS = [
  // 'fez',
  // 'terminal',
  'travella',
  'gigl',
] as const satisfies readonly ProviderId[];
export const isOffered = (id: string): boolean => (OFFERED_PROVIDER_IDS as readonly string[]).includes(id);
export const SETTINGS_PROVIDER_IDS = ['manual', ...PROVIDER_IDS] as const;

/**
 * Mutual assignability: the two unions must name exactly each other.
 *
 * Exported because Orders keeps its OWN copy of the courier union
 * (`orders/repo/fulfillments.ts#CourierProvider`) and cannot import this one —
 * `logistics/service.ts` already imports Orders, so the reverse would be a cycle
 * and a layering inversion. A copy needs a checker, and this is the checker.
 */
export type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/** Every courier, plus `manual` for a shop that ships by hand. */
export type SettingsProvider = (typeof SETTINGS_PROVIDER_IDS)[number];

const _PROVIDERS_ARE_THE_UNION: SameUnion<ProviderId, (typeof PROVIDER_IDS)[number]> = true;
void _PROVIDERS_ARE_THE_UNION;
export type CourierState =
  | 'draft' | 'booked' | 'picked_up' | 'in_transit' | 'delivered'
  | 'returned' | 'cancelled' | 'failed' | 'unknown';

/**
 * WHICH OF THE THREE QUESTIONS EACH COURIER ANSWERS, as a map rather than a
 * ternary — and the shape is the point, not the content.
 *
 * Every one of these used to be spelled `provider === 'x' ? a : b`. A union of
 * two makes that look exhaustive when it is not: a THIRD courier lands in the
 * `: b` arm and silently inherits the second courier's behaviour. Travella is
 * where that would have been found — `status.ts` mistranslating its statuses,
 * `deps.ts` building it from `TERMINAL_SECRET_KEY`, the health route judging it
 * by the same variable. A `Record<ProviderId, …>` cannot be silently incomplete:
 * `tsc` refuses it until the new courier is classified, which is the only
 * honest moment to decide.
 */

/**
 * Does this courier price PER KILOGRAMME, so that a line with no weight is a
 * price built on a guess rather than a rounding difference?
 *
 * Fez bands 0–5 kg into one price, so a missing weight there is a warning.
 * Terminal prices per item by weight, and Travella multiplies `unitWeightKg` by
 * `quantity` — worse, measured 2026-12-17: omit both weight fields and Travella
 * answers 201 having quietly priced the parcel at `weightKg: 1`. So both of
 * those refuse before the courier is called.
 */
export const PRICES_BY_WEIGHT: Record<ProviderId, boolean> = {
  fez: false, terminal: true, travella: true, gigl: true,
};

/**
 * Does a booking CONVERT something the courier kept from the quote?
 *
 * Terminal quotes against a draft shipment and books a rate off it; Travella
 * quotes into a `QTE-…` that expires in 24 h and converts it into a package.
 * For both, the `quoteRef` the client sends back must be the one this parcel
 * holds, or the booking is a price nobody agreed to. Fez prices a state and a
 * weight and holds nothing, so a Fez quote leaves the row untouched.
 */
export const BOOKS_FROM_QUOTE: Record<ProviderId, boolean> = {
  fez: false, terminal: true, travella: true, gigl: false,
};

/**
 * Does asking for a price COST, whether or not anyone books it?
 *
 * Fez and Terminal answer for free, so a booking path may re-quote to learn the
 * amount it is about to pay. Travella debits ₦100 per successful quote — measured
 * as an `api_price_check` debit in its own wallet ledger — so a second quote is
 * a second invoice, and a shopper path that re-asks on every page load is a
 * spend event. `courier-rates.ts` and `service.ts#bookParcel` both read this.
 */
export const QUOTE_IS_CHARGED: Record<ProviderId, boolean> = {
  fez: false, terminal: false, travella: true, gigl: false,
};

/** Does the price change with the street, inside one state? GIGL quoted ₦2,471 to ₦11,797 within Abuja. */
export const PRICES_BY_DISTANCE: Record<ProviderId, boolean> = {
  fez: false, terminal: false, travella: false, gigl: true,
};

/**
 * Does this courier quote FROM the ship-from address we send it?
 *
 * Fez collects from an address held in its own portal, so it can be switched on
 * before ours is filled in. Terminal refuses the shipment without one and
 * Travella needs the pickup fields in the quote body — its saved pickup profile
 * is empty and cannot be set with an API key — so for both, an incomplete
 * address is knowable here and worth saying so before a round trip.
 */
export const NEEDS_SHIP_FROM: Record<ProviderId, boolean> = {
  fez: false, terminal: true, travella: true, gigl: true,
};

/**
 * Does a booking need a SECOND quote, because the courier tells us the price
 * only when we ask for it?
 *
 * Fez's booking answer carries no amount at all, and a parcel with no
 * `provider_cost_minor` is a shipping bill nobody can reconcile — so it is
 * quoted again on the way in. Terminal must not be: a second quote mints a
 * second draft. Travella must NOT be either, and for a harder reason than
 * Terminal's tidiness — `QUOTE_IS_CHARGED` says a quote is a ₦100 debit, so a
 * re-quote on the booking path is paying twice for one parcel.
 *
 * ITS OWN MAP RATHER THAN `!BOOKS_FROM_QUOTE`, because those two facts agree by
 * luck today and mean different things: a courier can hold a quote it refuses to
 * re-ask for, and the day one arrives a derived boolean would quietly book it at
 * a price nobody checked.
 */
export const REQUOTES_AT_BOOK: Record<ProviderId, boolean> = {
  fez: true, terminal: false, travella: false, gigl: false,
};

/** Couriers that take a cancellation after collection. */
export const CANCELS_IN_TRANSIT: Record<ProviderId, boolean> = {
  fez: false, terminal: false, travella: true, gigl: false,
};

/** Couriers that refuse a city missing from their list. The others only suggest cities. */
export const ENFORCES_CITIES: Record<ProviderId, boolean> = {
  fez: false, terminal: true, travella: false, gigl: false,
};

export interface ShipFrom {
  name: string; phone: string; email?: string; line1: string; line2?: string;
  city: string; region: string; postalCode: string; countryCode: 'NG';
}
export interface Packaging { name: string; lengthCm: number; widthCm: number; heightCm: number; weightKg: number }

export interface ParcelLine {
  orderLineId: string; variantId: string; title: string; sku: string; qty: number; unitMinor: number; weightGrams: number | null;
}
export interface ParcelInput {
  fulfillmentId: string;
  orderNumber: string;
  /**
   * `routingCity` is the delivery zone the shopper picked from the ACTIVE
   * courier's own list (migration 1020) — a routing value, not a description of
   * where they live. Each adapter decides for itself whether to use it:
   * Terminal validates cities and prefers it, Fez validates none and ignores
   * it. `null` for every order placed before 1020.
   */
  to: { name: string; phone: string | null; email: string | null; line1: string; line2: string | null; city: string; region: string; postalCode: string | null; countryCode: string; routingCity: string | null };
  from: ShipFrom | null;
  items: ParcelLine[];
  valueMinor: number;
  packaging: Packaging;
  /** Terminal's cached packaging id, if one was created before. */
  packagingRef: string | null;
}

export interface QuoteOption { id: string; carrier: string; label: string; amountMinor: number; currency: 'NGN'; eta?: string; pickupEta?: string }
export interface QuoteResult {
  /** Terminal's draft shipment id; null for Fez. */
  providerRef: string | null;
  options: QuoteOption[];
  weightKg: number;
  note: string | null;
  /** A packaging record the adapter created during this quote, to be cached by the caller. */
  packagingRef?: string;
}
export interface BookingResult {
  providerRef: string; carrier: string; trackingNumber: string; trackingUrl: string | null; labelUrl: string | null;
  costMinor: number | null; rawStatus: string; state: CourierState;
}
export interface TrackResult {
  rawStatus: string; state: CourierState; description: string | null;
  trackingNumber?: string | null; trackingUrl?: string | null; labelUrl?: string | null; carrier?: string | null;
  /** What the parcel cost after a refund. Only sent once the courier has refunded something. */
  costMinor?: number;
}
/** Nothing returned means cancelled. `requested` means the courier has yet to decide. */
export interface CancelResult { requested: boolean; rawStatus: string; costMinor?: number; refundedMinor: number | null }
export interface WebhookEvent extends TrackResult { providerRef: string }

/** One half of a `provider_simulate`: what the courier said, without a throw. */
export interface SimulateLeg { ok: boolean; message: string | null }

/**
 * What asking a courier to send us a webhook actually produced. **Both halves
 * are reported and NEITHER throws**: Terminal's `POST /webhooks/simulate`
 * answers "queued" and then delivers nothing, while its own
 * `GET /webhooks/deliveries` answers an error — and that pair IS the finding.
 * An exception would collapse the two into one failure and lose the evidence.
 */
export interface ProviderSimulateOutcome {
  simulate: SimulateLeg;
  /** `count` is `null` when the courier answered but we could not tell how many. */
  deliveries: SimulateLeg & { count: number | null };
}

/**
 * WHAT AN OWNER CAN ASK A COURIER FROM THE ADMIN, rather than from a throwaway
 * script. Optional on `LogisticsProvider` so a fake in a suite that has no
 * business with diagnostics stays a valid provider; both real adapters
 * implement it.
 *
 * DELIBERATELY NARROW. This is not a second courier API — it is the two calls
 * `diagnostics.ts` cannot make for itself because they need the adapter's own
 * client, credentials and base URL. Quoting is not here: that is the ordinary
 * `quote()` against a synthetic parcel, which is the point.
 */
export interface ProviderDiagnostics {
  /** Sandbox or live, from the base URL this adapter was built with — known whether or not a call succeeds. */
  readonly environment: 'sandbox' | 'live';
  /**
   * The cheapest authenticated call that proves the credentials work.
   * Resolves with a SMALL, SECRET-FREE summary of what the courier answered;
   * throws a `LogisticsError` when it refuses.
   */
  ping(): Promise<Record<string, unknown>>;
  /** Terminal only. Ask the courier to send one itself, then read its delivery log. */
  simulateWebhook?(shipmentId: string): Promise<ProviderSimulateOutcome>;
}

/** One entry in a courier's list of regions. `code` is the courier's OWN state
 *  code — the value it wants sent back, not a display name — and `null` where a
 *  courier publishes a name and nothing to send back with it. */
export interface PlaceRegion {
  name: string;
  code: string | null;
}

/** A place inside a region. A NAME AND NOTHING ELSE: this is the string the
 *  courier validates against, and anything more would be a second copy of
 *  somebody else's list to keep in step. */
export interface PlaceCity {
  name: string;
}

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * SHIPPING OUT OF THE COUNTRY, which for Fez is a SEPARATE API and not a
 * parameter on the domestic one.
 *
 * The domestic quote takes a Nigerian state name; hand it "Greater Accra" and
 * Fez answers "The selected state is invalid" (measured on production
 * 2026-09-09). Exports go through `/orders/export-locations` and
 * `/orders/export-price` instead, and address a destination by an INTEGER ID
 * of Fez's own rather than by a country code.
 *
 * A ROW IS A COUNTRY *AND* A WEIGHT BRACKET, not a country. Fez publishes
 * names like "Ghana(0-2kg)", so heavier parcels to the same country are
 * DIFFERENT ROWS WITH DIFFERENT IDS. That is why `maxKg` lives on the
 * destination and not only on the weight list, and why picking a destination
 * means picking a bracket at the same time.
 *
 * OPTIONAL ON `LogisticsProvider`, so a courier with no international arm is
 * still a valid provider rather than one that throws when asked.
 * ═══════════════════════════════════════════════════════════════════════════
 */
export interface ExportDestination {
  /** The courier's own id, sent back verbatim when quoting. */
  id: number;
  /** Exactly as the courier published it — "Ghana(0-2kg)". Kept for display and for support conversations. */
  name: string;
  /** The country part, with any weight bracket stripped — "Ghana". */
  place: string;
  /** ISO-3166-1 alpha-2 codes this row can carry. Empty when we cannot map the
   *  name, which is honest: an unmapped row is offered to nobody rather than
   *  guessed at. More than one for a row naming a REGION rather than a country
   *  ("Europe"), which is not a country and cannot be one code. */
  countryCodes: string[];
  /** Bracket floor/ceiling in kg, parsed off the name. Both null when the
   *  courier published no bracket for this row. */
  minKg: number | null;
  maxKg: number | null;
}

/** One entry from the courier's own weight list. `"0 - 2"` is a RANGE — 2 kg is
 *  the bracket's ceiling, not a floor. */
export interface ExportWeight {
  id: number;
  name: string;
  minKg: number | null;
  maxKg: number | null;
}

export interface ExportCatalogue {
  destinations: ExportDestination[];
  weights: ExportWeight[];
}

export interface ProviderExports {
  /** Everywhere this courier will carry to, and the brackets it sells. */
  catalogue(): Promise<ExportCatalogue>;
  /** What one bracket to one destination costs. Minor units, like every price here. */
  quote(a: {
    destinationId: number;
    weightId: number;
    /** Omitted lets the courier assume the business address. */
    pickUpState: string | null;
  }): Promise<{ amountMinor: number }>;
}

export interface PlaceList {
  regions: PlaceRegion[];
  /**
   * Keyed by `PlaceRegion.code`, and `null` FOR A COURIER THAT ENFORCES NO CITY
   * LIST. `null` and `{}` are not the same answer: the first says a shopper may
   * type whatever they like, the second says every region's list is empty and
   * nothing is acceptable. Fez is the first; Terminal is never either.
   */
  cities: Record<string, PlaceCity[]> | null;
}

/**
 * WHICH PLACES A COURIER WILL ACTUALLY ACCEPT.
 *
 * OPTIONAL ON `LogisticsProvider`, so a courier that publishes no list simply
 * omits it — `manual` has no adapter at all, and a future courier that
 * validates nothing should not have to invent an empty implementation. The
 * absence IS the answer, and `places.ts` reports it as `places_unsupported`
 * rather than as a failure.
 *
 * ⚠️  NEVER CALLED ON A REQUEST PATH. Terminal's list costs one call for the
 *     regions and one per region for their cities — 37 for Nigeria. This is an
 *     admin pressing a button; the result is cached in `shop_logistics_places`
 *     and everything else reads the cache.
 */
export interface ProviderPlaces {
  /** ISO-3166 alpha-2, upper-case. Throws a `LogisticsError` when the courier
   *  refuses — including for a country it does not serve. */
  list(country: string): Promise<PlaceList>;
}

export interface LogisticsProvider {
  readonly id: ProviderId;
  readonly label: string;
  quote(input: ParcelInput): Promise<QuoteResult>;
  book(input: ParcelInput, optionId: string, quoteRef: string | null, chosen: QuoteOption | null): Promise<BookingResult>;
  track(providerRef: string): Promise<TrackResult>;
  cancel(providerRef: string, reason: string): Promise<CancelResult | void>;
  registerWebhook(url: string): Promise<void>;
  /** Verify the signature and parse the body. Throws LogisticsError('bad_signature') when it does not verify. */
  parseWebhook(rawBody: Uint8Array, headers: Headers, now: number): WebhookEvent | null;
  /** The owner's test bench. Absent on a provider that has none — see `ProviderDiagnostics`. */
  readonly diagnostics?: ProviderDiagnostics;
  /** The courier's own place lists. Absent on a courier that publishes none —
   *  see `ProviderPlaces`. */
  readonly places?: ProviderPlaces;
  /** The courier's own parcel lockers. Absent on a courier that runs none —
   *  see `ProviderLockers`. */
  readonly lockers?: ProviderLockers;
  /** Shipping out of the country. Absent on a courier with no international
   *  arm — see `ProviderExports`. */
  readonly exports?: ProviderExports;
}

/**
 * ONE PARCEL LOCKER: a place a shopper collects from instead of receiving at
 * an address.
 *
 * `address` IS FREE TEXT THE COURIER WROTE, not a structured address, because
 * that is all Fez publishes (`lockerAddress`, one string). It is for a shopper
 * to read on a screen; nothing routes on it. `id` is what routes — it goes
 * back on the order as `lockerID`.
 */
export interface Locker {
  id: string;
  address: string;
}

/**
 * A STATE'S LOCKERS, WITH THE TWO LIMITS THAT DECIDE WHETHER A GIVEN CART MAY
 * USE ONE AT ALL.
 *
 * The caps are per-locker-network rather than per-locker — Fez publishes
 * `maxWeight` and `maxValueOfItem` once, beside the array, not on each entry —
 * so they are held here rather than on `Locker`. A cart heavier than
 * `maxWeightKg` or worth more than `maxValueMinor` cannot be delivered to ANY
 * locker in that state, and offering the choice anyway earns a refusal at
 * booking time, long after the shopper has committed to it.
 *
 * `null` on either cap means the courier published no limit, which is NOT the
 * same as a limit of zero: it means do not filter on that axis.
 */
export interface LockerList {
  lockers: Locker[];
  maxWeightKg: number | null;
  maxValueMinor: number | null;
}

/**
 * WHERE A COURIER WILL HOLD A PARCEL FOR COLLECTION.
 *
 * OPTIONAL ON `LogisticsProvider`, exactly as `ProviderPlaces` is: Terminal
 * runs no locker network and `manual` has no adapter, so the absence IS the
 * answer rather than a failure to report.
 *
 * ⚠️  ONE CALL PER STATE, AND NEVER ON A REQUEST PATH FOR ALL OF THEM. Fez
 *     keys this by state (`GET /Lockers/{state}`), so a whole-country list is
 *     37 round trips — the same arithmetic that put `ProviderPlaces` behind an
 *     admin button and a cache. A single state, asked because a shopper just
 *     picked that state, is one call and is fine.
 */
export interface ProviderLockers {
  /** The courier's own state name — what `PlaceRegion.name` carries, which for
   *  Fez means `FCT` and not `Abuja`. Throws a `LogisticsError` when the
   *  courier refuses; an unknown state is an EMPTY list, not a throw. */
  list(state: string): Promise<LockerList>;
}

export type LogisticsErrorCode =
  | 'not_configured' | 'provider_rejected' | 'provider_unavailable' | 'bad_response' | 'bad_signature' | 'address_incomplete'
  /**
   * THE COURIER DOES NOT DO THIS AT ALL, as opposed to refusing it for this
   * parcel (`provider_rejected`) or being unreachable (`provider_unavailable`).
   *
   * It exists because Travella publishes NO CANCEL ENDPOINT — measured
   * 2026-12-17 against every plausible route: `POST`/`PATCH /packages/{id}/cancel`
   * are 404, `DELETE /packages/{id}` is 405 allowing only `GET, HEAD`, and
   * `GET /profile`'s `allowedEndpoints` list names no cancel route either.
   * Mapping that onto `provider_rejected` would tell an operator Travella had
   * said no to this parcel, when the truth is that nobody can un-book one
   * through the API and the fix is a phone call.
   *
   * ANSWERED 409 BY `routes.ts#providerFailure` — a verdict that cannot change
   * on a retry, which is what a 502 would invite.
   */
  | 'not_supported';

export class LogisticsError extends Error {
  readonly code: LogisticsErrorCode;
  readonly status: number | undefined;
  readonly detail: unknown;
  readonly meta: Record<string, unknown> | undefined;
  /**
   * A packaging record the adapter DID create before this call failed — the
   * same id `QuoteResult.packagingRef` carries on the way out, taking the same
   * way out when there is no result to carry it.
   *
   * Terminal's `quote` creates a packaging record and only then asks for a
   * shipment and its rates. A failure after that point used to lose the id
   * completely: not returned, not thrown, never cached, so the next attempt
   * minted another and every failed quote leaked one record at Terminal.
   *
   * THE ONE FIELD HERE THAT IS NOT `readonly`, deliberately. `code`, `status`
   * and `detail` are the classification, fixed the moment the failure is
   * described. This is a receipt: what the call left behind, attached on the
   * way out by the frame that knows a record was created, without restating
   * — or losing the stack of — a failure something below already classified.
   */
  packagingRef: string | undefined;
  constructor(
    code: LogisticsErrorCode,
    message: string,
    opts: { status?: number; detail?: unknown; packagingRef?: string; meta?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'LogisticsError';
    this.code = code;
    this.status = opts.status;
    this.detail = opts.detail;
    this.meta = opts.meta;
    this.packagingRef = opts.packagingRef;
  }
}

export const PROVIDER_LABEL: Record<ProviderId | 'manual', string> = {
  manual: 'By hand', fez: 'Fez Delivery', terminal: 'Terminal Africa', travella: 'Travella', gigl: 'GIG Logistics',
};
