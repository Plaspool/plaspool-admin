import { GIGL_LIVE_URL, environmentOf, type GiglEnv } from '../config';
import { toE164 } from '../address';
import { LogisticsError, type LogisticsProvider, type ParcelInput, type TrackResult } from '../port';
import { giglState } from '../status';
import { terminalItemKg, totalGrams } from '../weights';
import { GiglClient, type GiglClientOptions } from './client';
import { openGiglWebhook } from './webhook';

export const GIGL_LABEL = 'GIG Logistics';

const BIKE = 1;
const VAN = 2;
const BIKE_MAX_KG = 20;
const HOME_DELIVERY = 0;
/** GIGL reads the written address and finds the point itself when both are zero. */
const FIND_IT = { Latitude: 0, Longitude: 0 };
const FCT = /^(fct|abuja|federal capital territory)$/i;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const toMinor = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

type Place = { line1: string; line2?: string | null; city: string; region: string };

function addressOf(a: Place, townOnly: boolean): string {
  const region = FCT.test(a.region.trim()) ? 'Abuja' : a.region.trim();
  const parts = [...(townOnly ? [] : [a.line1, a.line2]), a.city, region, 'Nigeria']
    .map((p) => p?.trim() ?? '')
    .filter(Boolean);
  return parts.filter((p, i) => p.toLowerCase() !== parts[i - 1]?.toLowerCase()).join(', ').slice(0, 500);
}

function parcelOf(input: ParcelInput) {
  const from = input.from;
  if (!from) throw new LogisticsError('address_incomplete', 'GIGL needs a ship-from address', { detail: ['shipFrom'] });
  if (input.to.countryCode.toUpperCase() !== 'NG') {
    throw new LogisticsError('address_incomplete', 'GIGL is set up for deliveries within Nigeria only', { detail: ['countryCode'] });
  }
  const toPhone = toE164(input.to.phone ?? '');
  if (!toPhone) throw new LogisticsError('address_incomplete', `GIGL needs a phone number for ${input.to.name}`, { detail: ['phone'] });
  const fromPhone = toE164(from.phone);
  if (!fromPhone) throw new LogisticsError('address_incomplete', 'GIGL needs a phone number for the ship-from address', { detail: ['shipFromPhone'] });
  const noWeight = input.items.find((i) => i.weightGrams == null);
  if (noWeight) throw new LogisticsError('address_incomplete', `${noWeight.title} has no weight`, { detail: ['weight'] });

  const weightKg = terminalItemKg(totalGrams(input.items) + input.packaging.weightKg * 1000);
  return {
    from, toPhone, fromPhone, weightKg,
    vehicle: weightKg > BIKE_MAX_KG ? VAN : BIKE,
    /* One item at the full weight. GIGL prices a quantity of 5 as if it weighed the same as 1. */
    items: [{
      ItemName: `Order ${input.orderNumber}`,
      Description: `Order ${input.orderNumber}`,
      Quantity: 1,
      Weight: weightKg,
      IsVolumetric: false,
      ShipmentType: 1,
      Value: input.valueMinor / 100,
    }],
  };
}

/** Try the full address, then the town, because GIGL refuses a street it cannot find. */
async function withAddress<T>(run: (townOnly: boolean) => Promise<T>): Promise<{ result: T; townOnly: boolean }> {
  const notFound = (err: unknown) => err instanceof LogisticsError && err.code === 'provider_rejected' && /geo-?location|nearest station/i.test(err.message);
  try {
    return { result: await run(false), townOnly: false };
  } catch (err) {
    if (!notFound(err)) throw err;
  }
  try {
    return { result: await run(true), townOnly: true };
  } catch (err) {
    if (!notFound(err)) throw err;
    throw new LogisticsError('address_incomplete', 'GIGL could not find this address. Check the street, city and state.', { detail: ['city'] });
  }
}

const words = (v: string) => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();

