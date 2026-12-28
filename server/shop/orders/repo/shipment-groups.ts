import { sql, type SQL } from 'drizzle-orm';
import { DbError } from '../../../db/client';
import type { Db } from '../../../db/client';
import { BadRequestError, NotFoundError } from '../../../repo/errors';
import type { TemplateSet } from '../../../email/system-templates';
import { ID, newId } from '../ids';
import type { AccessLink } from '../mailer';
import { hasUnfilledBox, matchKeyExpression, matchKeyOf } from '../matching';
import {
  LINE_AGG,
  OVER_FULFILMENT_CONSTRAINT,
  cancelFulfillment,
  deliverFulfillment,
  readFulfillment,
  returning,
  rowToFulfillment,
  shipFulfillment,
  transitionFulfillmentGroup,
  updateFulfillmentDetails,
  type Fulfillment,
  type FulfillmentDetails,
} from './fulfillments';
import { readOrder, type OrderRead } from './orders';

/**
 * SHIPMENT GROUPS — the parent identity for one physical box (migration 1440).
 *
 * The group deliberately owns NO courier booking columns. Every member keeps its
 * own `shop_fulfillments` row and the courier fields are fanned out across those
 * rows by `repo/courier.ts`; the group stores only the match identity and the one
 * provider fee that must not be counted once per order.
 *
 * WHY SINGLE-STATEMENT CTES, LIKE THE REST OF ORDERS. A combine touches several
 * orders, creates parcels and lines, ties mystery-box fills and writes timeline
 * entries. Splitting that into awaited calls would leave a half-combined group
 * when a later order refused. The repository's write convention is one guarded
 * data-modifying statement, so every CTE below depends on the same `validated`
 * gate: when any input has drifted, the statement writes nothing at all.
 */

export type ShippingGroupErrorCode =
  | 'order_not_eligible'
  | 'match_mismatch'
  | 'group_conflict'
  | 'already_booked'
  | 'already_shipped'
  | 'over_fulfilled'
  | 'courier_booked_cancel_first'
  | 'combine_refused'
  | 'ungroup_refused';

/** A 409 the admin can act on without retrying: reload, unbook, or choose a
 *  different set of orders. Rendered by `shopApp`'s local error handler. */
export class ShippingGroupError extends Error {
  readonly code: ShippingGroupErrorCode;

  constructor(code: ShippingGroupErrorCode) {
    super(`shipping group: ${code}`);
    this.name = 'ShippingGroupError';
    this.code = code;
  }
}

export interface ShipmentGroup {
  id: string;
  matchKey: string;
  createdBy: string | null;
  createdAt: number;
  providerCostMinor: number | null;
  revision: number;
}

export interface ShipmentGroupMember {
  fulfillment: Fulfillment;
  orderId: string;
  orderNumber: string;
  email: string;
  placedAt: number;
}

/** The hydrated block shown on each grouped fulfillment in the admin. */
export interface ShipmentGroupSummary {
  id: string;
  orderNumbers: string[];
  siblings: { orderId: string; orderNumber: string; fulfillmentId: string }[];
  providerCostMinor: number | null;
}

const REBOOKABLE_STATES = ['draft', 'cancelled', 'failed', 'returned'] as const;

/** The JS mirror of the SQL guard, used to classify a refused read before a write. */
function rebookable(f: Fulfillment): boolean {
  return f.providerRef === null || REBOOKABLE_STATES.includes(f.courierState as (typeof REBOOKABLE_STATES)[number]);
}

export async function readShipmentGroup(db: Db, id: string): Promise<ShipmentGroup | null> {
  const res = await db.execute(sql`
    SELECT id, match_key, created_by, created_at, provider_cost_minor, revision
      FROM shop_shipment_groups WHERE id = ${id}`);
  const row = res.rows[0];
  return row
    ? {
        id: String(row.id),
        matchKey: String(row.match_key),
        createdBy: row.created_by == null ? null : String(row.created_by),
        createdAt: Number(row.created_at),
        providerCostMinor: row.provider_cost_minor == null ? null : Number(row.provider_cost_minor),
        revision: Number(row.revision),
      }
    : null;
}

export async function listShipmentGroupMembers(
  db: Db,
  groupId: string,
): Promise<ShipmentGroupMember[]> {
  const res = await db.execute(sql`
    SELECT ${sql.raw(returning('f'))}, ${LINE_AGG}, o.order_number, o.email, o.placed_at
      FROM shop_fulfillments f
      JOIN shop_orders o ON o.id = f.order_id
     WHERE f.shipment_group_id = ${groupId} AND f.status <> 'cancelled'
     ORDER BY o.placed_at ASC, o.order_number ASC, f.created_at ASC, f.id ASC`);
  return res.rows.map((row) => ({
    fulfillment: rowToFulfillment(row),
    orderId: String(row.order_id),
    orderNumber: String(row.order_number),
    email: String(row.email),
    placedAt: Number(row.placed_at),
  }));
}

