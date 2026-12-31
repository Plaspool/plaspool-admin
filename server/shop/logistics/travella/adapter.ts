import type { TravellaEnv } from '../config';
import { FCT, oneLine, toE164 } from '../address';
import {
  LogisticsError,
  QUOTE_IS_CHARGED,
  type CancelResult,
  type PlaceList,
  type BookingResult,
  type LogisticsProvider,
  type ParcelInput,
  type ProviderDiagnostics,
  type QuoteOption,
  type QuoteResult,
  type TrackResult,
  type WebhookEvent,
} from '../port';
import { travellaState } from '../status';
import { terminalItemKg, totalGrams } from '../weights';
import { TravellaClient, type TravellaClientOptions } from './client';
import { TRAVELLA_EVENTS, verifyTravellaWebhook } from './webhook';

export const TRAVELLA_LABEL = 'Travella';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** A finite number, or a non-blank string that parses to one. `null` is the ABSENCE of a price, never zero. */
const toMinor = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

/** Travella prices in Naira on both modes and publishes no other currency; this only tolerates a response that omits the field. */
const currencyOf = (v: unknown): string => str(v) ?? 'NGN';

/** `refundedAmount` is null until Travella has sent money back. */
const refundOf = (data: Record<string, unknown>): { costMinor?: number; refundedMinor: number | null } => {
  const refundedMinor = toMinor(data.refundedAmount);
  const cost = toMinor(data.cost);
  return { refundedMinor, ...(refundedMinor !== null && cost !== null ? { costMinor: Math.max(0, cost - refundedMinor) } : {}) };
};

async function readLocations(client: TravellaClient): Promise<PlaceList> {
  const res = await client.call('GET', '/locations');
  const countries = Array.isArray(res.body.countries) ? res.body.countries.map(rec) : [];
  const states = countries.filter((c) => str(c.name)?.toLowerCase() === 'nigeria').flatMap((c) => (Array.isArray(c.states) ? c.states.map(rec) : []));
  const cities: Record<string, { name: string }[]> = {};
  for (const state of states) {
    const name = str(state.name);
    if (name) cities[name] = (Array.isArray(state.cities) ? state.cities : []).flatMap((c) => (str(c) ? [{ name: str(c)! }] : []));
  }
  if (Object.keys(cities).length === 0) throw new LogisticsError('bad_response', 'Travella returned no locations', { status: res.status });
  return { regions: Object.keys(cities).map((name) => ({ name, code: null })), cities };
}

/* Travella wants state names as it lists them, and the capital is the one state with several names. */
let capitalName: string | null = null;
async function capital(client: TravellaClient): Promise<string | null> {
  capitalName ??= await readLocations(client).then((l) => l.regions.find((x) => FCT.test(x.name))?.name ?? null, () => null);
  return capitalName;
}

/**
 * The pickup profile at Travella is EMPTY and cannot be filled with an API key
 * (`PATCH /pickup-info` is bearer-only, measured 2026-12-17), so every quote has
 * to carry the ship-from address itself. `ParcelInput.from` already holds it.
 */
