import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { fezStateName } from '../logistics/address';

/**
 * SHIPPING MATCHING — deciding which unbooked parcels are the SAME physical
 * delivery (spec docs/superpowers/specs/2026-12-24-shipping-matching-design.md).
 *
 * The owner's case: one customer places an order for three items at 3pm and a
 * second order to the same address at 4pm. Until a courier has been booked, those
 * are two parcels that should have been one box. This file answers the two
 * questions the admin needs — "is there another unbooked parcel that belongs with
 * this one?" and "which groups can I offer to combine?" — and nothing else.
 * Combining, ungrouping and the courier fan-out live in `repo/shipment-groups.ts`;
 * the booking itself lives in `logistics/service.ts`.
 *
 * WHY A NORMALISED KEY AND NOT A FUZZY MATCH. Two orders combine if and only if
 * they ship to the SAME place under the SAME customer email. That is string
 * equality once the noise is removed — case, surrounding whitespace, punctuation,
 * a phone-style postcode cased differently, "Abuja" versus "FCT". Anything looser
 * risks putting two different customers' parcels in one box, which is worse than
 * the two-delivery inefficiency this exists to fix. So the rule is deliberately
 * conservative: an exact match on email plus the delivery address, and a staff
 * member makes the call.
 */

/** The address fields a parcel is judged on. */
export interface MatchAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string | null;
}

/** The JS half of the SQL normalisation below: lowercase, punctuation to spaces,
 *  whitespace collapsed. Kept in one place so a key recorded on a group can be
 *  compared with a freshly read order without drift. */
