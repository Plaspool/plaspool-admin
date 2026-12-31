import { sql } from 'drizzle-orm';
import { basketGrams, checkoutCouriers, courierShippingOptions, DEFAULT_ITEM_GRAMS, ROUND_UP_TO_MINOR } from '../../cart/checkout/courier-rates';
import { DEFAULT_SHIPPING_ZONES, shippingOptionsFor, zoneFor } from '../../cart/checkout/shipping';
import { loadShippingZonesForCheckout } from '../../cart/checkout/shipping-zones-repo';
import type { CatalogPort } from '../../cart/catalog-port';
import { SHOP_CURRENCY } from '../../currency';
import { PROVIDER_LABEL, QUOTE_IS_CHARGED } from '../../logistics/port';
import { activeCourier, getLogisticsSettings } from '../../logistics/repo';
import { loadDeliveryRules, serviceRefusal } from '../../settings/repo';
import type { Db } from '../../../db/client';
import { naira, type ToolResult } from './tools';

export interface Basket {
  title: string;
  qty: number;
  /** Null when nobody has weighed it. */
  grams: number | null;
}

const CAPITAL = /^(?:abuja|fct|f\.c\.t\.?|federal capital territory)$/i;
const kilos = (grams: number) => `${Number((grams / 1000).toFixed(2))} kg`;

interface Area {
  name: string;
  region: string;
  delivers: boolean;
  rateMinor: number | null;
}

async function areaNamed(db: Db, place: string): Promise<Area | null> {
  const { rows } = await db.execute(sql`
    SELECT a.name, a.region, COALESCE(d.delivers, true) AS delivers, d.rate_minor
      FROM marketing_service_areas a LEFT JOIN shop_delivery_areas d ON d.area_key = a.key
     WHERE lower(a.name) = lower(${place}) OR lower(a.name) = lower(${`${place} District`}) LIMIT 1`);
  const row = rows[0];
  return row ? { name: String(row.name), region: String(row.region), delivers: row.delivers === true, rateMinor: row.rate_minor == null ? null : Number(row.rate_minor) } : null;
}

