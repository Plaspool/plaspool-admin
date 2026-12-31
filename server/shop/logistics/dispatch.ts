import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { toEpochMs } from '../../db/client';
import { loadTemplates } from '../../email/system-templates';
import { hasUnfilledBox } from '../orders/matching';
import { createFulfillment, listFulfillments, readFulfillment } from '../orders/repo/fulfillments';
import { readOrder, type OrderRead } from '../orders/repo/orders';
import { listShipmentGroupMembers } from '../orders/repo/shipment-groups';
import { queueShipByHandEmail } from '../orders/staff-mail';
import { joinEarlierOrder, travelsTogether, unbooked } from '../orders/waiting';
import type { ResolvedLogisticsDeps } from './deps';
import { carrierKey } from './option-id';
import { isOffered, LogisticsError, PROVIDER_IDS, PROVIDER_LABEL } from './port';
import type { ProviderId } from './port';
import { getLogisticsSettings } from './repo';
import type { LogisticsSettings } from './repo';
import { bookParcel, followsOrder, naira, quoteParcel, type Refusal } from './service';

/** Longer than any courier takes to answer. After this the booking is not coming back. */
const LOST_AFTER_MS = 15 * 60_000;
/** How long a shopper has to pay after seeing a price that shares an earlier parcel. */
const HOLD_FOR_CHECKOUT_MS = 30 * 60_000;
const BOX_WAIT_MS = 48 * 60 * 60_000;
const REFUND_WAIT_MS = 3 * 24 * 60 * 60_000;
const SWITCHED_OFF = 'Automatic booking was turned off before this order was booked.';
const MAX_TRIES = 3;
const BOOKINGS_PER_RUN = 5;
const RUN_BUDGET_MS = 20_000;

export interface DispatchSummary {
  joined: number;
  booked: number;
  failed: number;
}

const idList = (ids: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/** Hands an order to the team: it shows in the admin and an email goes out. */
export async function askStaffToShip(
  db: Db,
  orderIds: readonly string[],
  reason: string,
  message: string,
  now: number,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_order_dispatches (order_id, state, reason, message, updated_at)
    SELECT x, 'failed', ${reason}, ${message}, ${now} FROM ${idList(orderIds)} AS t(x)
    ON CONFLICT (order_id) DO UPDATE
      SET state = 'failed', reason = EXCLUDED.reason, message = EXCLUDED.message, updated_at = EXCLUDED.updated_at`);
  const templates = await loadTemplates(db);
  /* One email for the parcel, named after an order that still has to go. */
  const live = await db.execute(sql`
    SELECT id FROM shop_orders WHERE id IN ${idList(orderIds)} AND status IN ('paid', 'partially_refunded', 'fulfilled')
     ORDER BY paid_at ASC, id ASC LIMIT 1`);
  if (live.rows[0]) await queueShipByHandEmail(db, String(live.rows[0].id), reason, message, now, templates);
}

/** Bookings happening right now. Nothing else may change these orders until the courier answers. */
export async function bookingNow(db: Db, orderIds: readonly string[], now: number): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM shop_order_dispatches
     WHERE order_id IN ${idList(orderIds)} AND state = 'booking' AND updated_at > ${now - LOST_AFTER_MS} LIMIT 1`);
  return res.rows.length > 0;
}

