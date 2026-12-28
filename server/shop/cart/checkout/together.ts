import { sql } from 'drizzle-orm';
import { money } from '../../../../shared/commerce/money';
import type { AddressSnapshot } from '../../../../shared/commerce/events';
import type { ShippingQuote } from '../../../../shared/commerce/ports';
import type { Db } from '../../../db/client';
import { resolveLogisticsDeps } from '../../logistics/deps';
import { combinedOptionId, type CombinedOption } from '../../logistics/option-id';
import { PROVIDER_IDS } from '../../logistics/port';
import type { ProviderId } from '../../logistics/port';
import { getLogisticsSettings } from '../../logistics/repo';
import type { LogisticsSettings } from '../../logistics/repo';
import { findWaitingParcel, waitingParcel } from '../../orders/waiting';
import type { CatalogPort } from '../catalog-port';
import { askCourier, billedKg, canQuote, type CourierPrice } from './courier-rates';

export const COMBINED_LABEL = 'Send with your earlier order';

const NOTE = 'Your earlier order has not left yet, so both go in one parcel.';

type Line = { id: string; variantId: string; qty: number };

const settingsOrNull = (db: Db): Promise<LogisticsSettings | null> => getLogisticsSettings(db).catch(() => null);

export const choiceIsOn = async (db: Db): Promise<boolean> => (await settingsOrNull(db))?.courierChoice === true;

/** A mystery box is packed later, so it cannot be promised a place in a parcel that is ready to go. */
async function hasMysteryBox(db: Db, lines: readonly Line[]): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM shop_variants v JOIN shop_products p ON p.id = v.product_id
     WHERE p.box_mode IS NOT NULL
       AND v.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(lines.map((l) => l.variantId))}::jsonb))
     LIMIT 1`);
  return res.rows.length > 0;
}

async function shopperEmail(db: Db, cartId: string): Promise<string | null> {
  const res = await db.execute(sql`
    SELECT COALESCE(cu.email, c.delivery_email) AS email
      FROM shop_carts c LEFT JOIN shop_customers cu ON cu.id = c.customer_id
     WHERE c.id = ${cartId}`);
  const email = res.rows[0]?.email;
  return email == null || String(email).trim() === '' ? null : String(email);
}

async function parcelKg(db: Db, settings: LogisticsSettings, lines: readonly Line[]): Promise<number> {
  const weights = await resolveLogisticsDeps().catalog.weightsFor(db, [...new Set(lines.map((l) => l.variantId))]);
  return billedKg(lines, weights, settings.packaging.weightKg);
}

/**
 * Delivery for this basket when it travels with an order that has not been sent
 * yet: only what the bigger parcel costs on top. `null` when there is no such
 * order or the courier cannot be asked.
 */
export async function combinedDelivery(
  db: Db,
  cartId: string,
  a: {
    lines: readonly Line[];
    address: AddressSnapshot;
    currency: string;
    taxable: boolean;
    catalog: CatalogPort;
  },
): Promise<ShippingQuote | null> {
  try {
    const settings = await settingsOrNull(db);
    if (!settings?.combineShipping || a.lines.length === 0) return null;
    if (a.address.countryCode.trim().toUpperCase() !== 'NG') return null;
    const email = await shopperEmail(db, cartId);
    if (email === null) return null;
    const waiting = await findWaitingParcel(db, { email, address: a.address, currency: a.currency, now: Date.now() });
    if (!waiting || (await hasMysteryBox(db, a.lines))) return null;

    const named = waiting.provider ?? settings.provider;
    const provider = PROVIDER_IDS.find((id) => id === named) as ProviderId | undefined;
    if (!provider || !canQuote(settings, provider)) return null;

    const both = [...waiting.lines, ...a.lines];
    const [before, after, alone] = await Promise.all(
      [waiting.lines, both, a.lines].map((lines) => askCourier(db, settings, provider, { ...a, lines })),
    );
    const priceOf = (answer: typeof before): CourierPrice | null =>
      !Array.isArray(answer)
        ? null
        : (waiting.carrier === null ? answer[0] : answer.find((p) => p.carrier === waiting.carrier)) ?? null;
    const was = priceOf(before);
    const will = priceOf(after);
    const normal = priceOf(alone);
    if (!was || !will || !normal) return null;

    const amountMinor = Math.max(0, will.amountMinor - was.amountMinor);
    if (amountMinor >= normal.amountMinor) return null;
    const option: CombinedOption = {
      provider,
      amountMinor,
      parcelMinor: will.amountMinor,
      savedMinor: normal.amountMinor - amountMinor,
      kg: await parcelKg(db, settings, both),
      orderId: waiting.orderId,
    };
    return {
      id: combinedOptionId(option),
      label: COMBINED_LABEL,
      amount: money(amountMinor, a.currency),
      taxable: a.taxable,
      description: NOTE,
      note: NOTE,
    };
  } catch (err) {
    console.warn('[together] could not price a shared parcel:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** Whether the promise in a stored option still holds: the order is waiting and the parcel is no heavier. */
export async function stillTogether(
  db: Db,
  option: CombinedOption,
  address: AddressSnapshot,
  lines: readonly Line[],
): Promise<boolean> {
  const [settings, waiting] = await Promise.all([settingsOrNull(db), waitingParcel(db, option.orderId, address)]);
  if (!settings || !waiting || (await hasMysteryBox(db, lines))) return false;
  return (await parcelKg(db, settings, [...waiting.lines, ...lines])) <= option.kg;
}
