import type { CourierState, ProviderId } from './port';

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_]+/g, '-');

const FEZ: Record<string, CourierState> = {
  'pending-payment': 'booked', 'pending-pick-up': 'booked', 'pending-drop-off': 'booked', 'dropped-off': 'booked',
  'picked-up': 'picked_up', dispatched: 'in_transit', delivered: 'delivered', returned: 'returned',
  'rejected-at-drop-off': 'failed', 'failed-pick-up': 'failed', cancelled: 'cancelled', canceled: 'cancelled',
  /* OBSERVED ON PRODUCTION 2026-09-20, on a parcel that had read `unknown` for
     3.8 days while it was plainly moving: Fez sends this between pick-up and the
     final hop. `in_transit` because that is exactly what it describes — the
     parcel is with the courier, between hubs, not yet out for final delivery. */
  'enroute-to-last-mile-hub': 'in_transit',
};
const TERMINAL: Record<string, CourierState> = {
  draft: 'draft', confirmed: 'booked', pending: 'booked', 'in-transit': 'in_transit',
  delivered: 'delivered', cancelled: 'cancelled', canceled: 'cancelled',
};
/**
 * Travella's own words, measured from its sandbox 2026-12-17 rather than read
 * off its docs. `pending` is what `packages/create` answers and `in_transit`
 * what a moving package reports — note the UNDERSCORE, which `norm` rewrites to
 * a hyphen, so the key below is the normalised form and not the wire form.
 *
 * The rest are the documented lifecycle words, included because a package only
 * changes status on Travella's schedule and we cannot make one move on demand
 * to observe each hop. Any of them arriving unmapped is not a silent `unknown`
 * — `mapStatus` logs the word — and the sandbox webhook capture will show which
 * spellings are real before this list is trusted.
 */
const TRAVELLA: Record<string, CourierState> = {
  pending: 'booked', 'order-placed': 'booked', 'picked-up': 'picked_up',
  'in-transit': 'in_transit',
  /* The last mile. `CourierState` has no rung between `in_transit` and
     `delivered`, and inventing one for a word only Travella uses would make
     every reader of the column handle it. Fez's `Enroute To Last Mile Hub`
     — a word we had to learn the hard way, see below — is mapped the same way. */
  'out-for-delivery': 'in_transit',
  delivered: 'delivered', 'delivery-failed': 'failed', failed: 'failed',
  cancelled: 'cancelled', canceled: 'cancelled', returned: 'returned',
  /* Travella still holds the parcel while it decides, so it must not look free to book again. */
  'cancel-requested': 'booked',
};
/* GIGL scan codes. A missed delivery stays in transit because GIGL tries again, and a failed parcel is no longer checked. */
const GIGL: Record<string, CourierState> = {
  mcrt: 'booked', crt: 'booked', mapt: 'booked', menp: 'booked', dlp: 'booked', apfs: 'booked',
  picked: 'picked_up', mpik: 'picked_up',
  mshc: 'in_transit', msvc: 'in_transit', mdse: 'in_transit', mafd: 'in_transit', mrtd: 'in_transit',
  apt: 'in_transit', arp: 'in_transit', dpc: 'in_transit', adf: 'in_transit', arf: 'in_transit', ahd: 'in_transit',
  ast: 'in_transit', dst: 'in_transit', dsc: 'in_transit', dtr: 'in_transit', aro: 'in_transit', tro: 'in_transit',
  gop: 'in_transit', acc: 'in_transit', dcc: 'in_transit', wc: 'in_transit', ofdu: 'in_transit', srr: 'in_transit',
  mrr: 'in_transit', srhub: 'in_transit', src: 'in_transit', dld: 'in_transit',
  dfa: 'in_transit', fid: 'in_transit', atd: 'in_transit', matd: 'in_transit',
  mahd: 'delivered', shd: 'delivered', okc: 'delivered', okt: 'delivered',
  mscc: 'cancelled', mscp: 'cancelled', ssc: 'cancelled',
  mrte: 'returned', rtninit: 'returned', ssr: 'returned',
  dash: 'failed', sdr: 'failed',
};

/**
 * ONE TABLE PER COURIER, KEYED BY THE UNION. `Record<ProviderId, …>` and not a
 * `provider === 'fez' ? … : …` chain: with a two-member union a ternary LOOKS
 * exhaustive, and a third courier quietly lands in the else arm and is read
 * through the second courier's vocabulary. That is exactly what `status.ts:65`
 * was doing to Travella — `pending` and `in-transit` happen to exist in both
 * tables, but `out_for_delivery` and `delivery_failed` do not, so a Travella
 * parcel would have read `unknown` while moving.
 */
const TABLES: Record<ProviderId, Record<string, CourierState>> = { fez: FEZ, terminal: TERMINAL, travella: TRAVELLA, gigl: GIGL };

/**
 * Map a courier's own status word, and SAY SO WHEN WE CANNOT.
 *
 * WHY THE LOG LINE EXISTS. `unknown` is a safe fallback — it breaks no lifecycle
 * and the parcel keeps its own `status` — but it is also SILENT, and that is how
 * a real parcel sat reading `unknown` on production for nearly four days while
 * Fez was perfectly happy to say `Enroute To Last Mile Hub`. Nothing was broken,
 * so nothing complained; the gap was only found by reading a sweep's `changed: 0`
 * and asking why. This line turns the next unmapped word into something that
 * shows up in `vercel logs` on the first sweep that sees it, instead of waiting
 * for somebody to notice a stale parcel.
 *
 * THE RAW WORD IS SAFE TO LOG, and the distinction matters because this codebase
 * is otherwise strict about never putting a provider's response text on an error
 * (`provider/scrub.ts`). A status vocabulary word is not response content in that
 * sense: it is already persisted verbatim in `shop_fulfillments.provider_status`
 * and already rendered to operators on the parcel. Logging it adds no exposure
 * and is the only thing that makes the line actionable — a log saying "an
 * unmapped status happened" without naming it would be a line nobody can fix.
 *
 * AN EMPTY STATUS IS NOT LOGGED. It means the courier sent us nothing, not that
 * it sent us a word we do not know, and it has no map entry to add.
 */
function mapStatus(
  provider: ProviderId,
  table: Record<string, CourierState>,
  raw: string,
): CourierState {
  const key = norm(raw);
  const state = table[key];
  if (state !== undefined) return state;
  if (key !== '') {
    // eslint-disable-next-line no-console -- see the doc comment: this is the
    // only place an unmapped courier word becomes visible to anyone.
    console.warn(
      '[logistics] unmapped courier status',
      JSON.stringify({ provider, raw, key, mappedTo: 'unknown' }),
    );
  }
  return 'unknown';
}

export function fezState(raw: string): CourierState { return mapStatus('fez', FEZ, raw); }
export function terminalState(raw: string): CourierState { return mapStatus('terminal', TERMINAL, raw); }
export function travellaState(raw: string): CourierState { return mapStatus('travella', TRAVELLA, raw); }
export function giglState(raw: string): CourierState { return mapStatus('gigl', GIGL, raw); }
export function courierStateOf(provider: ProviderId, raw: string): CourierState {
  return mapStatus(provider, TABLES[provider], raw);
}
