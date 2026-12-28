import { PROVIDER_IDS } from './port';
import type { ProviderId } from './port';

const IDS = PROVIDER_IDS.join('|');
const COURIER = new RegExp(`^(${IDS}):(\\d+)(?::([^:]{1,60}))?$`);
const PREFIX = new RegExp(`^(${IDS}):`);
const COMBINED = new RegExp(`^with:(${IDS}):(\\d+):(\\d+):(\\d+):(\\d+):([A-Za-z0-9_-]{1,60})$`);

/** Longest id a shopper can send back. */
export const OPTION_ID_MAX = 160;

export interface CourierOption {
  provider: ProviderId;
  amountMinor: number;
  /** The company behind a courier that carries for several, such as Terminal. */
  carrier: string | null;
}

export interface CombinedOption {
  provider: ProviderId;
  /** What the shopper pays for this order's delivery. */
  amountMinor: number;
  /** What the whole parcel costs, both orders together. */
  parcelMinor: number;
  savedMinor: number;
  /** The weight this was priced for. */
  kg: number;
  orderId: string;
}

/** A carrier's name as an option id keeps it. Compare names through this. */
export const carrierKey = (name: string): string => name.replace(/:/g, ' ').trim().slice(0, 60);

export function courierOptionId(o: CourierOption): string {
  const carrier = o.carrier === null ? '' : carrierKey(o.carrier);
  return `${o.provider}:${o.amountMinor}${carrier ? `:${carrier}` : ''}`;
}

export function parseCourierOption(id: string): CourierOption | null {
  const m = COURIER.exec(id);
  return m ? { provider: m[1] as ProviderId, amountMinor: Number(m[2]), carrier: m[3] ?? null } : null;
}

export const isCourierOptionId = (id: string): boolean => PREFIX.test(id);

export function combinedOptionId(o: CombinedOption): string {
  return `with:${o.provider}:${o.amountMinor}:${o.parcelMinor}:${o.savedMinor}:${o.kg}:${o.orderId}`;
}

export function parseCombinedOption(id: string): CombinedOption | null {
  const m = COMBINED.exec(id);
  if (!m) return null;
  return {
    provider: m[1] as ProviderId,
    amountMinor: Number(m[2]),
    parcelMinor: Number(m[3]),
    savedMinor: Number(m[4]),
    kg: Number(m[5]),
    orderId: m[6]!,
  };
}