export async function shipmentGroupSummary(
  db: Db,
  groupId: string,
): Promise<ShipmentGroupSummary | null> {
  const [group, members] = await Promise.all([
    readShipmentGroup(db, groupId),
    listShipmentGroupMembers(db, groupId),
  ]);
  if (!group) return null;
  return {
    id: group.id,
    orderNumbers: [...new Set(members.map((member) => member.orderNumber))],
    siblings: members.map((member) => ({
      orderId: member.orderId,
      orderNumber: member.orderNumber,
      fulfillmentId: member.fulfillment.id,
    })),
    providerCostMinor: group.providerCostMinor,
  };
}

/** The combined parcel an order currently belongs to, if any. */
export async function orderShipmentGroup(db: Db, orderId: string): Promise<ShipmentGroup | null> {
  const res = await db.execute(sql`
    SELECT g.id FROM shop_shipment_groups g
      JOIN shop_fulfillments f ON f.shipment_group_id = g.id
     WHERE f.order_id = ${orderId} AND f.status <> 'cancelled'
     ORDER BY f.created_at ASC, f.id ASC LIMIT 1`);
  const id = res.rows[0]?.id;
  return id == null ? null : readShipmentGroup(db, String(id));
}

/** The order's group only when every member is still pending and rebookable. This
 *  is the id the combine modal passes back as `existingGroupId`. */
export async function unbookedGroupIdForOrder(db: Db, orderId: string): Promise<string | null> {
  const res = await db.execute(sql`
    SELECT DISTINCT g.id
      FROM shop_shipment_groups g
      JOIN shop_fulfillments f ON f.shipment_group_id = g.id
     WHERE f.order_id = ${orderId} AND f.status = 'pending'
       AND NOT EXISTS (
         SELECT 1 FROM shop_fulfillments gm
          WHERE gm.shipment_group_id = g.id
            AND (gm.status <> 'pending'
                 OR (gm.provider_ref IS NOT NULL
                     AND gm.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned')))
       )
     LIMIT 1`);
  return res.rows[0]?.id == null ? null : String(res.rows[0].id);
}

export type CombineOrderInput =
  | { orderId: string; mode: 'create_fulfillment' }
  | { orderId: string; mode: 'attach_fulfillment'; fulfillmentId: string };

export interface CombineShippingInput {
  orders: CombineOrderInput[];
  existingGroupId?: string | null;
}

interface CombineRow {
  order_id: string;
  mode: 'create_fulfillment' | 'attach_fulfillment';
  fulfillment_id: string | null;
  new_fulfillment_id: string | null;
  expected_revision: number;
  expected_generation: number;
  match_key: string;
  lines: { order_line_id: string; qty: number }[];
}

/**
 * Combine orders under one group, creating a fulfillment for remaining goods or
 * attaching an existing pending parcel. The request is checked in JS for a useful
 * error, then checked AGAIN under row locks in SQL; the second check is the one
 * that makes a concurrent ship/cancel/refund unable to slip through.
 */