function quoteBody(input: ParcelInput, capitalAs: string | null): Record<string, unknown> {
  const from = input.from;
  if (!from) throw new LogisticsError('address_incomplete', 'Travella needs a ship-from address', { detail: ['shipFrom'] });
  if (input.to.countryCode.toUpperCase() !== 'NG' || from.countryCode.toUpperCase() !== 'NG') {
    /* Measured: `deliveryCountry: "Ghana"` → 400 "The selected delivery country
       is invalid". Travella is NIGERIA ONLY, and saying so here costs nothing
       versus a round trip that earns a 400 the operator would read as an outage
       and retry. */
    throw new LogisticsError('address_incomplete', 'Travella only delivers within Nigeria', { detail: ['countryCode'] });
  }
  const toPhone = toE164(input.to.phone ?? '');
  if (!toPhone) throw new LogisticsError('address_incomplete', `Travella needs a phone number for ${input.to.name}`, { detail: ['phone'] });
  const fromPhone = toE164(from.phone);
  if (!fromPhone) throw new LogisticsError('address_incomplete', 'Travella needs a phone number for the ship-from address', { detail: ['shipFromPhone'] });

  const noWeight = input.items.find((i) => i.weightGrams == null);
  if (noWeight) throw new LogisticsError('address_incomplete', `${noWeight.title} has no weight`, { detail: ['weight'] });

  /* ONE LINE each, because Travella takes a single address string per side and
     has no line2. Their state validation is absent — "Atlantis" was accepted and
     priced (§3.9) — so `region` goes through as ours rather than through a
     courier-specific spelling, and `pricingSource: "fallback"` is the only
     answer they give to an unknown place. */
  const state = (region: string) => (capitalAs !== null && FCT.test(region.trim()) ? capitalAs : region);
  const quantity = input.items.reduce((sum, i) => sum + i.qty, 0);
  return {
    pickupAddress: oneLine(from),
    pickupCity: from.city,
    pickupState: state(from.region || from.city),
    pickupCountry: 'NG',
    pickupContactNumber: fromPhone,
    deliveryAddress: oneLine(input.to),
    deliveryCity: input.to.routingCity ?? input.to.city,
    deliveryState: state(input.to.region || input.to.city),
    deliveryCountry: 'NG',
    deliveryContactNumber: toPhone,
    packageDescription: `Order ${input.orderNumber}`,
    quantity: Math.max(1, quantity),
    /* ALWAYS an explicit weight. Measured §3.8: omit both weight fields and
       Travella answers 201 having priced the parcel at `weightKg: 1` — a silent
       one-kilogramme assumption, not a rejection. Per-item × quantity, which is
       the shape their `weightFee` is built from. */
    unitWeightKg: terminalItemKg(totalGrams(input.items) / Math.max(1, quantity)),
    /* Ours, not theirs: §3.3 says the 409 their docs promise for a duplicate
       reference is NOT enforced, so a retry after a lost response mints a second
       ₦100 quote unless we key it ourselves. */
    merchantReference: input.fulfillmentId,
  };
}

/**
 * The Travella adapter. THE ONLY FILE OUTSIDE `travella/` THAT SHOULD EVER SEE
 * `TravellaClient`, exactly as `terminal/adapter.ts` claims for its own client.
 *
 * TWO THINGS MAKE THIS COURIER DIFFERENT FROM THE OTHER TWO, and both are money:
 * asking for a price debits the wallet (`QUOTE_IS_CHARGED`, ₦100 a call), and
 * booking CONVERTS that paid-for quote rather than re-asking for it. So
 * `book()` never quotes — it spends the `QTE-…` the caller already holds, and a
 * quote that got lost on the way back is recovered by asking Travella what it
 * turned into instead of paying for another one.
 */