/** Orders that were promised an automatic booking go to the team when it is switched off. */
export async function handOverWaiting(db: Db, from: number, now: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_order_dispatches (order_id, state, reason, message, updated_at)
    SELECT o.id, 'failed', 'switched_off', ${SWITCHED_OFF}, ${now}
      FROM shop_orders o
     WHERE o.source = 'online' AND o.status IN ('paid', 'partially_refunded') AND o.paid_at >= ${from}
       AND NOT EXISTS (SELECT 1 FROM shop_fulfillments f
                        WHERE f.order_id = o.id AND f.status <> 'cancelled'
                          AND (f.status <> 'pending' OR f.tracking_number IS NOT NULL OR f.carrier IS NOT NULL
                               OR (f.provider_ref IS NOT NULL AND f.courier_state <> 'draft')))
    ON CONFLICT (order_id) DO UPDATE
      SET state = 'failed', reason = EXCLUDED.reason, message = EXCLUDED.message, updated_at = EXCLUDED.updated_at
      WHERE shop_order_dispatches.state = 'retry'`);
}

async function setState(db: Db, orderIds: readonly string[], state: 'booked' | 'retry', now: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_order_dispatches (order_id, state, attempts, updated_at)
    SELECT x, ${state}, ${state === 'retry' ? 1 : 0}::integer, ${now} FROM ${idList(orderIds)} AS t(x)
    ON CONFLICT (order_id) DO UPDATE
      SET state = EXCLUDED.state, reason = NULL, message = NULL,
          attempts = shop_order_dispatches.attempts + EXCLUDED.attempts, updated_at = EXCLUDED.updated_at`);
}

/** Takes every order in the parcel, or none of them. */
async function claim(db: Db, orderIds: readonly string[], now: number): Promise<boolean> {
  const res = await db.execute(sql`
    INSERT INTO shop_order_dispatches (order_id, state, updated_at)
    SELECT x, 'booking', ${now} FROM ${idList(orderIds)} AS t(x)
     WHERE NOT EXISTS (SELECT 1 FROM shop_order_dispatches d
                        WHERE d.order_id IN ${idList(orderIds)} AND d.state <> 'retry')
     ORDER BY x
    ON CONFLICT (order_id) DO UPDATE SET state = 'booking', updated_at = EXCLUDED.updated_at
      WHERE shop_order_dispatches.state = 'retry'
    RETURNING order_id`);
  return res.rows.length === orderIds.length;
}

/** Gives a claimed parcel back to the queue, or to the team if automatic booking was switched off meanwhile. */
async function putBack(db: Db, orderIds: readonly string[], tried: boolean, now: number): Promise<void> {
  const settings = await getLogisticsSettings(db).catch(() => null);
  if (settings && settings.autoBookFrom === null) {
    await askStaffToShip(db, orderIds, 'switched_off', SWITCHED_OFF, now);
  } else if (tried) {
    await setState(db, orderIds, 'retry', now);
  } else {
    await db.execute(sql`
      UPDATE shop_order_dispatches SET state = 'retry', updated_at = ${now}
       WHERE order_id IN ${idList(orderIds)} AND state = 'booking'`);
  }
}

export async function ordersInParcel(db: Db, fulfillmentId: string): Promise<string[]> {
  const read = await readFulfillment(db, fulfillmentId);
  if (!read) return [];
  const group = read.fulfillment.shipmentGroupId;
  if (group === null) return [read.fulfillment.orderId];
  return [...new Set((await listShipmentGroupMembers(db, group)).map((member) => member.orderId))];
}

/**
 * Staff are booking this parcel themselves. It is locked the same way the job
 * locks it, so nobody else can book it meanwhile. `null` means it is locked
 * already. `release` puts back exactly what was there.
 */