export async function combineShipping(
  db: Db,
  input: CombineShippingInput,
  actorId: string | null,
  now: number,
): Promise<{ group: ShipmentGroup; fulfillments: Fulfillment[] }> {
  if (input.orders.length === 0 || input.orders.length > 100) throw new BadRequestError('orders');
  const orderIds = input.orders.map((order) => order.orderId);
  if (new Set(orderIds).size !== orderIds.length) throw new BadRequestError('orders');

  const existingGroupId = input.existingGroupId ?? null;
  let commonKey: string | null | undefined;
  let commonCurrency: string | undefined;
  const rows: CombineRow[] = [];

  for (const requested of input.orders) {
    const read = await readOrder(db, requested.orderId);
    if (!read) throw new NotFoundError(requested.orderId);
    if (read.order.source !== 'online' || !['paid', 'partially_refunded'].includes(read.order.status)) {
      throw new ShippingGroupError('order_not_eligible');
    }
    const key = matchKeyOf(read.order.email, read.order.shippingAddress);
    if (key === null) throw new BadRequestError('shipping_address');
    if (commonKey === undefined) commonKey = key;
    else if (commonKey !== key) throw new ShippingGroupError('match_mismatch');
    if (commonCurrency === undefined) commonCurrency = read.order.currency;
    else if (commonCurrency !== read.order.currency) throw new ShippingGroupError('match_mismatch');

    /* One order may have several parcels in ONE combined box, but it must not
     * be split across two active groups. The locked statement repeats this
     * check so a concurrent combine cannot create the second group after it. */
    const activeGroups = await db.execute(sql`
      SELECT DISTINCT shipment_group_id FROM shop_fulfillments
       WHERE order_id = ${requested.orderId} AND status <> 'cancelled'
         AND shipment_group_id IS NOT NULL`);
    if (activeGroups.rows.some((group) => String(group.shipment_group_id) !== existingGroupId)) {
      throw new ShippingGroupError('group_conflict');
    }

    if (requested.mode === 'attach_fulfillment') {
      const found = await readFulfillment(db, requested.fulfillmentId);
      if (!found) throw new NotFoundError(requested.fulfillmentId);
      const f = found.fulfillment;
      if (f.orderId !== requested.orderId || f.status !== 'pending' || !rebookable(f)) {
        throw new ShippingGroupError('already_booked');
      }
      if (f.shipmentGroupId !== null && f.shipmentGroupId !== existingGroupId) {
        throw new ShippingGroupError('group_conflict');
      }
      rows.push({
        order_id: requested.orderId,
        mode: requested.mode,
        fulfillment_id: requested.fulfillmentId,
        new_fulfillment_id: null,
        expected_revision: read.order.revision,
        expected_generation: read.generation,
        match_key: key,
        lines: [],
      });
      continue;
    }

    const lines = read.lines
      .filter((line) => line.qty > line.fulfilledQty)
      .map((line) => ({ order_line_id: line.id, qty: line.qty - line.fulfilledQty }));
    if (lines.length === 0) throw new BadRequestError('lines');
    if (await hasUnfilledBox(db, requested.orderId)) throw new BadRequestError('box_not_filled');
    rows.push({
      order_id: requested.orderId,
      mode: requested.mode,
      fulfillment_id: null,
      new_fulfillment_id: newId(ID.fulfillment),
      expected_revision: read.order.revision,
      expected_generation: read.generation,
      match_key: key,
      lines,
    });
  }

  if (existingGroupId !== null) {
    const group = await readShipmentGroup(db, existingGroupId);
    if (!group) throw new NotFoundError(existingGroupId);
    if (group.matchKey !== commonKey) throw new ShippingGroupError('match_mismatch');
    const members = await listShipmentGroupMembers(db, existingGroupId);
    if (members.some((member) => member.fulfillment.status !== 'pending')) {
      throw new ShippingGroupError('already_shipped');
    }
    if (members.some((member) => !rebookable(member.fulfillment))) {
      throw new ShippingGroupError('already_booked');
    }
    const memberOrders = await Promise.all(members.map((member) => readOrder(db, member.orderId)));
    if (memberOrders.some((order) =>
      !order || order.order.source !== 'online'
      || !['paid', 'partially_refunded'].includes(order.order.status),
    )) {
      throw new ShippingGroupError('order_not_eligible');
    }
    if (memberOrders.some((order) =>
      order && matchKeyOf(order.order.email, order.order.shippingAddress) !== commonKey,
    )) {
      throw new ShippingGroupError('match_mismatch');
    }
    if (memberOrders.some((order) => order && order.order.currency !== commonCurrency)) {
      throw new ShippingGroupError('match_mismatch');
    }
    if (new Set([...members.map((member) => member.orderId), ...orderIds]).size < 2) {
      throw new BadRequestError('orders');
    }
  } else if (orderIds.length < 2) {
    throw new BadRequestError('orders');
  }

  const groupId = existingGroupId ?? newId(ID.shipmentGroup);
  const payload = JSON.stringify(rows);
  const res = await db.execute(sql`
    WITH input AS (
      SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS i(
        order_id text, mode text, fulfillment_id text, new_fulfillment_id text,
        expected_revision integer, expected_generation integer, match_key text, lines jsonb
      )
    ), locked_orders AS (
      SELECT o.* FROM shop_orders o JOIN input i ON i.order_id = o.id
       ORDER BY o.id FOR UPDATE OF o
    ), group_lock AS (
      SELECT g.* FROM shop_shipment_groups g
       WHERE g.id = ${existingGroupId}::text
         AND EXISTS (SELECT 1 FROM locked_orders)
       FOR UPDATE
    ), locked_fulfillments AS (
      SELECT f.* FROM shop_fulfillments f
        JOIN input i ON i.fulfillment_id = f.id AND i.mode = 'attach_fulfillment'
       WHERE ${existingGroupId}::text IS NULL OR EXISTS (SELECT 1 FROM group_lock)
       ORDER BY f.id FOR UPDATE OF f
    ), group_members AS (
      SELECT f.* FROM shop_fulfillments f
        JOIN group_lock g ON f.shipment_group_id = g.id
       ORDER BY f.id FOR UPDATE OF f
    ), validated AS (
      SELECT (
        (SELECT count(*) FROM input) = (SELECT count(*) FROM locked_orders)
        AND (SELECT count(*) FROM input) = (SELECT count(DISTINCT order_id) FROM input)
        AND NOT EXISTS (
          SELECT 1 FROM shop_order_dispatches d
           WHERE d.state = 'booking'
             AND (d.order_id IN (SELECT order_id FROM input) OR d.order_id IN (SELECT order_id FROM group_members))
        )
        AND NOT EXISTS (
          SELECT 1 FROM input i JOIN locked_orders o ON o.id = i.order_id
           WHERE o.source <> 'online' OR o.status NOT IN ('paid', 'partially_refunded')
              OR o.revision <> i.expected_revision
              OR o.lifecycle_generation <> i.expected_generation
              OR ${matchKeyExpressionForOrder()} <> i.match_key
        )
        AND NOT EXISTS (
          SELECT 1 FROM input i
          JOIN shop_fulfillments existing
            ON existing.order_id = i.order_id
           AND existing.status <> 'cancelled'
           AND existing.shipment_group_id IS NOT NULL
           AND existing.shipment_group_id IS DISTINCT FROM ${existingGroupId}::text
        )
        AND NOT EXISTS (
          SELECT 1 FROM input i
           WHERE i.mode = 'create_fulfillment'
             AND NOT EXISTS (
               SELECT 1 FROM shop_order_lines ol
                WHERE ol.order_id = i.order_id AND ol.qty > ol.fulfilled_qty
             )
        )
        AND NOT EXISTS (
          SELECT 1 FROM input i
          CROSS JOIN LATERAL jsonb_to_recordset(i.lines) AS r(order_line_id text, qty integer)
          JOIN shop_order_lines ol ON ol.id = r.order_line_id AND ol.order_id = i.order_id
          JOIN shop_variants v ON v.id = ol.variant_id
          JOIN shop_products p ON p.id = v.product_id
           WHERE i.mode = 'create_fulfillment' AND p.box_mode IS NOT NULL
             AND r.qty > (
               SELECT count(*) FROM shop_box_fills bf
                 LEFT JOIN shop_fulfillments pf ON pf.id = bf.fulfillment_id
                WHERE bf.order_line_id = ol.id
                  AND (bf.fulfillment_id IS NULL OR pf.status = 'cancelled')
             )
        )
        AND NOT EXISTS (
          SELECT 1 FROM input i
           WHERE i.mode = 'attach_fulfillment'
             AND NOT EXISTS (
               SELECT 1 FROM locked_fulfillments f
                WHERE f.id = i.fulfillment_id AND f.order_id = i.order_id
                  AND f.status = 'pending'
                  AND (f.shipment_group_id IS NULL OR f.shipment_group_id = ${existingGroupId}::text)
                  AND (f.provider_ref IS NULL OR f.courier_state IN ('draft', 'cancelled', 'failed', 'returned'))
             )
        )
        AND (
          ${existingGroupId}::text IS NULL
          OR (
            (SELECT count(*) FROM group_lock) = 1
            AND (SELECT match_key FROM group_lock) = (SELECT match_key FROM input LIMIT 1)
            AND NOT EXISTS (
              SELECT 1 FROM group_members gm
               WHERE gm.status <> 'pending'
                  OR (gm.provider_ref IS NOT NULL
                      AND gm.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned'))
            )
            AND NOT EXISTS (
              SELECT 1 FROM group_members gm
              JOIN shop_orders o ON o.id = gm.order_id
               WHERE o.source <> 'online'
                  OR o.status NOT IN ('paid', 'partially_refunded')
                  OR o.currency <> (SELECT currency FROM locked_orders LIMIT 1)
                  OR ${matchKeyExpressionForOrder()} <> (SELECT match_key FROM group_lock)
            )
          )
        )
        AND (
          SELECT count(DISTINCT x.order_id) FROM (
            SELECT order_id FROM input
            UNION
            SELECT order_id FROM group_members
          ) x
        ) >= 2
      ) AS ok
    ), ord AS (
      UPDATE shop_orders o SET revision = o.revision + 1
        FROM locked_orders lo, validated v
       WHERE o.id = lo.id AND v.ok
    ), grp AS (
      INSERT INTO shop_shipment_groups
        (id, match_key, created_by, created_at, provider_cost_minor, revision)
      SELECT ${groupId}, (SELECT match_key FROM input LIMIT 1), ${actorId}::uuid, ${now}, NULL, 1
        FROM validated v WHERE v.ok AND ${existingGroupId}::text IS NULL
      RETURNING id
    ), group_bumped AS (
      UPDATE shop_shipment_groups g SET revision = g.revision + 1, provider_cost_minor = NULL
        FROM group_lock gl, validated v
       WHERE g.id = gl.id AND v.ok AND ${existingGroupId}::text IS NOT NULL
      RETURNING g.id
    ), group_invalidated AS (
      /* Membership changed, so every earlier draft/cancel/failure reference is
       * stale. Terminal drafts contain the old item list and must never be booked
       * for the new combined box. Manual tracking on a provider-less parcel stays. */
      UPDATE shop_fulfillments f
         SET provider = NULL, provider_ref = NULL, provider_status = NULL,
             courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL, revision = f.revision + 1
        FROM group_lock gl, validated v
       WHERE f.shipment_group_id = gl.id AND v.ok AND ${existingGroupId}::text IS NOT NULL
      RETURNING 1
    ), group_ready AS (
      SELECT * FROM grp UNION ALL SELECT * FROM group_bumped
    ), attached AS (
      UPDATE shop_fulfillments f
         SET shipment_group_id = g.id, revision = f.revision + 1,
             provider = NULL, provider_ref = NULL, provider_status = NULL,
             courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL
        FROM input i, group_ready g
       WHERE i.mode = 'attach_fulfillment' AND f.id = i.fulfillment_id AND f.order_id = i.order_id
         AND f.shipment_group_id IS NULL
    ), created AS (
      INSERT INTO shop_fulfillments
        (id, order_id, status, carrier, tracking_number, created_at, revision, shipment_group_id)
      SELECT i.new_fulfillment_id, i.order_id, 'pending', NULL, NULL, ${now}, 1, g.id
        FROM input i CROSS JOIN group_ready g
       WHERE i.mode = 'create_fulfillment'
       RETURNING id, order_id
    ), created_lines AS (
      INSERT INTO shop_fulfillment_lines (id, fulfillment_id, order_line_id, qty)
      SELECT 'fll_' || replace(gen_random_uuid()::text, '-', ''), c.id, r.order_line_id, r.qty
        FROM created c JOIN input i ON i.new_fulfillment_id = c.id
        CROSS JOIN LATERAL jsonb_to_recordset(i.lines) AS r(order_line_id text, qty integer)
    ), boxes AS (
      UPDATE shop_box_fills bf SET fulfillment_id = c.id
        FROM created c
        JOIN input i ON i.new_fulfillment_id = c.id
        CROSS JOIN LATERAL (
          SELECT f2.id, r.qty,
                 row_number() OVER (PARTITION BY f2.order_line_id ORDER BY f2.box_no) AS rn
            FROM shop_box_fills f2
            LEFT JOIN shop_fulfillments pf ON pf.id = f2.fulfillment_id
            JOIN jsonb_to_recordset(i.lines) AS r(order_line_id text, qty integer)
              ON r.order_line_id = f2.order_line_id
           WHERE f2.fulfillment_id IS NULL OR pf.status = 'cancelled'
        ) pick
       WHERE pick.id = bf.id
         AND pick.rn <= pick.qty
    ), member_orders AS (
      SELECT o.id, o.order_number FROM shop_orders o
       WHERE o.id IN (SELECT order_id FROM input UNION SELECT order_id FROM group_members)
    ), timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), mo.id, 'shipment_grouped',
             'Combined for shipping' || COALESCE(
               ' with ' || (SELECT string_agg(x.order_number, ', ' ORDER BY x.order_number)
                              FROM member_orders x WHERE x.id <> mo.id),
               ''
             ), ${now}, ${actorId}::text
        FROM member_orders mo CROSS JOIN validated v
       WHERE v.ok
    )
    SELECT g.id AS group_id FROM group_ready g`).catch((err: unknown) => {
      if (err instanceof DbError && err.constraint === OVER_FULFILMENT_CONSTRAINT) {
        throw new ShippingGroupError('over_fulfilled');
      }
      throw err;
    });

  const id = res.rows[0]?.group_id;
  if (id == null) throw new ShippingGroupError('combine_refused');
  const group = await readShipmentGroup(db, String(id));
  if (!group) throw new NotFoundError(String(id));
  const members = await listShipmentGroupMembers(db, group.id);
  return { group, fulfillments: members.map((member) => member.fulfillment) };
}