export function createGiglProvider(env: GiglEnv, opts: GiglClientOptions = {}): LogisticsProvider {
  const client = new GiglClient(env, opts);

  async function track(waybill: string): Promise<TrackResult> {
    const data = await client.call('GET', `/track/mobileShipment?Waybill=${encodeURIComponent(waybill)}`);
    const shipment = rec(Array.isArray(data) ? data[0] : data);
    const scans = Array.isArray(shipment.MobileShipmentTrackings) ? shipment.MobileShipmentTrackings : [];
    const latest = rec(scans[0]);
    const code = str(latest.Status);
    if (!code) throw new LogisticsError('bad_response', 'GIGL returned no status');
    return {
      rawStatus: words(str(latest.ScanStatusReason) ?? code),
      state: giglState(code),
      description: null,
      trackingNumber: waybill,
      carrier: GIGL_LABEL,
    };
  }

  return {
    id: 'gigl',
    label: GIGL_LABEL,

    diagnostics: {
      environment: environmentOf(env.baseUrl, GIGL_LIVE_URL),
      async ping() {
        const data = await client.call('GET', `/companyDetails/get?Email=${encodeURIComponent(env.email)}`);
        const company = rec(Array.isArray(data) ? data[0] : data);
        return { probe: 'GET /companyDetails/get', account: str(company.CustomerCode), name: str(company.Name) };
      },
    },

    async quote(input) {
      const p = parcelOf(input);
      const { result, townOnly } = await withAddress((town) => client.call('POST', '/price/v3', {
        SenderAddress: addressOf(p.from, false),
        ReceiverAddress: addressOf(input.to, town),
        SenderLocation: FIND_IT,
        ReceiverLocation: FIND_IT,
        VehicleType: p.vehicle,
        PickUpOptions: HOME_DELIVERY,
        IsPriorityShipment: false,
        ShipmentItems: p.items,
      }));
      const amountMinor = toMinor(rec(result).GrandTotal);
      if (!amountMinor || amountMinor < 0) throw new LogisticsError('bad_response', 'GIGL returned no price');
      return {
        providerRef: null,
        options: [{ id: 'home', carrier: GIGL_LABEL, label: `Home delivery by ${p.vehicle === VAN ? 'van' : 'bike'}`, amountMinor, currency: 'NGN' }],
        weightKg: p.weightKg,
        note: townOnly ? 'GIGL could not find the street, so this price is for the town. Check the address before booking.' : null,
      };
    },

    async book(input) {
      const p = parcelOf(input);
      const senderAddress = addressOf(p.from, false);
      let data: unknown;
      try {
        ({ result: data } = await withAddress((town) => client.call('POST', '/capture/preshipment', {
          SenderDetails: {
            SenderName: p.from.name,
            SenderPhoneNumber: p.fromPhone,
            SenderAddress: senderAddress,
            InputtedSenderAddress: senderAddress,
            SenderLocality: p.from.city,
            SenderLocation: FIND_IT,
          },
          ReceiverDetails: {
            ReceiverName: input.to.name,
            ReceiverPhoneNumber: p.toPhone,
            ReceiverAddress: addressOf(input.to, town),
            InputtedReceiverAddress: addressOf(input.to, false),
            ReceiverLocation: FIND_IT,
          },
          /* PricingStrategy 3 is what makes the charge match /price/v3. */
          ShipmentDetails: { VehicleType: p.vehicle, PricingStrategy: 3, PickUpOptions: HOME_DELIVERY, IsPriorityShipment: false },
          ShipmentItems: p.items,
        })));
      } catch (err) {
        /* GIGL has no duplicate guard, so a lost answer must not read as "try again". */
        if (err instanceof LogisticsError && err.message === 'GIGL timed out') {
          throw new LogisticsError('provider_rejected', 'GIGL took too long to answer. The parcel may already be booked, so check your GIGL account before trying again.');
        }
        throw err;
      }
      const waybill = str(rec(data).Waybill);
      if (!waybill) throw new LogisticsError('bad_response', 'GIGL returned no waybill');

      const costMinor = await client.call('GET', `/get/preshipment?Waybill=${encodeURIComponent(waybill)}`)
        .then((found) => toMinor(rec(Array.isArray(found) ? found[0] : found).GrandTotal))
        .catch(() => null);
      return {
        providerRef: waybill,
        carrier: GIGL_LABEL,
        trackingNumber: waybill,
        trackingUrl: null,
        labelUrl: null,
        costMinor,
        rawStatus: 'Shipment created',
        state: 'booked',
      };
    },

    track,

    async cancel(waybill, reason) {
      try {
        await client.call('POST', '/cancel/preshipment', { Waybill: waybill, CancelReason: reason || 'Cancelled by PlaSpool' });
      } catch (err) {
        if (!(err instanceof LogisticsError) || err.code !== 'provider_rejected') throw err;
        /* A repeat cancel is refused with a bare "Failure", so ask where the parcel really is. */
        const now = await track(waybill).catch(() => null);
        if (now?.state === 'cancelled') return;
        throw new LogisticsError('provider_rejected', now ? `GIGL could not cancel this parcel. Its status is "${now.rawStatus}".` : err.message);
      }
    },

    async registerWebhook() {
      throw new LogisticsError('not_supported', 'GIGL gives out a new key each time an address is registered, so this is done once during setup.');
    },

    parseWebhook(rawBody) {
      if (!env.webhookSecret) throw new LogisticsError('bad_signature', 'GIGL_WEBHOOK_SECRET is not set');
      const event = openGiglWebhook(rawBody, env.webhookSecret);
      if (!event) throw new LogisticsError('bad_signature', 'The GIGL update did not decrypt');
      const waybill = str(event.Waybill);
      const code = str(event.StatusCode);
      if (!waybill || !code) return null;
      return {
        providerRef: waybill,
        rawStatus: words(str(event.Status) ?? code),
        state: giglState(code),
        description: null,
        trackingNumber: waybill,
        carrier: GIGL_LABEL,
      };
    },
  };
}