export async function takeOver(
  db: Db,
  fulfillmentId: string,
  now: number,
): Promise<{ release: () => Promise<void>; done: () => Promise<void> } | null> {
  const ids = await ordersInParcel(db, fulfillmentId);
  if (ids.length === 0) return { release: async () => {}, done: async () => {} };
  const auto = (await getLogisticsSettings(db).catch(() => null))?.autoBookFrom ?? null;
  const locked = sql`d.state = 'booking' AND d.updated_at >= ${now - LOST_AFTER_MS}`;
  const res = await db.execute(sql`
    WITH before AS (
      SELECT d.order_id, d.state, d.reason, d.message, d.updated_at FROM shop_order_dispatches d WHERE d.order_id IN ${idList(ids)}
    ), taken AS (
      INSERT INTO shop_order_dispatches (order_id, state, updated_at)
      SELECT x, 'booking', ${now} FROM ${idList(ids)} AS t(x)
       WHERE NOT EXISTS (SELECT 1 FROM shop_order_dispatches d WHERE d.order_id IN ${idList(ids)} AND ${locked})
       ORDER BY x
      ON CONFLICT (order_id) DO UPDATE SET state = 'booking', updated_at = EXCLUDED.updated_at
        WHERE shop_order_dispatches.state <> 'booking' OR shop_order_dispatches.updated_at < ${now - LOST_AFTER_MS}
      RETURNING order_id
    )
    SELECT taken.order_id, before.state, before.reason, before.message, before.updated_at
      FROM taken LEFT JOIN before ON before.order_id = taken.order_id`);
  const release = async () => {
    for (const row of res.rows) {
      const mine = sql`order_id = ${String(row.order_id)} AND state = 'booking' AND updated_at = ${now}`;
      await db.execute(row.state == null
        ? sql`DELETE FROM shop_order_dispatches WHERE ${mine}`
        : row.state === 'booking'
          ? sql`UPDATE shop_order_dispatches SET updated_at = ${toEpochMs(row.updated_at)} WHERE ${mine}`
          : sql`
              UPDATE shop_order_dispatches
                 SET state = ${String(row.state)}, reason = ${row.reason ?? null}::text,
                     message = ${row.message ?? null}::text, updated_at = ${toEpochMs(row.updated_at)}
               WHERE ${mine}`);
    }
    /* Switched off while the courier was thinking: these orders were locked, so the handover missed them. */
    if (auto !== null && (await getLogisticsSettings(db).catch(() => null))?.autoBookFrom === null) {
      await handOverWaiting(db, auto, now);
    }
  };
  if (res.rows.length < ids.length) {
    await release();
    return null;
  }
  return {
    release,
    done: async () => {
      await db.execute(sql`
        UPDATE shop_order_dispatches SET state = ${auto === null ? 'handled' : 'booked'}, reason = NULL, message = NULL
         WHERE order_id IN ${idList(ids)} AND state = 'booking' AND updated_at = ${now}`);
    },
  };
}

/** Staff tried to book and it did not work. The parcel must not be lost, or booked again by the job. */
export async function afterFailedAttempt(
  db: Db,
  fulfillmentId: string,
  taken: { release: () => Promise<void> },
  clearNo: boolean,
  now: number,
): Promise<void> {
  await taken.release();
  if (clearNo) return;
  const settings = await getLogisticsSettings(db).catch(() => null);
  if (settings?.autoBookFrom == null) return;
  const ids = await ordersInParcel(db, fulfillmentId);
  await askStaffToShip(db, ids, 'unknown', mayBeBooked('the courier'), now);
}

/** Whether the courier clearly said no, so nothing was booked. */
export const saidNo = (err: unknown): boolean =>
  err instanceof LogisticsError
  && ['provider_rejected', 'address_incomplete', 'not_supported', 'not_configured'].includes(err.code)
  && !/may already be booked/i.test(err.message);

/** Staff will send this one themselves, and everything that shares its parcel. */
export async function leaveToStaff(db: Db, orderId: string, now: number): Promise<boolean> {
  const active = (await listFulfillments(db, orderId)).find((f) => f.status !== 'cancelled');
  const ids = active ? await ordersInParcel(db, active.id) : [orderId];
  const res = await db.execute(sql`
    INSERT INTO shop_order_dispatches (order_id, state, updated_at)
    SELECT x, 'handled', ${now} FROM ${idList(ids)} AS t(x)
     WHERE NOT EXISTS (SELECT 1 FROM shop_order_dispatches d WHERE d.order_id IN ${idList(ids)} AND d.state = 'booking')
     ORDER BY x
    ON CONFLICT (order_id) DO UPDATE SET state = 'handled', updated_at = EXCLUDED.updated_at
      WHERE shop_order_dispatches.state <> 'booking'
    RETURNING order_id`);
  return res.rows.length === ids.length;
}