export function createTravellaProvider(env: TravellaEnv, opts: TravellaClientOptions = {}): LogisticsProvider {
  const client = new TravellaClient(env, opts);

  /** `test` | `live` as the API last said, falling back to the cautious answer. */
  const mode = (): 'sandbox' | 'live' => (client.mode === 'live' ? 'live' : 'sandbox');

  const checkpoint = (data: Record<string, unknown>) => {
    const list = Array.isArray(data.checkpoints) ? (data.checkpoints as Record<string, unknown>[]) : [];
    const last = list.at(-1);
    return last ? str(last.title) ?? str(last.description) ?? str(last.status) : null;
  };

  const packageRef = (data: Record<string, unknown>): string | null =>
    /* The CODE (`PKG-083`) is the reference we keep: it is what a status webhook
       carries as `packageCode`, it works on `GET /packages/{idOrCode}`, and it is
       the string a human can read to Travella support. The numeric id is the
       fallback, because §4.4's recovery path only yields an id. */
    str(data.packageCode) ?? (data.id != null ? String(data.id) : null);

  const diagnostics: ProviderDiagnostics = {
    /* NOT `environmentOf()`. One host serves both modes and the key carries no
       prefix (§4.1: `testApiKeyPrefix` is just the first 8 characters), so the
       only truthful source is the `mode` the API itself answers with. `sandbox`
       until something has answered — the fail-safe direction, since a wrong
       "sandbox" label only makes an operator more careful. */
    get environment() { return mode(); },

    /**
     * `GET /wallet` — free (measured: never debits), and it answers `mode`, the
     * balance and therefore the one number that decides whether a booking can
     * succeed at all. The balance is reported because Travella refuses a
     * conversion at 402 for a wallet we cannot see any other way.
     *
     * Both reads start together. Measured 2026-12-17: `/wallet` alone took 6.3 s
     * and `/webhook` 2.5 s, so run in series they overran the client's 10 s
     * budget from the edge and the health page reported a working courier as
     * `timed out`. `readWebhookConfig` swallows its own failure, so a slow or
     * refusing `/webhook` cannot take the wallet answer down with it.
     */
    async ping(): Promise<Record<string, unknown>> {
      const [res, webhook] = await Promise.all([client.call('GET', '/wallet'), readWebhookConfig(client)]);
      const wallet = rec(res.body.wallet);
      return {
        probe: 'GET /wallet',
        mode: res.mode ?? str(res.body.mode) ?? client.mode,
        balanceMinor: toMinor(wallet.balance ?? res.body.balance),
        currency: currencyOf(wallet.currency ?? res.body.currency),
        /* What OUR side can and cannot do about callbacks, from the key alone:
           `configured` is whether a URL is registered over there at all. */
        webhookConfigured: webhook.configured,
        webhookUrl: webhook.url,
      };
    },
  };

  return {
    id: 'travella', label: TRAVELLA_LABEL, diagnostics,
    places: { list: () => readLocations(client) },

    async quote(input: ParcelInput): Promise<QuoteResult> {
      /* THE IDEMPOTENCY KEY is the fulfillment id, and it is what makes a
         retried quote cost one fee rather than two — measured §3.12: four
         simultaneous posts sharing a key produced one quoteId and ONE ₦100
         debit. Without it, a worker that retries on a timeout is a second
         invoice, which is the one thing on this path that costs real money. */
      const inCapital = [input.from?.region || input.from?.city, input.to.region || input.to.city].some((x) => FCT.test((x ?? '').trim()));
      const body = quoteBody(input, inCapital ? await capital(client) : null);
      const res = await client.call('POST', '/pricing/quote', { body, idempotencyKey: input.fulfillmentId });
      const quote = rec(res.body.quote);
      const quoteId = str(quote.quoteId) ?? str(quote.quoteCode) ?? (quote.id != null ? String(quote.id) : null);
      if (!quoteId) throw new LogisticsError('bad_response', 'Travella returned no quote id', { status: res.status });
      const amountMinor = toMinor(quote.price ?? quote.total);
      if (amountMinor === null) throw new LogisticsError('bad_response', 'Travella returned no quote price', { status: res.status });

      const breakdown = rec(quote.breakdown);
      const source = str(breakdown.pricingSource);
      const deliveryType = str(quote.deliveryType) ?? str(breakdown.type);
      const options: QuoteOption[] = [{
        /* One option, because Travella quotes ONE price for one parcel — it
           publishes no service tiers to choose between. `optionId` still carries
           it so the admin screen and `book()`'s signature stay uniform. */
        id: quoteId,
        carrier: TRAVELLA_LABEL,
        label: deliveryType ? `${TRAVELLA_LABEL} · ${deliveryType.replace(/_/g, ' ')}` : TRAVELLA_LABEL,
        amountMinor,
        currency: 'NGN',
        ...(str(quote.estimatedDeliveryDate) || str(breakdown.deliveryTime) ? { eta: (str(quote.estimatedDeliveryDate) ?? str(breakdown.deliveryTime))! } : {}),
      }];

      const echoKg = typeof quote.weightKg === 'number' && Number.isFinite(quote.weightKg) ? quote.weightKg : null;
      const note = [
        /* §4.2: `fallback` means the lane is not in their network and the price
           is a generic ₦5,000 + ₦300/kg — 23% above the real Lagos-Ibadan rate on
           the parcel we measured. It is the ONLY signal Travella gives that an
           address is unknown to it, and an operator should see it before a
           customer does. */
        source === 'fallback' ? 'Travella did not recognise this route and quoted its fallback rate.' : null,
        echoKg === null ? 'Travella did not echo a weight.' : null,
        QUOTE_IS_CHARGED.travella ? 'This quote has already been charged to the Travella wallet.' : null,
      ].filter(Boolean).join(' ') || null;

      return {
        providerRef: quoteId,
        options,
        weightKg: echoKg ?? Math.round(totalGrams(input.items)) / 1000,
        note,
      };
    },

    /**
     * CONVERT THE QUOTE. `quoteRef` is the `QTE-…` from `quote()`, and it is the
     * only price this booking will accept.
     *
     * NO RE-QUOTE, which is the whole difference from Fez: a second
     * `POST /pricing/quote` is a second ₦100 debit for a number we already hold,
     * and Travella's is not a free lookup. The amount booked is `package.cost`
     * from the conversion answer — their own final figure, not our echo.
     */
    async book(input, _optionId, quoteRef, chosen): Promise<BookingResult> {
      if (!quoteRef) throw new LogisticsError('provider_rejected', 'Get a Travella quote before booking');
      let data: Record<string, unknown>;
      try {
        const res = await client.call('POST', '/packages/create', { body: { quoteId: quoteRef }, idempotencyKey: input.fulfillmentId });
        data = rec(res.body.package ?? res.body.data ?? res.body);
      } catch (err) {
        /* §4.4, and the reason this branch exists rather than a bare rethrow.
           Their 400 "This quote has already been converted into a package
           shipment." CARRIES THE PACKAGE ID, which makes a lost response
           recoverable: the first call succeeded, the money moved, and the parcel
           exists. Reporting a failure here would invite an operator to book
           again — a second debit and a duplicate shipment for one order. So the
           package is READ BACK and returned as the success it actually is.

           THE IDEMPOTENCY KEY does the same job for a retry that reaches them
           within 24 h, but only for a request they saw; this covers the request
           they saw and our caller never got the answer to. */
        const recovered = await recoverPackage(client, err, input.fulfillmentId);
        if (!recovered) throw err;
        data = recovered;
      }
      const ref = packageRef(data);
      if (!ref) throw new LogisticsError('bad_response', 'Travella returned no package reference');
      const raw = str(data.status) ?? 'pending';
      const costMinor = toMinor(data.cost ?? data.price);
      return {
        providerRef: ref,
        carrier: TRAVELLA_LABEL,
        trackingNumber: ref,
        /* No label endpoint exists — `GET /packages/{id}/label` and `GET /labels`
           are both 404, measured. `null` is the truthful answer, not a gap to
           paper over with the tracking page. */
        trackingUrl: null,
        labelUrl: null,
        costMinor: costMinor ?? chosen?.amountMinor ?? null,
        rawStatus: raw,
        /* `pending` is what a freshly converted package says, and it means BOOKED
           here — the money has moved. `travellaState` maps it; a literal `draft`
           would put a paid-for parcel back on the to-do list. */
        state: travellaState(raw) === 'draft' ? 'booked' : travellaState(raw),
      };
    },

    async track(providerRef): Promise<TrackResult> {
      const res = await client.call('GET', `/packages/${encodeURIComponent(providerRef)}`);
      const data = rec(res.body.package ?? res.body.data ?? res.body);
      const raw = str(data.status);
      if (!raw) throw new LogisticsError('bad_response', 'Travella returned no status');
      const ref = packageRef(data);
      return {
        rawStatus: raw,
        state: travellaState(raw),
        /* Tracking is embedded, not a call: `GET /packages/{id}/track` is a 404,
           and the history arrives as `checkpoints[]`. An empty array is what a
           `pending` package returns, so a null description is normal, not a
           failure — the sweep's `unknown` warning belongs to the status word, not
           to the absence of hops. */
        description: checkpoint(data),
        trackingNumber: ref,
        trackingUrl: null,
        labelUrl: null,
        carrier: TRAVELLA_LABEL,
        costMinor: refundOf(data).costMinor,
      };
    },

    async cancel(providerRef, reason): Promise<CancelResult> {
      const outcome = (data: Record<string, unknown>): CancelResult | null => {
        const rawStatus = str(data.status) ?? '';
        if (rawStatus !== 'cancelled' && rawStatus !== 'cancel_requested') return null;
        return { requested: rawStatus === 'cancel_requested', rawStatus, ...refundOf(data) };
      };
      const path = `/packages/${encodeURIComponent(providerRef)}`;
      try {
        const res = await client.call('POST', `${path}/cancel`, { body: reason.trim() ? { reason: reason.trim() } : {} });
        const done = outcome(rec(res.body.package));
        if (!done) throw new LogisticsError('bad_response', 'Travella did not say whether the parcel was cancelled', { status: res.status });
        return done;
      } catch (err) {
        if (!(err instanceof LogisticsError) || (err.status !== 409 && err.status !== 404)) throw err;
        /* 409 also means it was cancelled or asked for already, so read where the parcel stands. */
        const now = err.status === 409 ? await client.call('GET', path).then((res) => outcome(rec(res.body.package)), () => null) : null;
        if (now) return now;
        throw new LogisticsError('provider_rejected', err.message, { status: err.status, detail: err.detail });
      }
    },

    /**
     * ASK, DO NOT SET. `PATCH /webhook` is bearer-only — it needs the password
     * from `POST /login`, which this Worker does not have and should not hold. So
     * registration is a dashboard action, and what this method can honestly do is
     * READ BACK whether the dashboard has been pointed at us, and throw if it
     * has not.
     *
     * That is not a no-op wearing a name. Every other `registerWebhook` means "make
     * the courier call us"; here it means "confirm somebody already did, before the
     * operator believes parcels will update themselves".
     */
    async registerWebhook(url: string): Promise<void> {
      const configured = await readWebhookConfig(client);
      if (configured.url && configured.url !== url && !configured.url.startsWith(url) && !url.startsWith(configured.url)) {
        throw new LogisticsError('provider_rejected', `Travella is sending its updates to a different address: ${configured.url}`);
      }
      if (!configured.configured) {
        throw new LogisticsError('not_supported', 'Travella has no callback URL registered. Set it in the Travella dashboard — the API key cannot do it.');
      }
    },

    parseWebhook(rawBody, headers, now): WebhookEvent | null {
      if (!env.webhookSecret) throw new LogisticsError('bad_signature', 'Travella webhook secret is not configured on this deployment');
      const verified = verifyTravellaWebhook(rawBody, headers, env.webhookSecret, now);
      if (!verified) throw new LogisticsError('bad_signature', 'Travella signature did not verify');
      const event = str(headers.get('x-travella-event')) ?? str(verified.payload.event) ?? '';
      /* An allow-list rather than a prefix match: a `package.created` would carry
         a status we have not agreed means anything, and `webhooks.ts` writes what
         it is told. An unrecognised event that verified is logged and ignored —
         which is what `null` means to that route, and why returning `null` here
         cannot be confused with a refusal. */
      if (!event) return null;
      if (!(TRAVELLA_EVENTS as readonly string[]).includes(event)) return null;
      const data = rec(verified.payload.data);
      const ref = packageRef(data);
      const raw = str(data.status);
      if (!ref || !raw) return null;
      return {
        providerRef: ref,
        rawStatus: raw,
        state: travellaState(raw),
        description: [str(data.deliveryCity) ? `to ${data.deliveryCity}` : null, str(data.pickupCity) ? `from ${data.pickupCity}` : null]
          .filter(Boolean)
          .join(' ') || null,
        trackingNumber: ref,
        carrier: TRAVELLA_LABEL,
        costMinor: refundOf(data).costMinor,
      };
    },
  };
}