/** SQL mirror of `matchKeyOf`, kept here so the write's locked-row check and the
 *  read-side detector cannot disagree about punctuation or Abuja/FCT. */
function matchKeyExpressionForOrder() {
  return matchKeyExpression(sql`o.email`, sql`o.shipping_address`);
}

/** Refuse an order cancellation before money moves when one of its grouped
 *  parcels is already shipped or still has a live courier collection. */
export async function assertOrderGroupsCancellable(db: Db, orderId: string): Promise<void> {
  const groups = await db.execute(sql`
    SELECT DISTINCT shipment_group_id
      FROM shop_fulfillments
     WHERE order_id = ${orderId} AND shipment_group_id IS NOT NULL`);
  for (const group of groups.rows) {
    const members = await db.execute(sql`
      SELECT status, provider_ref, courier_state
        FROM shop_fulfillments
       WHERE shipment_group_id = ${String(group.shipment_group_id)}`);
    if (members.rows.some((member) => member.status !== 'pending')) {
      throw new ShippingGroupError('already_shipped');
    }
    if (members.rows.some((member) =>
      member.provider_ref !== null
      && !REBOOKABLE_STATES.includes(String(member.courier_state) as (typeof REBOOKABLE_STATES)[number]),
    )) {
      throw new ShippingGroupError('courier_booked_cancel_first');
    }
  }
}