/** What a customer pays for delivery to a place, asked of the same code checkout uses, with the reasons. */
export async function deliveryPrice(db: Db, place: string, basket: Basket): Promise<ToolResult> {
  const area = CAPITAL.test(place) ? null : await areaNamed(db, place);
  const state = (area?.region ?? place).replace(/\s+state$/i, '');
  const region = CAPITAL.test(state) ? 'FCT' : state;
  const [stored, main, settings, rules] = await Promise.all([loadShippingZonesForCheckout(db), activeCourier(db), getLogisticsSettings(db).catch(() => null), loadDeliveryRules(db)]);
  const choices = settings?.courierChoice ? checkoutCouriers(settings) : [];
  const choosing = choices.length > 0;
  const courier = choosing ? choices[0]! : settings?.courierChoice ? 'manual' : main;
  const zone = zoneFor(stored.length ? stored : DEFAULT_SHIPPING_ZONES, 'NG', region);
  const where = `${area ? `${area.name}, ` : ''}${region === 'FCT' ? 'Abuja (FCT)' : state}`;
  const byArea = rules.addressMode === 'district';
  const refused = serviceRefusal(rules, 'NG', region) !== null || (byArea && area?.delivers === false);

  /* Only Terminal is told what the box weighs. The others are priced on the items alone. */
  const packagingKg = courier === 'terminal' ? (settings?.packaging.weightKg ?? 0) : 0;
  const grams = (basket.grams ?? DEFAULT_ITEM_GRAMS) * basket.qty + Math.round(packagingKg * 1000);
  const billed = courier === 'fez' ? `${Math.max(1, Math.ceil(grams / 1000))} kg` : kilos(grams);
  const goods = basketGrams([{ id: 'loopy', variantId: 'loopy', qty: basket.qty }], new Map([['loopy', basket.grams]]), 0);
  const fixed = shippingOptionsFor(zone, SHOP_CURRENCY, goods, byArea ? area?.rateMinor ?? null : null).map((o) => ({ label: o.label, amount: naira(o.amount.amount) }));
  const byWeight = zone.options.filter((o) => o.perKgMinor).map((o) => `${zone.options.length > 1 ? `${o.label}: ` : ''}the fixed price covers ${o.includedKg} kg, then each extra kilogram, rounded up, adds ${naira(o.perKgMinor!)}.`);
  const fixedWords = fixed.length === 1 ? fixed[0]!.amount : fixed.map((o) => `${o.label} ${o.amount}`).join(', ') || 'Not set';

  const name = choosing ? 'your couriers' : PROVIDER_LABEL[courier];
  const charges = choosing ? choices.some((id) => QUOTE_IS_CHARGED[id]) : courier !== 'manual' && QUOTE_IS_CHARGED[courier];
  const asked = refused || courier === 'manual' || charges
    ? null
    : await courierShippingOptions(db, {
        lines: [{ id: 'loopy', variantId: 'loopy', qty: basket.qty }],
        address: { name: 'Customer', line1: area?.name ?? state, line2: null, city: area?.name ?? state, region, postalCode: null, countryCode: 'NG', phone: null },
        currency: SHOP_CURRENCY,
        taxable: zone.shippingTaxable,
        catalog: {
          quote: async () => ({ title: basket.title, sku: 'loopy', price: { amount: 100_000, currency: SHOP_CURRENCY }, shippingWeightGrams: basket.grams }),
        } as unknown as CatalogPort,
      });
  const live = asked?.kind === 'quoted' ? asked.options.map((o) => (choosing ? `${o.label} ${naira(o.amount.amount)}` : naira(o.amount.amount))).join(', ') : null;
  const pays = refused ? 'Not delivered here' : asked?.kind === 'refused' ? 'The courier will not take it' : courier === 'manual' ? fixedWords : (live ?? (charges ? 'Not checked' : fixedWords));

  const how = [
    refused && 'The shop is set not to deliver here, so checkout refuses the address.',
    courier === 'manual'
      ? `No courier is switched on, so checkout charges the fixed price for the ${zone.label} zone.`
      : choosing
      ? `Customers choose their courier at checkout. Each of ${choices.map((id) => PROVIDER_LABEL[id]).join(', ')} is asked for a price by where it goes and the weight, rounded up to the next ${naira(ROUND_UP_TO_MINOR)}.`
      : `${name} is switched on, so checkout asks ${name} for the price by the state it goes to and the weight, then rounds it up to the next ${naira(ROUND_UP_TO_MINOR)}.`,
    byWeight.length > 0 ? byWeight.join(' ') : 'The fixed price is the same whatever the order weighs.',
    courier !== 'manual' && `The weight is all the items added up${packagingKg ? ` plus ${kilos(packagingKg * 1000)} of packaging` : ', without the packaging'}. An item with no weight saved counts as ${kilos(DEFAULT_ITEM_GRAMS)}.`,
    courier !== 'manual' && `If ${name} ${choosing ? 'give' : 'gives'} no price in time, checkout charges the fixed price instead.`,
    charges && `${choosing ? 'One of your couriers' : name} charges the shop for every price check, so it was not asked just now. Unless checkout prices were switched on for it, customers pay the fixed price.`,
    courier !== 'manual' && !charges && !refused && asked === null && `${choosing ? 'Your couriers' : name} gave no price just now, so a customer checking out now would pay the fixed price.`,
    byArea
      ? area?.rateMinor != null && `${area.name} has its own fixed price, which is used in place of the zone's.`
      : 'Checkout asks for the state and not the area, so every part of a state costs the same and prices set under Delivery areas are not used.',
    zone.taxRateBps > 0 && `${zone.taxLabel} of ${zone.taxRateBps / 100}% is added to the items${zone.shippingTaxable ? ' and to delivery' : ', not to delivery'}.`,
    settings?.combineShipping && 'If the customer has an earlier paid order to the same address that has not left yet, this can go in the same parcel and they pay only what the bigger parcel costs extra.',
    settings?.autoBookFrom != null && 'Paid orders are booked with the courier automatically.',
  ].filter((line): line is string => Boolean(line));

  const what = `${basket.qty} x ${basket.title}${basket.grams === null ? ' (no weight saved)' : `, ${kilos(basket.grams)} each`}`;
  const rows = [
    { label: 'A customer pays now', value: pays, total: true },
    { label: 'Priced by', value: courier === 'manual' ? 'Your fixed prices' : choosing ? 'The courier the customer picks' : name },
    { label: 'Order used', value: what },
    ...(courier === 'manual' ? [] : [{ label: 'Weight sent to the courier', value: billed }, { label: `If ${name} ${choosing ? 'give' : 'gives'} no price`, value: fixedWords }]),
  ];
  return {
    data: { deliveryTo: where, zone: zone.label, figures: rows, howItIsWorkedOut: how },
    block: { kind: 'stats', title: `Delivery to ${where}`, period: 'As checkout prices it now', rows },
  };
}