const NEEDS_SHIPPING = sql`d.state = 'failed' AND o.status IN ('paid', 'partially_refunded', 'fulfilled')
  AND NOT EXISTS (
    SELECT 1 FROM shop_fulfillments f
     WHERE f.order_id = o.id
       AND (f.status = 'delivered'
            OR (f.status = 'shipped' AND COALESCE(f.courier_state, '') NOT IN ('cancelled', 'failed', 'returned'))
            OR (f.status = 'pending' AND f.provider_ref IS NOT NULL
                AND f.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned'))))`;

export interface ShipByHand {
  orderId: string;
  orderNumber: string;
  message: string;
  at: number;
}

/** Paid orders the automatic booking gave up on that still have not been sent. */
export async function listShipByHand(db: Db, limit = 10): Promise<ShipByHand[]> {
  const res = await db.execute(sql`
    SELECT o.id, o.order_number, d.message, d.updated_at
      FROM shop_order_dispatches d JOIN shop_orders o ON o.id = d.order_id
     WHERE ${NEEDS_SHIPPING}
     ORDER BY d.updated_at DESC, o.id ASC LIMIT ${limit}`);
  return res.rows.map((row) => ({
    orderId: String(row.id),
    orderNumber: String(row.order_number),
    message: String(row.message ?? ''),
    at: toEpochMs(row.updated_at),
  }));
}

export interface OrderDelivery {
  provider: ProviderId | null;
  /** The courier in the customer's words, such as "DHL" or "Fez Delivery". */
  label: string | null;
  quoteMinor: number | null;
  combineWith: { orderId: string; orderNumber: string } | null;
  savedMinor: number;
  /** Set while the order needs somebody to ship it. */
  shipByHand: string | null;
  /** When this order will be booked by itself, if it will be. */
  autoBookAt: number | null;
}

export async function orderDelivery(db: Db, read: OrderRead): Promise<OrderDelivery> {
  const { order } = read;
  const [settings, res] = await Promise.all([
    getLogisticsSettings(db).catch(() => null),
    db.execute(sql`
      SELECT d.state, d.message, p.order_number AS partner, COALESCE(${NEEDS_SHIPPING}, false) AS stuck
        FROM shop_orders o
        LEFT JOIN shop_order_dispatches d ON d.order_id = o.id
        LEFT JOIN shop_orders p ON p.id = o.combine_with_order_id
       WHERE o.id = ${order.id}`),
  ]);
  const row = res.rows[0];
  const provider = settings && followsOrder(settings)
    ? PROVIDER_IDS.find((id) => id === order.courierProvider) ?? null
    : null;
  const open = row?.state == null || row.state === 'retry';
  const active = open ? (await listFulfillments(db, order.id)).filter((f) => f.status !== 'cancelled') : [];
  const due = settings?.autoBookFrom != null && order.source === 'online' && order.status === 'paid'
    && order.paidAt !== null && order.paidAt >= settings.autoBookFrom
    && open && active.length <= 1 && active.every(unbooked);
  let paidLast = order.paidAt ?? 0;
  if (due && active[0]?.shipmentGroupId) {
    const members = await db.execute(sql`
      SELECT max(paid_at) AS at FROM shop_orders WHERE id IN ${idList(await ordersInParcel(db, active[0].id))}`);
    paidLast = Number(members.rows[0]?.at ?? paidLast);
  }
  return {
    provider,
    label: (provider && order.courierCarrier) ?? (provider ? PROVIDER_LABEL[provider] : null),
    quoteMinor: order.courierQuoteMinor,
    combineWith: order.combineWithOrderId && row?.partner != null
      ? { orderId: order.combineWithOrderId, orderNumber: String(row.partner) }
      : null,
    savedMinor: order.combineSavedMinor,
    shipByHand: row?.stuck === true ? String(row.message ?? '') : null,
    autoBookAt: due ? paidLast + settings!.autoBookWaitMinutes * 60_000 : null,
  };
}