/**
 * Detach every member and delete the group. Live bookings and shipped parcels are
 * refused; draft/cancelled/failed/returned references are cleared so each detached
 * parcel is cleanly rebookable and cannot collide with the ungrouped unique index.
 */
export async function ungroupShipping(
  db: Db,
  groupId: string,
  actorId: string | null,
  now: number,
): Promise<void> {
  const res = await db.execute(sql`
    WITH group_lock AS (
      SELECT g.* FROM shop_shipment_groups g WHERE g.id = ${groupId} FOR UPDATE
    ), members AS (
      SELECT f.* FROM shop_fulfillments f
        JOIN group_lock g ON f.shipment_group_id = g.id
       ORDER BY f.id FOR UPDATE OF f
    ), valid AS (
      SELECT (SELECT count(*) FROM group_lock) = 1
        AND NOT EXISTS (
          SELECT 1 FROM members m
           WHERE m.status <> 'pending'
              OR (m.provider_ref IS NOT NULL
                  AND m.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned'))
        ) AS ok
    ), detached AS (
      UPDATE shop_fulfillments f
         SET shipment_group_id = NULL, provider = NULL, provider_ref = NULL,
             provider_status = NULL, courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL, revision = f.revision + 1
        FROM members m, valid v
       WHERE f.id = m.id AND v.ok
      RETURNING f.id
    ), timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), m.order_id,
             'shipment_ungrouped', 'Removed from combined shipment', ${now}, ${actorId}::text
        FROM members m CROSS JOIN valid v
       WHERE v.ok
    ), detach_done AS (
      SELECT count(*) AS done FROM detached
    ), deleted AS (
      DELETE FROM shop_shipment_groups g USING valid v, detach_done d
       WHERE g.id = ${groupId} AND v.ok AND d.done >= 0 RETURNING g.id
    )
    SELECT id FROM deleted`);
  if (res.rows.length === 0) {
    const group = await readShipmentGroup(db, groupId);
    if (!group) throw new NotFoundError(groupId);
    const members = await listShipmentGroupMembers(db, groupId);
    if (members.some((member) => member.fulfillment.status !== 'pending')) {
      throw new ShippingGroupError('already_shipped');
    }
    if (members.some((member) => !rebookable(member.fulfillment))) {
      throw new ShippingGroupError('courier_booked_cancel_first');
    }
    throw new ShippingGroupError('ungroup_refused');
  }
}