/**
 * WHAT TRAVELLA THINKS OUR CALLBACK SETUP IS, from the key alone.
 *
 * `GET /webhook` answers `{url, configured}` and NO SECRET — measured, and the
 * reason the signing secret had to be pasted from the dashboard rather than read
 * by us. A failed read must not take a diagnostic down with it: `ping()` is
 * answering "do the credentials work", which the wallet call has already said by
 * the time this runs. So an unreachable or refusing `/webhook` returns "unknown"
 * as `configured: false, url: null` and the operator sees the label call rather
 * than a red row about a question we could not finish.
 */
async function readWebhookConfig(client: TravellaClient): Promise<{ configured: boolean; url: string | null }> {
  try {
    const res = await client.call('GET', '/webhook');
    const webhook = rec(res.body.webhook ?? res.body);
    return { configured: webhook.configured === true, url: str(webhook.url) };
  } catch {
    return { configured: false, url: null };
  }
}

/**
 * THE §4.4 RECOVERY: prove the parcel exists by READING IT, never by asserting it.
 *
 * Two shapes are treated as "it actually worked", and nothing else is:
 *
 * 1. A refusal whose message says the quote was already converted AND names a
 *    `packageId` — read that package back.
 * 2. A duplicate-`merchantReference` refusal (§3.3: the 409 their docs promise is
 *    not enforced at quote time, but a collision on the reference is still their
 *    own word for "this one exists"). We key the reference to the fulfillment id,
 *    so `GET /packages?merchantReference=…` finds it for free.
 *
 * THE READ-BACK MATTERS. Returning `{ id: 83 }` from the error body would put a
 * status we invented onto a customer-visible timeline and a numeric id into
 * `provider_ref`, which is the string a status webhook has to match on — so a
 * later `PKG-083` delivery would log as `unmatched`. One free `GET /packages/{id}`
 * (authenticated, never debits, measured) buys the real status, the real code and
 * a reference the webhook can find.
 *
 * Anything else rethrows UNCHANGED — same code, message, status, detail, stack —
 * because inventing a success out of a 500 would book a parcel that does not
 * exist, which is worse by far than the failure it hides.
 */