/** Everything that keeps paid orders moving: joining parcels, then booking the ones that are due. */
export async function runDispatch(db: Db, deps: ResolvedLogisticsDeps, now: number): Promise<DispatchSummary> {
  const summary: DispatchSummary = { joined: 0, booked: 0, failed: 0 };
  const settings = await getLogisticsSettings(db).catch(() => null);
  if (!settings) return summary;
  await joinLeftovers(db, now, summary);
  await reportLostBookings(db, now, summary);
  await reportEndedBookings(db, now, summary);
  if (settings.autoBookFrom !== null) await bookDue(db, deps, settings, now, summary);
  return summary;
}

async function joinLeftovers(db: Db, now: number, summary: DispatchSummary): Promise<void> {
  const res = await db.execute(sql`
    SELECT o.id FROM shop_orders o
     WHERE o.combine_with_order_id IS NOT NULL AND o.status = 'paid'
       AND NOT EXISTS (SELECT 1 FROM shop_order_dispatches d WHERE d.order_id = o.id)
       AND NOT EXISTS (SELECT 1 FROM shop_fulfillments f WHERE f.order_id = o.id AND f.status <> 'cancelled')
     ORDER BY o.paid_at ASC, o.id ASC LIMIT 20`);
  for (const row of res.rows) {
    const orderId = String(row.id);
    const result = await joinEarlierOrder(db, orderId, now);
    if (result === 'joined') summary.joined += 1;
    if (result !== 'gone') continue;
    const read = await readOrder(db, orderId);
    summary.failed += 1;
    await askStaffToShip(
      db,
      [orderId],
      'not_combined',
      `The customer paid ${naira(read?.order.combineSavedMinor ?? 0)} less for delivery because this was to go with their earlier order, but that order is no longer waiting. It has to go on its own.`,
      now,
    );
  }
}

async function reportLostBookings(db: Db, now: number, summary: DispatchSummary): Promise<void> {
  const res = await db.execute(sql`
    SELECT order_id FROM shop_order_dispatches WHERE state = 'booking' AND updated_at < ${now - LOST_AFTER_MS} LIMIT 20`);
  for (const row of res.rows) {
    summary.failed += 1;
    await askStaffToShip(db, [String(row.order_id)], 'unknown', 'The booking stopped halfway. Check your courier account first, because this parcel may already be booked.', now);
  }
}

/** The courier called off or returned a parcel that nobody here has touched. */
async function reportEndedBookings(db: Db, now: number, summary: DispatchSummary): Promise<void> {
  const res = await db.execute(sql`
    SELECT d.order_id, f.id AS fulfillment_id, f.courier_state
      FROM shop_order_dispatches d
      JOIN shop_orders o ON o.id = d.order_id AND o.status IN ('paid', 'partially_refunded', 'fulfilled')
      JOIN shop_fulfillments f ON f.order_id = d.order_id AND f.status IN ('pending', 'shipped')
     WHERE d.state = 'booked' AND f.courier_state IN ('cancelled', 'failed', 'returned') LIMIT 20`);
  const gone = await db.execute(sql`
    SELECT d.order_id FROM shop_order_dispatches d
      JOIN shop_orders o ON o.id = d.order_id AND o.status IN ('paid', 'partially_refunded')
     WHERE d.state = 'booked'
       AND NOT EXISTS (SELECT 1 FROM shop_fulfillments f WHERE f.order_id = d.order_id AND f.status <> 'cancelled') LIMIT 20`);
  for (const row of gone.rows) {
    summary.failed += 1;
    await askStaffToShip(db, [String(row.order_id)], 'parcel_cancelled', 'The parcel for this order was cancelled after it was booked.', now);
  }
  const seen = new Set<string>();
  for (const row of res.rows) {
    if (seen.has(String(row.order_id))) continue;
    const ids = await ordersInParcel(db, String(row.fulfillment_id));
    ids.forEach((id) => seen.add(id));
    summary.failed += 1;
    const what = row.courier_state === 'cancelled' ? 'cancelled the booking' : row.courier_state === 'returned' ? 'is returning the parcel' : 'could not deliver the parcel';
    await askStaffToShip(db, ids, `courier_${row.courier_state}`, `The courier ${what}. It has to be sent again.`, now);
  }
}