/** Ship every pending member through the ordinary per-order transition, preserving
 *  each order's email intent, access link and fulfilled settlement. */
export async function shipShipmentGroup(
  db: Db,
  primaryId: string,
  now: number,
  actorId: string | null,
  templates: TemplateSet,
  details: FulfillmentDetails | undefined,
  linkForOrder: (order: OrderRead) => AccessLink | null,
  expectedGroupRevision?: number,
): Promise<Fulfillment> {
  const read = await readFulfillment(db, primaryId);
  if (!read) throw new NotFoundError(primaryId);
  if (!read.fulfillment.shipmentGroupId) {
    const order = await readOrder(db, read.fulfillment.orderId);
    return shipFulfillment(db, primaryId, now, order ? linkForOrder(order) : null, actorId, templates, details);
  }

  const groupId = read.fulfillment.shipmentGroupId;
  const before = await readShipmentGroup(db, groupId);
  if (!before || (expectedGroupRevision !== undefined && before.revision !== expectedGroupRevision)) {
    throw new ShippingGroupError('combine_refused');
  }
  const members = await listShipmentGroupMembers(db, groupId);
  const targets = [];
  for (const member of members) {
    const order = await readOrder(db, member.orderId);
    if (!order) throw new NotFoundError(member.orderId);
    targets.push({ fulfillment: member.fulfillment, order, link: linkForOrder(order) });
  }
  const shipped = await transitionFulfillmentGroup(
    db, 'ship', groupId, before.revision, primaryId, targets, now, actorId, templates, details,
  );
  if (!shipped) throw new ShippingGroupError('combine_refused');
  return shipped;
}

