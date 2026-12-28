import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { BadRequestError } from '../../repo/errors';
import { hasUnfilledBox, matchKeyOf } from './matching';
import { listFulfillments, type Fulfillment } from './repo/fulfillments';
import { readOrder, type OrderRead } from './repo/orders';
import {
  ShippingGroupError,
  combineShipping,
  listShipmentGroupMembers,
  type CombineOrderInput,
} from './repo/shipment-groups';

/** An older order is most likely being sorted out by hand, so nothing is added to it. */
const TOO_OLD_MS = 14 * 24 * 60 * 60 * 1000;

export interface WaitingParcel {
  orderId: string;
  /** Every order already in the parcel. */
  orderIds: string[];
  groupId: string | null;
  /** The parcel already made for it, when there is one. */
  fulfillmentId: string | null;
  provider: string | null;
  carrier: string | null;
  address: Record<string, unknown>;
  lines: { id: string; variantId: string; qty: number }[];
}

export const unbooked = (f: Fulfillment): boolean =>
  f.status === 'pending'
  && f.trackingNumber === null
  && f.carrier === null
  && (f.providerRef === null || f.courierState === 'draft');

async function parcelOf(db: Db, read: OrderRead): Promise<WaitingParcel | null> {
  if (read.order.source !== 'online' || read.order.status !== 'paid') return null;
  const active = (await listFulfillments(db, read.order.id)).filter((f) => f.status !== 'cancelled');
  const left = read.lines.filter((line) => line.qty > line.fulfilledQty);
  const base = {
    orderId: read.order.id,
    orderIds: [read.order.id],
    provider: read.order.courierProvider,
    carrier: read.order.courierCarrier,
    address: read.order.shippingAddress,
  };

  if (active.length === 0) {
    if (left.length === 0 || (await hasUnfilledBox(db, read.order.id))) return null;
    return {
      ...base,
      groupId: null,
      fulfillmentId: null,
      lines: left.map((line) => ({ id: line.id, variantId: line.variantId, qty: line.qty - line.fulfilledQty })),
    };
  }

  const only = active[0]!;
  if (active.length > 1 || left.length > 0 || !unbooked(only)) return null;
  if (only.shipmentGroupId === null) {
    return { ...base, groupId: null, fulfillmentId: only.id, lines: linesIn(only, read) };
  }
  const members = await listShipmentGroupMembers(db, only.shipmentGroupId);
  if (members.some((member) => !unbooked(member.fulfillment))) return null;
  const reads = await Promise.all(members.map((member) => readOrder(db, member.orderId)));
  if (reads.some((r) => r?.order.status !== 'paid')) return null;
  return {
    ...base,
    groupId: only.shipmentGroupId,
    orderIds: members.map((member) => member.orderId),
    fulfillmentId: only.id,
    lines: members.flatMap((member, i) => linesIn(member.fulfillment, reads[i]!)),
  };
}

function linesIn(f: Fulfillment, read: OrderRead): WaitingParcel['lines'] {
  return f.lines.flatMap((fl) => {
    const line = read.lines.find((l) => l.id === fl.orderLineId);
    return line ? [{ id: line.id, variantId: line.variantId, qty: fl.qty }] : [];
  });
}

/** The order's parcel, if nobody has started sending it yet and it goes to this address. */
export async function waitingParcel(
  db: Db,
  orderId: string,
  address: object,
): Promise<WaitingParcel | null> {
  const read = await readOrder(db, orderId);
  if (!read) return null;
  const { email, shippingAddress } = read.order;
  const key = matchKeyOf(email, address as Record<string, unknown>);
  if (key === null || key !== matchKeyOf(email, shippingAddress)) return null;
  const stopped = await db.execute(sql`
    SELECT 1 FROM shop_orders o
     WHERE o.id = ${orderId}
       AND (EXISTS (SELECT 1 FROM shop_order_dispatches d
                     WHERE d.order_id = o.id AND d.state <> 'retry')
            OR (o.combine_with_order_id IS NOT NULL AND NOT EXISTS (
                  SELECT 1 FROM shop_fulfillments f
                   WHERE f.order_id = o.id AND f.status <> 'cancelled' AND f.shipment_group_id IS NOT NULL)))`);
  if (stopped.rows.length > 0) return null;
  return parcelOf(db, read);
}

/** The customer's newest paid order to this address that has not been sent yet. */
export async function findWaitingParcel(
  db: Db,
  a: { email: string; address: object; currency: string; now: number },
): Promise<WaitingParcel | null> {
  const res = await db.execute(sql`
    SELECT id FROM shop_orders
     WHERE lower(trim(email)) = lower(trim(${a.email}))
       AND source = 'online' AND status = 'paid' AND currency = ${a.currency}
       AND paid_at > ${a.now - TOO_OLD_MS}
     ORDER BY paid_at DESC, id ASC LIMIT 10`);
  for (const row of res.rows) {
    const found = await waitingParcel(db, String(row.id), a.address);
    if (found) return found;
  }
  return null;
}

export type JoinResult =
  | 'nothing_to_join'
  | 'joined'
  /** Something else was writing at the same moment. Try again. */
  | 'busy'
  /** The earlier order has left, was cancelled, or no longer matches. */
  | 'gone';

/** Puts an order that was priced to travel with an earlier one into the same parcel. */
export async function joinEarlierOrder(db: Db, orderId: string, now: number): Promise<JoinResult> {
  const read = await readOrder(db, orderId);
  const partnerId = read?.order.combineWithOrderId;
  if (!read || !partnerId) return 'nothing_to_join';
  if (await travelsTogether(db, orderId, partnerId)) return 'joined';
  const parcel = await waitingParcel(db, partnerId, read.order.shippingAddress);
  if (!parcel) return 'gone';
  const mine: CombineOrderInput = { orderId, mode: 'create_fulfillment' };
  try {
    await combineShipping(
      db,
      parcel.groupId
        ? { orders: [mine], existingGroupId: parcel.groupId }
        : {
            orders: [
              parcel.fulfillmentId
                ? { orderId: partnerId, mode: 'attach_fulfillment', fulfillmentId: parcel.fulfillmentId }
                : { orderId: partnerId, mode: 'create_fulfillment' },
              mine,
            ],
          },
      null,
      now,
    );
    return 'joined';
  } catch (err) {
    if (err instanceof ShippingGroupError) return err.code === 'combine_refused' ? 'busy' : 'gone';
    if (err instanceof BadRequestError) return 'gone';
    throw err;
  }
}

export async function travelsTogether(db: Db, a: string, b: string): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM shop_fulfillments x JOIN shop_fulfillments y ON y.shipment_group_id = x.shipment_group_id
     WHERE x.order_id = ${a} AND y.order_id = ${b} AND x.status <> 'cancelled' AND y.status <> 'cancelled' LIMIT 1`);
  return res.rows.length > 0;
}
