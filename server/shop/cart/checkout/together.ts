import { sql } from 'drizzle-orm';
import { money } from '../../../../shared/commerce/money';
import type { AddressSnapshot } from '../../../../shared/commerce/events';
import type { ShippingQuote } from '../../../../shared/commerce/ports';
import type { Db } from '../../../db/client';
import { resolveLogisticsDeps } from '../../logistics/deps';
import { carrierKey, combinedOptionId, parseCombinedOption, type CombinedOption } from '../../logistics/option-id';
import { PROVIDER_IDS, QUOTE_IS_CHARGED } from '../../logistics/port';
import type { ProviderId } from '../../logistics/port';
import { getLogisticsSettings } from '../../logistics/repo';
import type { LogisticsSettings } from '../../logistics/repo';
import { findWaitingParcel, waitingParcel } from '../../orders/waiting';
import { listLines } from '../cart/repo';
import type { CatalogPort } from '../catalog-port';
import { getAddress } from './repo';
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

/** Long enough to pay after the total is agreed. */
const HOLD_MS = 30 * 60_000;

/**
 * Another checkout was already priced into this parcel. Both prices assume the
 * same free space, so only one can hold it at a time. `before` settles two
 * that arrive together: the first one agreed wins.
 */
async function promisedElsewhere(
  db: Db,
  cartId: string,
  orderIds: readonly string[],
  before: number | null = null,
): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM shop_carts c
     WHERE c.id <> ${cartId} AND c.status IN ('converting', 'converted') AND c.frozen_at > ${Date.now() - HOLD_MS}
       AND split_part(c.shipping_option_id, ':', 1) = 'with'
       AND split_part(c.shipping_option_id, ':', 7) IN (SELECT jsonb_array_elements_text(${JSON.stringify(orderIds)}::jsonb))
       AND (${before}::bigint IS NULL OR (c.frozen_at, c.id) < (${before}::bigint, ${cartId}))
       AND NOT EXISTS (SELECT 1 FROM shop_orders o
                        WHERE o.checkout_id = c.id
                          AND (o.status IN ('cancelled', 'refunded')
                               OR EXISTS (SELECT 1 FROM shop_fulfillments f WHERE f.order_id = o.id AND f.status <> 'cancelled')))
     LIMIT 1`);
  return res.rows.length > 0;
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
    if (await promisedElsewhere(db, cartId, waiting.orderIds)) return null;

    const named = waiting.provider ?? settings.provider;
    const provider = PROVIDER_IDS.find((id) => id === named) as ProviderId | undefined;
    if (!provider || QUOTE_IS_CHARGED[provider] || !canQuote(settings, provider)) return null;

    const both = [...waiting.lines, ...a.lines];
    const [before, after, alone] = await Promise.all(
      [waiting.lines, both, a.lines].map((lines) => askCourier(db, settings, provider, { ...a, lines }, true)),
    );
    const priceOf = (answer: typeof before): CourierPrice | null =>
      !Array.isArray(answer)
        ? null
        : (waiting.carrier === null ? answer[0] : answer.find((p) => p.carrier !== null && carrierKey(p.carrier) === waiting.carrier)) ?? null;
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
  cartId: string,
  option: CombinedOption,
  address: AddressSnapshot,
  lines: readonly Line[],
  before: number | null = null,
): Promise<boolean> {
  const [settings, waiting] = await Promise.all([settingsOrNull(db), waitingParcel(db, option.orderId, address)]);
  if (!settings || !waiting || (await hasMysteryBox(db, lines))) return false;
  if (await promisedElsewhere(db, cartId, waiting.orderIds, before)) return false;
  return (await parcelKg(db, settings, [...waiting.lines, ...lines])) <= option.kg;
}

/** Checked again as they pay: the shared price belongs to one email, one parcel and one checkout. */
export async function canPayTogether(db: Db, cartId: string, email: string): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT shipping_option_id, frozen_at FROM shop_carts
     WHERE id = ${cartId} AND NOT EXISTS (SELECT 1 FROM shop_orders WHERE checkout_id = ${cartId} AND status <> 'pending')`);
  const row = res.rows[0];
  const option = row?.shipping_option_id == null ? null : parseCombinedOption(String(row.shipping_option_id));
  if (!option) return true;
  const [priced, address, lines] = await Promise.all([
    shopperEmail(db, cartId),
    getAddress(db, cartId, 'shipping'),
    listLines(db, cartId),
  ]);
  if (!address || priced?.trim().toLowerCase() !== email.trim().toLowerCase()) return false;
  return stillTogether(db, cartId, option, address, lines, Number(row!.frozen_at));
}