/** Deliver every shipped member, with each customer's own guest access link. */
export async function deliverShipmentGroup(
  db: Db,
  primaryId: string,
  now: number,
  actorId: string | null,
  templates: TemplateSet,
  linkForOrder: (order: OrderRead) => AccessLink | null,
  expectedGroupRevision?: number,
): Promise<Fulfillment> {
  const read = await readFulfillment(db, primaryId);
  if (!read) throw new NotFoundError(primaryId);
  if (!read.fulfillment.shipmentGroupId) {
    const order = await readOrder(db, read.fulfillment.orderId);
    return deliverFulfillment(db, primaryId, now, actorId, order ? linkForOrder(order) : null, templates);
  }

  const groupId = read.fulfillment.shipmentGroupId;
  const before = await readShipmentGroup(db, groupId);
  if (!before || (expectedGroupRevision !== undefined && before.revision !== expectedGroupRevision)) {
    throw new ShippingGroupError('combine_refused');
  }
  const members = await listShipmentGroupMembers(db, groupId);
  const targets = [];
  for (const member of members) {
    const order = await readOrder(db, member.orderId);
    if (!order) throw new NotFoundError(member.orderId);
    targets.push({ fulfillment: member.fulfillment, order, link: linkForOrder(order) });
  }
  const delivered = await transitionFulfillmentGroup(
    db, 'deliver', groupId, before.revision, primaryId, targets, now, actorId, templates,
  );
  if (!delivered) throw new ShippingGroupError('combine_refused');
  return delivered;
}

/** Edit tracking on every still-pending member before any shipment email exists. */
export async function updateShipmentGroupDetails(
  db: Db,
  primaryId: string,
  details: FulfillmentDetails,
): Promise<Fulfillment> {
  const read = await readFulfillment(db, primaryId);
  if (!read) throw new NotFoundError(primaryId);
  if (!read.fulfillment.shipmentGroupId) return updateFulfillmentDetails(db, primaryId, details);

  let primary = read.fulfillment;
  const groupId = read.fulfillment.shipmentGroupId;
  const sets: SQL[] = [];
  if (details.carrier !== undefined) sets.push(sql`carrier = ${details.carrier}`);
  if (details.trackingNumber !== undefined) sets.push(sql`tracking_number = ${details.trackingNumber}`);
  if (sets.length === 0) throw new BadRequestError('details');

  const res = await db.execute(sql`
    WITH group_lock AS (
      SELECT g.* FROM shop_shipment_groups g WHERE g.id = ${groupId} FOR UPDATE
    ), members AS (
      SELECT f.* FROM shop_fulfillments f
        JOIN group_lock g ON f.shipment_group_id = g.id
       ORDER BY f.id FOR UPDATE OF f
    ), valid AS (
      SELECT (SELECT count(*) FROM group_lock) = 1
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.status <> 'pending') AS ok
    ), ful AS (
      UPDATE shop_fulfillments f
         SET ${sql.join(sets, sql`, `)}, revision = f.revision + 1
        FROM members m, valid v
       WHERE f.id = m.id AND v.ok
      RETURNING ${sql.raw(returning('f'))}
    )
    SELECT ${sql.raw(returning('f'))}, ${LINE_AGG} FROM ful f WHERE f.id = ${primaryId}`);

  const row = res.rows[0];
  if (row) return rowToFulfillment(row);
  primary = (await readFulfillment(db, primaryId))?.fulfillment ?? primary;
  if (primary.status !== 'pending') throw new ShippingGroupError('already_shipped');
  throw new ShippingGroupError('combine_refused');
}

/**
 * Cancel one member of an unbooked group. A live courier must be called off first;
 * otherwise the box would lose a sibling while a van is still coming for it. The
 * cancelled row is detached, and a group left with fewer than two standing parcels
 * is dissolved so the admin never has to manage a one-member "combined" shipment.
 */