async function recoverPackage(client: TravellaClient, err: unknown, fulfillmentId: string): Promise<Record<string, unknown> | null> {
  if (!(err instanceof LogisticsError) || err.code !== 'provider_rejected') return null;
  const detail = rec(err.detail);
  const message = str(detail.message) ?? err.message;
  const alreadyConverted = /already been converted/i.test(message);
  const duplicate = /duplicate merchant reference/i.test(message);
  if (!alreadyConverted && !duplicate) return null;

  const packageId = detail.packageId == null ? null : String(detail.packageId);
  if (packageId) {
    try {
      const res = await client.call('GET', `/packages/${encodeURIComponent(packageId)}`);
      const found = rec(res.body.package ?? res.body.data ?? res.body);
      /* A read that came back but names nothing is not a recovery — fall through
         to the reference search rather than booking an empty object. */
      if (str(found.packageCode) ?? str(found.status)) return found;
    } catch {
      /* The id was in the error body but the package cannot be read. That is a
         genuine unknown, and the honest answer is the original refusal. */
    }
  }
  try {
    const res = await client.call('GET', `/packages?merchantReference=${encodeURIComponent(fulfillmentId)}&perPage=5`);
    const rows = (Array.isArray(res.body.packages) ? (res.body.packages as unknown[]) : Array.isArray(res.body.data) ? (res.body.data as unknown[]) : [])
      .map(rec)
      /* Only a row that actually carries our reference: their `merchantReference`
         filter is documented but unproven, and booking someone else's parcel on a
         filter that ignored its parameter would be the worse failure. */
      .filter((row) => str(row.merchantReference) === fulfillmentId);
    return rows[0] ?? null;
  } catch {
    return null;
  }
}