async function bookDue(
  db: Db,
  deps: ResolvedLogisticsDeps,
  settings: LogisticsSettings,
  now: number,
  summary: DispatchSummary,
): Promise<void> {
  const started = Date.now();
  const res = await db.execute(sql`
    SELECT o.id FROM shop_orders o
     WHERE o.source = 'online' AND o.status IN ('paid', 'partially_refunded')
       AND o.paid_at >= ${settings.autoBookFrom} AND o.paid_at <= ${now - settings.autoBookWaitMinutes * 60_000}
       AND NOT EXISTS (SELECT 1 FROM shop_order_dispatches d WHERE d.order_id = o.id AND d.state <> 'retry')
     ORDER BY o.paid_at ASC, o.id ASC LIMIT 100`);
  let tried = 0;
  for (const row of res.rows) {
    if (tried >= BOOKINGS_PER_RUN || Date.now() - started > RUN_BUDGET_MS) return;
    const outcome = await bookOne(db, deps, settings, String(row.id), now);
    if (outcome === 'booked') summary.booked += 1;
    if (outcome === 'failed') summary.failed += 1;
    if (outcome !== 'skipped') tried += 1;
  }
}

/** A shopper is paying for something that is to go in this parcel. */
async function beingJoined(db: Db, orderIds: readonly string[], now: number): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM shop_carts c
     WHERE c.status IN ('converting', 'converted') AND c.frozen_at > ${now - HOLD_FOR_CHECKOUT_MS}
       AND split_part(c.shipping_option_id, ':', 1) = 'with'
       AND split_part(c.shipping_option_id, ':', 7) IN ${idList(orderIds)}
       AND NOT EXISTS (SELECT 1 FROM shop_orders o
                        WHERE o.checkout_id = c.id
                          AND (o.status = 'cancelled'
                               OR EXISTS (SELECT 1 FROM shop_fulfillments f
                                           WHERE f.order_id = o.id AND f.shipment_group_id IS NOT NULL)))
     LIMIT 1`);
  return res.rows.length > 0;
}

type Outcome = 'booked' | 'failed' | 'retry' | 'skipped';

async function bookOne(
  db: Db,
  deps: ResolvedLogisticsDeps,
  settings: LogisticsSettings,
  orderId: string,
  now: number,
): Promise<Outcome> {
  const read = await readOrder(db, orderId);
  if (!read) return 'skipped';
  const active = (await listFulfillments(db, orderId)).filter((f) => f.status !== 'cancelled');
  const left = read.lines.some((line) => line.qty > line.fulfilledQty);

  if (active.length > 1 || (active[0] && (left || !unbooked(active[0])))) {
    /* Somebody has already started on it. */
    await db.execute(sql`
      INSERT INTO shop_order_dispatches (order_id, state, updated_at) VALUES (${orderId}, 'handled', ${now})
      ON CONFLICT (order_id) DO UPDATE SET state = 'handled', updated_at = EXCLUDED.updated_at
        WHERE shop_order_dispatches.state = 'retry'`);
    return 'skipped';
  }
  if (active.length === 0) {
    if (!left) return 'skipped';
    if (await hasUnfilledBox(db, orderId)) {
      if ((read.order.paidAt ?? now) > now - BOX_WAIT_MS) return 'skipped';
      await askStaffToShip(db, [orderId], 'box', 'A mystery box in this order has not been filled yet.', now);
      return 'failed';
    }
  }

  const ids = active[0] ? await ordersInParcel(db, active[0].id) : [orderId];
  const members = (await Promise.all(ids.map((id) => readOrder(db, id)))).filter((r): r is OrderRead => r !== null);
  if (members.some((r) => (r.order.paidAt ?? now) > now - settings.autoBookWaitMinutes * 60_000)) return 'skipped';
  if (await beingJoined(db, ids, now)) return 'skipped';

  const others = await db.execute(sql`
    SELECT order_id, state, reason, message FROM shop_order_dispatches WHERE order_id IN ${idList(ids)} AND state <> 'retry'`);
  if (others.rows.some((row) => row.state === 'booking')) return 'skipped';

  const stop = async (reason: string, message: string): Promise<Outcome> => {
    await askStaffToShip(db, ids, reason, message, now);
    return 'failed';
  };

  if (others.rows.length > 0) {
    /* The others keep what they already say. A warning that the parcel may be booked covers this order too. */
    const warned = others.rows.find((row) => row.state === 'failed' && row.reason === 'unknown');
    const settled = new Set(others.rows.map((row) => String(row.order_id)));
    await askStaffToShip(
      db,
      ids.filter((id) => !settled.has(id)),
      warned ? 'unknown' : 'shared',
      warned ? String(warned.message) : 'This order shares a parcel that is not booked automatically. Ship them together.',
      now,
    );
    return 'failed';
  }
  if (!(await claim(db, ids, now))) return 'skipped';

  /* Read again now that the parcel is ours, in case something changed a moment ago. */
  const reads = (await Promise.all(ids.map((id) => readOrder(db, id)))).filter((r): r is OrderRead => r !== null);
  const refund = await refundInProgress(db, ids, now);
  if (refund === 'recent') {
    await putBack(db, ids, false, now);
    return 'skipped';
  }
  if (refund === 'stuck') {
    return stop('refund', 'A refund on this parcel has not been confirmed for days. Check it before sending anything.');
  }
  if (reads.some((r) => r.order.status !== 'paid')) {
    return stop('changed', 'Part of this parcel was refunded or cancelled, so check what still has to go.');
  }
  for (const r of reads) {
    const partner = r.order.combineWithOrderId;
    if (partner && !(await travelsTogether(db, r.order.id, partner))) {
      return stop('not_combined', 'This order paid less for delivery to go with an earlier order, and they are no longer together.');
    }
  }
  if (reads.some((r) => String(r.order.shippingAddress.countryCode ?? 'NG').toUpperCase() !== 'NG')) {
    return stop('abroad', 'This parcel is going outside Nigeria, which is not booked automatically.');
  }
  const priced = reads.filter((r) => r.order.courierProvider !== null);
  const named = new Set(priced.map((r) => `${r.order.courierProvider}:${r.order.courierCarrier ?? ''}`));
  const provider = PROVIDER_IDS.find((id) => id === priced[0]?.order.courierProvider);
  if (named.size > 1) return stop('couriers_differ', 'The orders in this parcel were priced with different couriers.');
  if (!provider) return stop('no_courier', 'The delivery price did not come from a courier, so there is nothing to book.');
  const label = PROVIDER_LABEL[provider];
  if (!isOffered(provider) || !deps.providerFor(provider)) return stop('courier_off', `${label} is not connected any more.`);

  let booking = false;
  try {
    const current = (await listFulfillments(db, orderId)).filter((f) => f.status !== 'cancelled');
    if (current.length !== active.length || current[0]?.revision !== active[0]?.revision) {
      await putBack(db, ids, false, now);
      return 'skipped';
    }
    const parcel = current[0] ?? (await createFulfillment(
      db,
      orderId,
      {
        lines: read.lines
          .filter((line) => line.qty > line.fulfilledQty)
          .map((line) => ({ orderLineId: line.id, qty: line.qty - line.fulfilledQty })),
        carrier: null,
        trackingNumber: null,
      },
      null,
      now,
    ));

    const quote = await quoteParcel(db, deps, parcel.id, now, null, provider);
    if (quote === null) return await stop('gone', 'The parcel could not be found.');
    if ('refused' in quote) return await stop(quote.refused, refusalWords(quote, label));
    const carrier = reads.find((r) => r.order.courierCarrier !== null)?.order.courierCarrier ?? null;
    const option = quote.options
      .filter((o) => carrier === null || carrierKey(o.carrier) === carrier)
      .sort((a, b) => a.amountMinor - b.amountMinor)[0];
    if (!option) {
      return await stop('carrier_gone', carrier ? `The customer picked ${carrier}, which is not offering this delivery now.` : `${label} gave no price for this parcel.`);
    }
    const agreed = Math.max(...reads.map((r) => r.order.courierQuoteMinor ?? 0));
    if (option.amountMinor > agreed) {
      return await stop('price_up', `${carrier ?? label} now wants ${naira(option.amountMinor)}, but the price at checkout was ${naira(agreed)}.`);
    }

    booking = true;
    const booked = await bookParcel(db, deps, parcel.id, {
      optionId: option.id,
      quoteRef: quote.quoteRef,
      actorId: null,
      now,
      provider,
    });
    if (booked === null || 'refused' in booked) {
      return await stop('unknown', booked && booked.refused === 'weights_missing' ? refusalWords(booked, label) : mayBeBooked(label));
    }
    await setState(db, ids, 'booked', now);
    return 'booked';
  } catch (err) {
    const words = err instanceof LogisticsError ? err.message : null;
    if (booking) {
      return stop(saidNo(err) ? 'refused' : 'unknown', saidNo(err) ? `${label} said: ${words}` : mayBeBooked(label));
    }
    if (words !== null && saidNo(err)) return stop('refused', `${label} said: ${words}`);
    console.error('[dispatch] could not prepare a booking', err instanceof Error ? err.message : err);
    const tries = await db.execute(sql`SELECT max(attempts) AS n FROM shop_order_dispatches WHERE order_id IN ${idList(ids)}`);
    if (Number(tries.rows[0]?.n ?? 0) + 1 >= MAX_TRIES) return stop('unreachable', `${label} did not answer after ${MAX_TRIES} tries.`);
    await putBack(db, ids, true, now);
    return 'retry';
  }
}

/** Money on its way back that the order does not show yet. Booking waits until it settles. */
async function refundInProgress(db: Db, orderIds: readonly string[], now: number): Promise<'recent' | 'stuck' | null> {
  const res = await db.execute(sql`
    SELECT max(r.created_at) AS at FROM shop_refunds r
      JOIN shop_payment_intents i ON i.id = r.intent_id
      JOIN shop_orders o ON o.checkout_id = i.checkout_id
     WHERE o.id IN ${idList(orderIds)} AND r.status <> 'failed' AND o.status = 'paid'`);
  const at = res.rows[0]?.at;
  if (at == null) return null;
  return Number(at) > now - REFUND_WAIT_MS ? 'recent' : 'stuck';
}

const mayBeBooked = (label: string): string =>
  `${label[0]!.toUpperCase()}${label.slice(1)} did not give a clear answer. Check your courier account first, because this parcel may already be booked.`;

function refusalWords(r: Refusal, label: string): string {
  if (r.refused === 'weights_missing') return `No weight is saved for ${r.lines.map((l) => l.title).join(', ')}.`;
  if (r.refused === 'provider_not_configured') return `${label} is not connected any more.`;
  return 'Somebody has already started sending this parcel.';
}