export async function cancelShipmentGroupMember(
  db: Db,
  primaryId: string,
  now: number,
  actorId: string | null,
): Promise<Fulfillment> {
  const read = await readFulfillment(db, primaryId);
  if (!read) throw new NotFoundError(primaryId);
  const groupId = read.fulfillment.shipmentGroupId;
  if (!groupId) return cancelFulfillment(db, primaryId, now, actorId);

  /* Cancel, detach and dissolve a one-member remainder in ONE statement. The
   * group and every sibling are locked before the validity check, so a concurrent
   * combine/ship cannot slip a new member into the box between those steps. */
  const res = await db.execute(sql`
    WITH group_lock AS (
      SELECT g.* FROM shop_shipment_groups g WHERE g.id = ${groupId} FOR UPDATE
    ), members AS (
      SELECT f.* FROM shop_fulfillments f
        JOIN group_lock g ON f.shipment_group_id = g.id
       ORDER BY f.id FOR UPDATE OF f
    ), valid AS (
      SELECT (SELECT count(*) FROM group_lock) = 1
        AND NOT EXISTS (
          SELECT 1 FROM members m
           WHERE m.status <> 'pending'
              OR (m.provider_ref IS NOT NULL
                  AND m.courier_state NOT IN ('draft', 'cancelled', 'failed', 'returned'))
        ) AS ok
    ), cancelled AS (
      UPDATE shop_fulfillments f
         SET status = 'cancelled', shipment_group_id = NULL,
             provider = NULL, provider_ref = NULL, provider_status = NULL,
             courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL, revision = f.revision + 1
        FROM members m, valid v
       WHERE f.id = m.id AND m.id = ${primaryId} AND v.ok
      RETURNING ${sql.raw(returning('f'))}
    ), cancelled_timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), f.order_id,
             'fulfillment_cancelled', 'Fulfillment cancelled', ${now}, ${actorId}::text
        FROM cancelled f RETURNING 1
    ), standing AS (
      SELECT count(*) FILTER (WHERE id <> ${primaryId} AND status <> 'cancelled') AS n
        FROM members
       HAVING EXISTS (SELECT 1 FROM cancelled)
    ), remaining_invalidated AS (
      /* The box changed even when two or more siblings remain. Any Terminal
       * draft still describes the old item list, so clear it before a rebook. */
      UPDATE shop_fulfillments f
         SET provider = NULL, provider_ref = NULL, provider_status = NULL,
             courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL, revision = f.revision + 1
        FROM members m, valid v, standing s
       WHERE f.id = m.id AND m.id <> ${primaryId} AND v.ok AND s.n >= 2
      RETURNING 1
    ), group_bumped AS (
      UPDATE shop_shipment_groups g SET revision = g.revision + 1, provider_cost_minor = NULL
        FROM standing s, valid v
       WHERE g.id = ${groupId} AND v.ok AND s.n >= 2
      RETURNING g.id
    ), remaining_detached AS (
      UPDATE shop_fulfillments f
         SET shipment_group_id = NULL, provider = NULL, provider_ref = NULL,
             provider_status = NULL, courier_state = NULL,
             carrier = CASE WHEN f.provider_ref IS NULL THEN f.carrier ELSE NULL END,
             tracking_number = CASE WHEN f.provider_ref IS NULL THEN f.tracking_number ELSE NULL END,
             tracking_url = CASE WHEN f.provider_ref IS NULL THEN f.tracking_url ELSE NULL END,
             label_url = CASE WHEN f.provider_ref IS NULL THEN f.label_url ELSE NULL END,
             provider_cost_minor = NULL, provider_synced_at = NULL,
             provider_last_error = NULL, revision = f.revision + 1
        FROM members m, valid v, standing s
       WHERE f.id = m.id AND m.id <> ${primaryId} AND v.ok AND s.n <= 1
      RETURNING ${sql.raw(returning('f'))}
    ), detach_done AS (
      SELECT count(*) AS done FROM remaining_detached
    ), dissolved AS (
      DELETE FROM shop_shipment_groups g USING valid v, standing s, detach_done d
       WHERE g.id = ${groupId} AND v.ok AND s.n <= 1 AND d.done >= 0 RETURNING g.id
    ), ungroup_timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), f.order_id,
             'shipment_ungrouped', 'Removed from combined shipment', ${now}, ${actorId}::text
        FROM remaining_detached f RETURNING 1
    )
    SELECT ${sql.raw(returning('f'))}, ${LINE_AGG} FROM cancelled f`);

  const row = res.rows[0];
  if (row) return rowToFulfillment(row);

  const after = await readFulfillment(db, primaryId);
  if (!after) throw new NotFoundError(primaryId);
  if (after.fulfillment.status !== 'pending') throw new ShippingGroupError('already_shipped');
  const members = await listShipmentGroupMembers(db, groupId);
  if (members.some((member) => !rebookable(member.fulfillment))) {
    throw new ShippingGroupError('courier_booked_cancel_first');
  }
  throw new ShippingGroupError('ungroup_refused');
}

/** The one courier fee for a combined box, stored once for reporting. */
export async function setShipmentGroupCost(
  db: Db,
  groupId: string,
  costMinor: number | null,
): Promise<void> {
  await db.execute(sql`
    UPDATE shop_shipment_groups
       SET provider_cost_minor = ${costMinor}::bigint, revision = revision + 1
     WHERE id = ${groupId}`);
}