const normText = (value: string | null | undefined): string =>
  (value ?? '').trim().toLowerCase().replace(/[.,#/-]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Email local parts are not address text: punctuation can distinguish two real
 *  mailboxes, so only case and surrounding whitespace are folded. */
const normEmail = (value: string | null | undefined): string =>
  (value ?? '').trim().toLowerCase();

/** `fezStateName` is the courier-facing spelling; matching needs only its folded
 *  form, including the Abuja/FCT aliases the approved spec calls out. */
const normState = (value: string | null): string => {
  const folded = fezStateName(value ?? '').toLowerCase().replace(/\s+state$/, '');
  return ['abuja', 'fct', 'federal capital territory', 'abuja fct', 'fct abuja', 'abuja (fct)'].includes(folded)
    ? 'fct'
    : folded;
};

/**
 * The stable identity of "the same delivery". Two parcels with the same key may
 * combine. The order of the joined fields is fixed, and an absent field is the
 * empty string rather than a dropped segment, so a missing `line2` never shifts
 * the fields after it into a different slot. A destination without a street line
 * or without a city/region is not matchable: there is not enough information to
 * prove two orders are going to the same place.
 */
export function matchKeyOf(
  email: string | null | undefined,
  raw: Record<string, unknown> | null | undefined,
): string | null {
  const a = addressOf(raw);
  const normalizedEmail = normEmail(email);
  const line1 = normText(a.line1);
  const city = normText(a.city);
  const region = normText(a.region);
  if (normalizedEmail === '' || line1 === '' || (city === '' && region === '')) return null;
  const country = (a.countryCode?.trim() || 'NG').toUpperCase();
  return [
    normalizedEmail,
    line1,
    normText(a.line2),
    city,
    normState(region || city),
    country,
  ].join('|');
}

/** Narrow the opaque `shipping_address` jsonb to the fields the key is built from. */
export function addressOf(raw: Record<string, unknown> | null | undefined): MatchAddress {
  const r = raw ?? {};
  const countryCode = typeof r.countryCode === 'string' ? r.countryCode.trim() : '';
  const country = typeof r.country === 'string' ? r.country.trim() : '';
  return {
    line1: typeof r.line1 === 'string' ? r.line1 : null,
    line2: typeof r.line2 === 'string' ? r.line2 : null,
    city: typeof r.city === 'string' ? r.city : null,
    region: typeof r.region === 'string' ? r.region : null,
    postalCode:
      typeof r.postalCode === 'string' ? r.postalCode : typeof r.postal_code === 'string' ? r.postal_code : null,
    countryCode: countryCode || country || null,
  };
}

/** SQL mirror of `normText`, used by both candidate queries so a parcel the
 *  operator is told matches is one the combine endpoint will then accept. */
const textSql = (value: SQL): SQL => sql`lower(trim(regexp_replace(trim(regexp_replace(coalesce(${value}::text, ''), '[.,#/-]+', ' ', 'g')), '[[:space:]]+', ' ', 'g')))`;

/** SQL mirror of `normEmail`; deliberately does not strip punctuation. */
const emailSql = (value: SQL): SQL => sql`lower(trim(coalesce(${value}::text, '')))`;

/** SQL mirror of `normState`; the FCT aliases are the ones `fezStateName` folds. */
const stateSql = (value: SQL): SQL => {
  const folded = sql`regexp_replace(${textSql(value)}, '[[:space:]]+state$', '')`;
  return sql`CASE
    WHEN ${folded} IN ('abuja', 'fct', 'federal capital territory', 'abuja fct', 'fct abuja', 'abuja (fct)')
      THEN 'fct'
    ELSE ${folded}
  END`;
};

/** The same key as `matchKeyOf`, expressed over an order row's email/address. */
export function matchKeyExpression(email: SQL, address: SQL): SQL {
  const region = sql`nullif(${textSql(sql`${address}->>'region'`)}, '')`;
  const city = sql`nullif(${textSql(sql`${address}->>'city'`)}, '')`;
  const country = sql`upper(coalesce(
    nullif(trim(${address}->>'countryCode'), ''),
    nullif(trim(${address}->>'country'), ''),
    'NG'
  ))`;
  const normalizedEmail = sql`nullif(${emailSql(email)}, '')`;
  return sql`${normalizedEmail} || '|' ||
    ${textSql(sql`${address}->>'line1'`)} || '|' ||
    ${textSql(sql`${address}->>'line2'`)} || '|' ||
    ${textSql(sql`${address}->>'city'`)} || '|' ||
    ${stateSql(sql`coalesce(${region}, ${city}, '')`)} || '|' ||
    ${country}`;
}

/** A parcel is combinable only while it is physically still here and unspoken-for:
 *  `pending`, and either never booked or booked from a state the courier has let go
 *  of (a draft, a cancel, a failure, a return). This is the same `REBOOKABLE` set the
 *  booking guard in `repo/courier.ts` uses — a parcel with a live waybill is already
 *  on its way and cannot be pulled back into another box. */
export const COMBINABLE = sql`(f.status = 'pending' AND (f.provider_ref IS NULL OR f.courier_state IN ('draft', 'cancelled', 'failed', 'returned')))`;

/** A grouped parcel is combinable only when EVERY member is still pending and
 *  rebookable. Without this, a third order could join a group whose sibling has
 *  already shipped even though the row used for the match itself looks pending. */
export const GROUP_COMBINABLE = sql`(
  f.shipment_group_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM shop_fulfillments gf
     WHERE gf.shipment_group_id = f.shipment_group_id
       AND (gf.status <> 'pending' OR (gf.provider_ref IS NOT NULL
            AND gf.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned')))
  )
)`;

/** A remaining quantity that still needs a fulfillment. */
const REMAINING_QTY = sql`COALESCE((
  SELECT sum(greatest(ol.qty - ol.fulfilled_qty, 0))
    FROM shop_order_lines ol WHERE ol.order_id = o.id
), 0)`;

/** A remaining mystery-box line whose free fills do not cover it. The combine
 *  endpoint refuses `create_fulfillment` for such an order with `box_not_filled`,
 *  the same invariant `createFulfillment` enforces in its guarded INSERT. */
const UNFILLED_BOX = sql`EXISTS (
  SELECT 1 FROM shop_order_lines ol
    JOIN shop_variants v ON v.id = ol.variant_id
    JOIN shop_products p ON p.id = v.product_id
   WHERE ol.order_id = o.id AND ol.qty > ol.fulfilled_qty
     AND p.box_mode IS NOT NULL
     AND (ol.qty - ol.fulfilled_qty) > (
       SELECT count(*) FROM shop_box_fills bf
         LEFT JOIN shop_fulfillments pf ON pf.id = bf.fulfillment_id
        WHERE bf.order_line_id = ol.id
          AND (bf.fulfillment_id IS NULL OR pf.status = 'cancelled')
     )
)`;

/** The same invariant as `createFulfillment`, read before a combine so the UI can
 *  disable an unfilled box rather than discovering it after submitting. */
export async function hasUnfilledBox(db: Db, orderId: string): Promise<boolean> {
  const res = await db.execute(sql`SELECT ${UNFILLED_BOX} AS unfilled FROM shop_orders o WHERE o.id = ${orderId}`);
  const value = res.rows[0]?.unfilled;
  return value === true || value === 't';
}

/** One actionable partner for an order: either an existing pending parcel to
 *  attach, or the remaining goods that need a new fulfillment in the group. */
export interface ShippingMatch {
  orderId: string;
  orderNumber: string;
  email: string;
  placedAt: number;
  /** Quantity in the attached parcel, or in the remaining goods when no parcel exists. */
  itemCount: number;
  remainingQty: number;
  fulfillmentId: string | null;
  shipmentGroupId: string | null;
  /** False when remaining goods include an unfilled mystery box. */
  canCreateFulfillment: boolean;
  unfilledBox: boolean;
}

const toMatch = (row: Record<string, unknown>): ShippingMatch => {
  const remainingQty = Number(row.remaining_qty ?? 0);
  const unfilledBox = row.unfilled_box === true || row.unfilled_box === 't';
  return {
    orderId: String(row.order_id),
    orderNumber: String(row.order_number),
    email: String(row.email),
    placedAt: Number(row.placed_at),
    itemCount: Number(row.item_count ?? 0),
    remainingQty,
    fulfillmentId: row.fulfillment_id == null ? null : String(row.fulfillment_id),
    shipmentGroupId: row.shipment_group_id == null ? null : String(row.shipment_group_id),
    canCreateFulfillment: remainingQty > 0 && !unfilledBox,
    unfilledBox,
  };
};

/**
 * The other unbooked parcels that share this order's delivery, newest order first.
 * Read live rather than from a stored key: an address edited after the order was
 * placed must not keep matching on the old value. An order with several pending
 * parcels appears once per parcel, because the operator is choosing which physical
 * parcel joins the box; an order with no parcel appears once with a null id.
 */
export async function findShippingMatches(db: Db, orderId: string): Promise<ShippingMatch[]> {
  const res = await db.execute(sql`
    WITH base AS (
      SELECT o.id, o.email, o.shipping_address,
             ${matchKeyExpression(sql`o.email`, sql`o.shipping_address`)} AS match_key
        FROM shop_orders o WHERE o.id = ${orderId}
          AND o.source = 'online' AND o.status IN ('paid', 'partially_refunded')
    )
    SELECT o.id AS order_id, o.order_number, o.email, o.placed_at,
           f.id AS fulfillment_id, f.shipment_group_id,
           COALESCE((
             SELECT sum(fl.qty) FROM shop_fulfillment_lines fl WHERE fl.fulfillment_id = f.id
           ), 0) AS item_count,
           ${REMAINING_QTY} AS remaining_qty,
           ${UNFILLED_BOX} AS unfilled_box
      FROM shop_orders o
      JOIN base b ON ${matchKeyExpression(sql`o.email`, sql`o.shipping_address`)} = b.match_key
      LEFT JOIN LATERAL (
        SELECT pf.id, pf.shipment_group_id, pf.created_at
          FROM shop_fulfillments pf
         WHERE pf.order_id = o.id
           AND pf.status = 'pending'
           AND (pf.provider_ref IS NULL OR pf.courier_state IN ('draft', 'cancelled', 'failed', 'returned'))
           AND (pf.shipment_group_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM shop_fulfillments gf
              WHERE gf.shipment_group_id = pf.shipment_group_id
                AND (gf.status <> 'pending' OR (gf.provider_ref IS NOT NULL
                     AND gf.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned')))
           ))
           AND NOT EXISTS (
             SELECT 1 FROM shop_fulfillments other
              WHERE other.order_id = o.id AND other.status <> 'cancelled'
                AND other.shipment_group_id IS NOT NULL
                AND other.shipment_group_id IS DISTINCT FROM pf.shipment_group_id
           )
        UNION ALL
        SELECT NULL::text, NULL::text, NULL::bigint
         WHERE ${REMAINING_QTY} > 0
           AND NOT EXISTS (
             SELECT 1 FROM shop_fulfillments other
              WHERE other.order_id = o.id AND other.status <> 'cancelled'
                AND other.shipment_group_id IS NOT NULL
           )
      ) f ON true
     WHERE o.id <> b.id
       AND o.source = 'online'
       AND o.status IN ('paid', 'partially_refunded')
       AND ${textSql(sql`o.shipping_address->>'line1'`)} <> ''
       AND (${textSql(sql`o.shipping_address->>'city'`)} <> ''
            OR ${textSql(sql`o.shipping_address->>'region'`)} <> '')
       AND ${matchKeyExpression(sql`o.email`, sql`o.shipping_address`)} IS NOT NULL
     ORDER BY o.placed_at DESC, f.created_at ASC NULLS LAST, f.id ASC NULLS LAST`);
  return res.rows.map(toMatch);
}

export interface ShippingCluster {
  matchKey: string;
  orders: ShippingMatch[];
}

/**
 * Every combinable cluster in the shop, for the Orders list banner. The SQL keeps
 * only keys with two or more DISTINCT orders before applying the caller's limit,
 * so a long tail of singleton destinations cannot crowd a real match out of the
 * page. A cluster is reported by its key plus the actionable member parcels; the
 * operator opens one and presses Combine.
 */
export async function listShippingClusters(db: Db, limit: number): Promise<ShippingCluster[]> {
  const res = await db.execute(sql`
    WITH candidates AS (
      SELECT o.id AS order_id, o.order_number, o.email, o.placed_at,
             f.id AS fulfillment_id, f.shipment_group_id,
             COALESCE((
               SELECT sum(fl.qty) FROM shop_fulfillment_lines fl WHERE fl.fulfillment_id = f.id
             ), 0) AS item_count,
             ${REMAINING_QTY} AS remaining_qty,
             ${UNFILLED_BOX} AS unfilled_box,
             ${matchKeyExpression(sql`o.email`, sql`o.shipping_address`)} AS match_key
        FROM shop_orders o
        LEFT JOIN LATERAL (
          SELECT pf.id, pf.shipment_group_id
            FROM shop_fulfillments pf
           WHERE pf.order_id = o.id
             AND pf.status = 'pending'
             AND (pf.provider_ref IS NULL OR pf.courier_state IN ('draft', 'cancelled', 'failed', 'returned'))
             AND (pf.shipment_group_id IS NULL OR NOT EXISTS (
               SELECT 1 FROM shop_fulfillments gf
                WHERE gf.shipment_group_id = pf.shipment_group_id
                  AND (gf.status <> 'pending' OR (gf.provider_ref IS NOT NULL
                       AND gf.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned')))
             ))
             AND NOT EXISTS (
               SELECT 1 FROM shop_fulfillments other
                WHERE other.order_id = o.id AND other.status <> 'cancelled'
                  AND other.shipment_group_id IS NOT NULL
                  AND other.shipment_group_id IS DISTINCT FROM pf.shipment_group_id
             )
          UNION ALL
          SELECT NULL::text, NULL::text
           WHERE ${REMAINING_QTY} > 0
             AND NOT EXISTS (
               SELECT 1 FROM shop_fulfillments other
                WHERE other.order_id = o.id AND other.status <> 'cancelled'
                  AND other.shipment_group_id IS NOT NULL
             )
        ) f ON true
       WHERE o.source = 'online'
         AND o.status IN ('paid', 'partially_refunded')
         AND ${textSql(sql`o.shipping_address->>'line1'`)} <> ''
         AND (${textSql(sql`o.shipping_address->>'city'`)} <> ''
              OR ${textSql(sql`o.shipping_address->>'region'`)} <> '')
         AND ${matchKeyExpression(sql`o.email`, sql`o.shipping_address`)} IS NOT NULL
    ), keys AS (
      SELECT match_key FROM candidates
       GROUP BY match_key
      HAVING count(DISTINCT order_id) >= 2
        AND bool_or(shipment_group_id IS NULL AND (fulfillment_id IS NOT NULL OR (remaining_qty > 0 AND NOT unfilled_box)))
       ORDER BY min(placed_at) DESC
       LIMIT ${limit}
    )
    SELECT c.* FROM candidates c JOIN keys k ON k.match_key = c.match_key
     ORDER BY c.match_key, c.placed_at, c.fulfillment_id ASC NULLS LAST`);

  const byKey = new Map<string, ShippingMatch[]>();
  for (const row of res.rows) {
    const key = String(row.match_key);
    const bucket = byKey.get(key) ?? [];
    bucket.push(toMatch(row));
    byKey.set(key, bucket);
  }
  return [...byKey]
    .map(([matchKey, orders]) => ({ matchKey, orders }))
    .filter((cluster) =>
      new Set(cluster.orders.map((order) => order.orderId)).size >= 2 &&
      cluster.orders.some((order) =>
        order.shipmentGroupId === null &&
        (order.fulfillmentId !== null || (order.remainingQty > 0 && !order.unfilledBox)),
      ),
    );
}
