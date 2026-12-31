import { sql, type SQL } from 'drizzle-orm';
import { DbError } from '../../../db/client';
import type { Db } from '../../../db/client';
import { NotFoundError } from '../../../repo/errors';
import {
  readFulfillment,
  returning,
  rowToFulfillment,
  type CourierProvider,
  type CourierState,
  type Fulfillment,
} from './fulfillments';

/**
 * COURIER WRITES ON A PARCEL — Orders owns shop_fulfillments, so the courier
 * columns migration 0980 added to it are written HERE, by the same rules as
 * every other write in this folder: one guarded statement, the timeline row
 * in the same statement, never a transaction.
 *
 * The guard for booking and drafting is the courier state, not the revision:
 * a parcel may be (re)booked only while nobody else has a live booking on it.
 * Zero rows back means someone got there first, which the route reports as
 * 409 already_booked rather than as a stale write.
 *
 * `revision` moves on every write that changes something a stale reader would
 * care about, because the admin's optimistic reads and the ship/deliver CAS in
 * `fulfillments.ts` are keyed on it — a courier write that left it alone would
 * let a stale ship dialog win a race it should have lost. The one write that
 * deliberately does NOT move it unconditionally is a snapshot replay — see
 * `recordCourierSnapshot`.
 */
export class CourierConflictError extends Error {
  readonly code = 'already_booked' as const;

  /**
   * `already_booked` (the default): this PARCEL already has a live booking.
   * `ref_in_use`: the (provider, provider_ref) pair belongs to ANOTHER shipment
   * owner — another standalone parcel or another combined group — so the unique
   * index fired rather than one parcel being rebooked.
   */
  readonly reason: 'already_booked' | 'ref_in_use';

  constructor(id: string, reason: 'already_booked' | 'ref_in_use' = 'already_booked') {
    super(
      reason === 'ref_in_use'
        ? `parcel ${id}: that provider reference is already booked on another parcel`
        : `parcel ${id} already has a courier`,
    );
    this.name = 'CourierConflictError';
    this.reason = reason;
  }
}

const LINES = sql`(SELECT COALESCE(json_agg(json_build_object('id', fl.id, 'order_line_id', fl.order_line_id,
                                                              'qty', fl.qty) ORDER BY fl.id), '[]'::json)
                    FROM shop_fulfillment_lines fl WHERE fl.fulfillment_id = ful.id) AS lines`;

/** courier_state values from which a new draft/booking is allowed. Mirrors canBook() in the UI. */
const REBOOKABLE = sql`(courier_state IS NULL OR courier_state IN ('draft', 'cancelled', 'failed', 'returned'))`;

export async function readFulfillmentByProviderRef(
  db: Db,
  provider: CourierProvider,
  providerRef: string,
): Promise<Fulfillment | null> {
  const res = await db.execute(sql`
    SELECT ${sql.raw(returning('ful'))}, ${LINES}
      FROM shop_fulfillments ful
     WHERE ful.provider = ${provider} AND ful.provider_ref = ${providerRef}
     ORDER BY ful.created_at ASC, ful.id ASC LIMIT 1`);
  const row = res.rows[0];
  return row ? rowToFulfillment(row) : null;
}

/** Every member sharing a waybill. A webhook/poll still applies once through the
 *  deterministic primary above; this read is for diagnostics and group hydration. */
export async function readFulfillmentsByProviderRef(
  db: Db,
  provider: CourierProvider,
  providerRef: string,
): Promise<Fulfillment[]> {
  const res = await db.execute(sql`
    SELECT ${sql.raw(returning('ful'))}, ${LINES}
      FROM shop_fulfillments ful
     WHERE ful.provider = ${provider} AND ful.provider_ref = ${providerRef}
     ORDER BY ful.created_at ASC, ful.id ASC`);
  return res.rows.map(rowToFulfillment);
}

/** The owner-scoped unique index a booking/draft can collide with. */
const PROVIDER_REF_UNIQUE_CONSTRAINT = 'shop_fulfillments_provider_ref_uq';

/** The exact parcel membership a courier request was priced against. The final
 *  write refuses if a combine/ungroup or details edit changed it while the
 *  provider call was in flight. */
export interface CourierWriteSnapshot {
  groupId: string | null;
  groupRevision: number | null;
  members: { id: string; revision: number }[];
}

async function guardedUpdate(
  db: Db,
  id: string,
  set: SQL,
  guard: SQL,
  timeline: SQL | null,
  groupGuard?: SQL,
  groupCostMinor?: number | null,
  snapshot?: CourierWriteSnapshot,
): Promise<Fulfillment | null> {
  /* A grouped write widens to every sibling, but only when EVERY sibling passes
   * the same guard. Without the NOT EXISTS, one shipped sibling would be skipped
   * while its pending brothers updated — a half-booked or half-cancelled box. */
  const groupId = sql`(SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id} AND shipment_group_id IS NOT NULL)`;
  const wholeGroup = groupGuard
    ? sql`(NOT EXISTS (SELECT 1 FROM shop_fulfillments target WHERE target.id = ${id} AND target.shipment_group_id IS NOT NULL)
           OR NOT EXISTS (SELECT 1 FROM shop_fulfillments sibling
                           WHERE sibling.shipment_group_id = ${groupId} AND NOT (${groupGuard})))`
    : sql`true`;
  const snapshotGuard = snapshot
    ? snapshot.groupId === null
      ? sql`((SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id}) IS NULL
             AND (SELECT revision FROM shop_fulfillments WHERE id = ${id}) = ${snapshot.members[0]?.revision ?? -1})`
      : (() => {
          const members = JSON.stringify(snapshot.members);
          return sql`((SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id}) = ${snapshot.groupId}
             AND (SELECT revision FROM shop_shipment_groups WHERE id = ${snapshot.groupId}) = ${snapshot.groupRevision}
             AND NOT EXISTS (
               SELECT 1 FROM shop_fulfillments existing
                WHERE existing.shipment_group_id = ${snapshot.groupId}
                  AND NOT EXISTS (
                    SELECT 1 FROM jsonb_to_recordset(${members}::jsonb) AS expected(id text, revision integer)
                     WHERE expected.id = existing.id AND expected.revision = existing.revision
                  )
             )
             AND NOT EXISTS (
               SELECT 1 FROM jsonb_to_recordset(${members}::jsonb) AS expected(id text, revision integer)
                WHERE NOT EXISTS (
                  SELECT 1 FROM shop_fulfillments existing
                   WHERE existing.id = expected.id AND existing.shipment_group_id = ${snapshot.groupId}
                     AND existing.revision = expected.revision
                )
             ))`;
        })()
    : sql`true`;
  const ctes: SQL[] = [
    /* Every grouped writer takes the group lock before any member lock. Postgres
     * refuses to lock the nullable side of an outer join, so the row is locked on
     * its own and `group_lock` stays one row, with a NULL id for a lone parcel. */
    sql`group_row AS (
      SELECT g.id FROM shop_shipment_groups g
       WHERE g.id = (SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id})
       FOR UPDATE
    )`,
    sql`group_lock AS (SELECT (SELECT id FROM group_row) AS id)`,
    sql`member_lock AS (
      SELECT f.* FROM shop_fulfillments f
       WHERE ((SELECT id FROM group_lock) IS NOT NULL
              AND f.shipment_group_id = (SELECT id FROM group_lock))
          OR ((SELECT id FROM group_lock) IS NULL AND f.id = ${id})
       ORDER BY f.id FOR UPDATE OF f
    )`,
    sql`primary_valid AS (
      SELECT EXISTS (
        SELECT 1 FROM member_lock f
         WHERE f.id = ${id}
           AND (
             f.shipment_group_id = (SELECT id FROM group_lock)
             OR ((SELECT id FROM group_lock) IS NULL AND f.shipment_group_id IS NULL)
           )
      ) AS ok
    )`,
    sql`ful AS (
      UPDATE shop_fulfillments f
         SET ${set}, revision = revision + 1
        /* Only f may expose the parcel's own column names: SET and the guards use them unqualified. */
        FROM group_lock gl, (SELECT id AS member_id, shipment_group_id AS member_group FROM member_lock) m, primary_valid pv
       WHERE pv.ok
         AND ((gl.id IS NOT NULL AND m.member_group = gl.id)
              OR (gl.id IS NULL AND m.member_id = ${id}))
         AND f.id = m.member_id
         AND ${guard} AND ${wholeGroup} AND ${snapshotGuard}
      RETURNING ${sql.raw(returning('f'))})`,
  ];
  if (groupCostMinor !== undefined) {
    ctes.push(sql`group_cost AS (
      UPDATE shop_shipment_groups g
         SET provider_cost_minor = ${groupCostMinor}::bigint, revision = g.revision + 1
        FROM ful WHERE g.id = ful.shipment_group_id
      RETURNING 1)`);
  }
  if (timeline) ctes.push(timeline);
  try {
    const res = await db.execute(sql`WITH ${sql.join(ctes, sql`, `)}
      SELECT ${sql.raw(returning())}, ${LINES} FROM ful
       ORDER BY (id = ${id}) DESC, created_at ASC, id ASC LIMIT 1`);
    const row = res.rows[0];
    return row ? rowToFulfillment(row) : null;
  } catch (err) {
    /*
     * A retried booking the courier answered twice, or two admins racing the
     * same waybill, lands here as a raw 23505 — `server/middleware/errors.ts`
     * has no row for it, so left unclassified it would answer
     * `{"error":"internal"}` and be retried five times for a request whose
     * answer can never change. Classified into the same conflict family as
     * the courier_state guard above, but tagged `ref_in_use` so a caller can
     * tell "this parcel is spoken for" apart from "that reference belongs to
     * someone else".
     */
    if (err instanceof DbError && err.constraint === PROVIDER_REF_UNIQUE_CONSTRAINT) {
      throw new CourierConflictError(id, 'ref_in_use');
    }
    throw err;
  }
}

const timelineRow = (type: string, message: string, now: number, actorId: string | null): SQL => sql`timeline AS (
  INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
  SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), ful.order_id, ${type}, ${message}, ${now}, ${actorId}::text FROM ful RETURNING 1)`;

/**
 * Classify a CAS that matched nothing: the parcel is either gone or already
 * spoken for. Read AFTER the write, never before — a pre-check decides against
 * a snapshot the concurrent booking has already invalidated, which is the whole
 * argument `fulfillments.ts` makes about over-fulfilment.
 */
async function conflictOrMissing(db: Db, id: string): Promise<never> {
  const read = await readFulfillment(db, id);
  if (!read) throw new NotFoundError(id);
  throw new CourierConflictError(id);
}

export async function recordCourierDraft(
  db: Db,
  id: string,
  a: { provider: CourierProvider; providerRef: string; now: number },
  snapshot?: CourierWriteSnapshot,
): Promise<Fulfillment> {
  const row = await guardedUpdate(
    db,
    id,
    sql`provider = ${a.provider}, provider_ref = ${a.providerRef}, courier_state = 'draft', provider_status = NULL,
        tracking_url = NULL, label_url = NULL, provider_cost_minor = NULL, provider_last_error = NULL, provider_synced_at = ${a.now}`,
    sql`status = 'pending' AND ${REBOOKABLE}`,
    null,
    sql`status = 'pending' AND ${REBOOKABLE}`,
    null,
    snapshot,
  );
  return row ?? conflictOrMissing(db, id);
}

export async function recordCourierBooking(
  db: Db,
  id: string,
  a: {
    provider: CourierProvider;
    providerRef: string;
    carrier: string;
    trackingNumber: string;
    trackingUrl: string | null;
    labelUrl: string | null;
    costMinor: number | null;
    rawStatus: string;
    state: CourierState;
    now: number;
    actorId: string | null;
    message: string;
  },
  snapshot?: CourierWriteSnapshot,
): Promise<Fulfillment> {
  const row = await guardedUpdate(
    db,
    id,
    sql`provider = ${a.provider}, provider_ref = ${a.providerRef}, carrier = ${a.carrier}, tracking_number = ${a.trackingNumber},
        tracking_url = ${a.trackingUrl}::text, label_url = ${a.labelUrl}::text,
        provider_cost_minor = CASE WHEN shipment_group_id IS NULL THEN ${a.costMinor}::bigint ELSE NULL END,
        provider_status = ${a.rawStatus}, courier_state = ${a.state}, provider_synced_at = ${a.now}, provider_last_error = NULL`,
    sql`status = 'pending' AND ${REBOOKABLE}`,
    timelineRow('courier_booked', a.message, a.now, a.actorId),
    sql`status = 'pending' AND ${REBOOKABLE}`,
    a.costMinor,
    snapshot,
  );
  return row ?? conflictOrMissing(db, id);
}

/**
 * Apply what the courier says now. The timeline row is written ONLY when the
 * raw status actually changed, so a replayed webhook or an idle poll adds
 * nothing. Links are COALESCEd: a courier that stops sending a URL it once sent
 * does not erase it — but see `links` below for the one row state where a
 * courier's link is not learned at all.
 *
 * `revision` moves under the SAME condition as the timeline row — an idle poll
 * or a redelivered webhook that reports the status we already have must not
 * bump it, or it would invalidate a concurrently open admin view (and the
 * ship/deliver CAS in `fulfillments.ts`) for a change that never happened.
 *
 * ── TWO UPDATES, AND THAT IS THE WHOLE POINT ──────────────────────────────
 *
 * "Did this change anything" is decided by the UPDATE's own WHERE, never by a
 * value read beside it. The obvious shape — a `prev` CTE reading
 * `provider_status`, then one UPDATE that compares against it — is wrong under
 * concurrency, and wrong in exactly the case this subsystem lives in: the
 * sweep and a webhook applying the SAME status at the same moment.
 *
 * Every sub-statement in one statement shares one snapshot, so a `prev` read is
 * a value from before either writer started. Under READ COMMITTED an UPDATE
 * that meets a row another transaction has just committed does NOT use that
 * snapshot: it blocks on the row lock and then re-evaluates its WHERE against
 * the NEWEST row version (EvalPlanQual). So the comparison in a WHERE is
 * re-judged against what is actually there, while a comparison against `prev`
 * is not — and both writers would read the old status, both would answer
 * `changed = true`, and the parcel would grow two identical `courier_update`
 * rows on its timeline for one thing that happened once.
 *
 * Hence: one UPDATE whose WHERE carries the "is this new?" test, and a second
 * that does the rest of the work when it was not. The two are mutually
 * exclusive by `NOT EXISTS (SELECT 1 FROM changed)` — which also orders them,
 * since a data-modifying CTE another CTE reads runs to completion first —
 * because Postgres will not update one row twice in one statement.
 *
 * The second UPDATE deliberately does NOT re-test `provider_status`. Testing it
 * would leave the raced case matching neither branch (the first is refused by
 * the newest version, the second by the snapshot's), and a parcel that plainly
 * exists would come back as a 404.
 *
 * NO REBOOKABLE GUARD, deliberately — a snapshot is the courier telling us what
 * happened, not us asking for something. The only condition is that a booking
 * exists to be updated, so a parcel shipped by hand cannot be moved by a
 * webhook that guessed its id.
 */
export async function recordCourierSnapshot(
  db: Db,
  id: string,
  a: {
    rawStatus: string;
    state: CourierState;
    trackingNumber?: string | null;
    trackingUrl?: string | null;
    labelUrl?: string | null;
    carrier?: string | null;
    now: number;
    message: string;
  },
): Promise<{ fulfillment: Fulfillment; changed: boolean }> {
  /*
   * ── A CANCELLED PARCEL LEARNS NO LINKS, AND KEEPS NONE ───────────────────
   *
   * `recordCourierCancelled` NULLs carrier, tracking number, tracking page and
   * label precisely so a later ship-by-hand mails none of them. Two separate
   * things would otherwise put them back, and BOTH are the ordinary sequence
   * rather than an exotic one:
   *
   * 1. WE CANCELLED, AND THE COURIER CONFIRMS IT. Cancelling at the courier is
   *    what MAKES it send its own `cancelled` event, and both adapters fill
   *    every field they know on every event — so a plain COALESCE handed all
   *    four straight back on the confirmation. Caught by `live`, which tests
   *    the row's EXISTING state (under `SET`, the value from before this
   *    statement): a parcel that is already cancelled never re-acquires a
   *    customer-facing link, while a cancel the courier overrode by delivering
   *    anyway heals on the NEXT event — by then `courier_state` is no longer
   *    `cancelled` and the links fill normally.
   *
   * 2. THE COURIER CANCELLED, AND WE ARE HEARING IT FIRST. No admin cancel came
   *    before it, so the row still says `booked` and `live` is true — the
   *    existing-state test cannot see this one at all. What arrives is a live
   *    waybill for a collection nobody is coming to make, and the operator's
   *    next move is to ship the parcel by hand, which mails the carrier's name,
   *    the tracking number and a tracking page that will never move. Caught by
   *    `cancelling`, which tests the INCOMING state: the two doors into
   *    `courier_state = 'cancelled'` must leave the row in the same condition,
   *    or which one was used decides what the customer is told.
   *
   * `cancelling` is decided in TypeScript rather than in SQL because it is a
   * property of the argument, not of the row — there is nothing concurrent
   * about it to lose to a snapshot. It applies to both UPDATEs below: on the
   * `same` branch the columns are already NULL (only a row that is already
   * cancelled can take it with this state), so writing NULL again is a no-op
   * kept for the property rather than for the effect.
   *
   * Everything that is not customer-facing — the raw status, our reading of it,
   * when we heard, and the `courier_update` timeline row — lands regardless.
   */
  const cancelling = a.state === 'cancelled';
  const live = sql`f.courier_state IS DISTINCT FROM 'cancelled'`;
  const learn = (value: string | null | undefined, column: SQL): SQL =>
    cancelling
      ? sql`NULL::text`
      : sql`CASE WHEN ${live} THEN COALESCE(${value ?? null}::text, ${column}) ELSE ${column} END`;
  const links = sql`
        tracking_number = ${learn(a.trackingNumber, sql`f.tracking_number`)},
        tracking_url = ${learn(a.trackingUrl, sql`f.tracking_url`)},
        label_url = ${learn(a.labelUrl, sql`f.label_url`)},
        carrier = ${learn(a.carrier, sql`f.carrier`)}`;
  const sameBooking = sql`f.provider = (SELECT provider FROM shop_fulfillments WHERE id = ${id})
        AND f.provider_ref = (SELECT provider_ref FROM shop_fulfillments WHERE id = ${id})`;
  const res = await db.execute(sql`
    WITH changed AS (
      UPDATE shop_fulfillments f SET
        provider_status = ${a.rawStatus}, courier_state = ${a.state}, provider_synced_at = ${a.now}, provider_last_error = NULL,
        ${links}, revision = f.revision + 1
       WHERE (f.id = ${id} OR f.shipment_group_id = (SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id} AND shipment_group_id IS NOT NULL))
         AND f.provider_ref IS NOT NULL
         AND ${sameBooking}
         AND f.provider_status IS DISTINCT FROM ${a.rawStatus}::text
      RETURNING ${sql.raw(returning('f'))}),
    same AS (
      UPDATE shop_fulfillments f SET
        courier_state = ${a.state}, provider_synced_at = ${a.now}, provider_last_error = NULL,
        ${links}
       WHERE (f.id = ${id} OR f.shipment_group_id = (SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id} AND shipment_group_id IS NOT NULL))
         AND f.provider_ref IS NOT NULL
         AND ${sameBooking}
         AND NOT EXISTS (SELECT 1 FROM changed c WHERE c.id = f.id)
      RETURNING ${sql.raw(returning('f'))}),
    timeline AS (
      INSERT INTO shop_order_events (id, order_id, type, message, occurred_at, actor_id)
      SELECT 'oev_' || replace(gen_random_uuid()::text, '-', ''), changed.order_id, 'courier_update', ${a.message}, ${a.now}, NULL::text
        FROM changed RETURNING 1)
    SELECT * FROM (
      SELECT ${sql.raw(returning('ful'))}, true AS changed, ${LINES},
             EXISTS (SELECT 1 FROM changed) AS any_changed
        FROM changed ful
      UNION ALL
      SELECT ${sql.raw(returning('ful'))}, false AS changed, ${LINES},
             EXISTS (SELECT 1 FROM changed) AS any_changed
        FROM same ful
    ) result
    ORDER BY (result.id = ${id}) DESC, result.created_at ASC, result.id ASC
    LIMIT 1`);
  const row = res.rows[0];
  /* Neither branch matched, which is only ever "no such parcel" or "that parcel
     has no courier on it" — the two WHEREs differ solely in the status test,
     and the second has none. */
  if (!row) throw new NotFoundError(id);
  return { fulfillment: rowToFulfillment(row), changed: row.any_changed === true };
}

/**
 * Call off a courier that is not coming, and take back every promise made in
 * its name.
 *
 * CLEARS `carrier`, `tracking_number`, `tracking_url` AND `label_url` —
 * everything a later ship-by-hand would otherwise mail to the customer
 * unchanged, quoting a courier that will never show up. `provider` and
 * `provider_ref` are the two columns this does NOT touch: a webhook already in
 * flight when the operator cancelled must still be able to find this parcel by
 * them.
 *
 * GUARDED BY `status = 'pending' AND provider_ref IS NOT NULL`, not just the
 * second half: there is no courier to call off before one was ever booked, and
 * a parcel that has already shipped has a shipment email out the door quoting
 * whatever it quoted — cancelling the courier after the fact would make the
 * row disagree with what the customer was told. Zero rows back is a
 * `CourierConflictError` when the parcel exists in either of those states, and
 * a `NotFoundError` only when it does not exist at all.
 */
export async function recordCourierCancelled(
  db: Db,
  id: string,
  a: { now: number; actorId: string | null; message: string },
): Promise<Fulfillment> {
  const row = await guardedUpdate(
    db,
    id,
    sql`carrier = NULL, tracking_number = NULL, tracking_url = NULL, label_url = NULL,
        courier_state = 'cancelled',
        -- provider_status is the courier's own last raw word, never ours: an
        -- admin cancel is OUR decision, not something the courier said, so
        -- this clears to NULL rather than writing a made-up 'Cancelled'. A
        -- fabricated value here would read as "already the newest status" to
        -- recordCourierSnapshot's IS DISTINCT FROM guard the day the courier
        -- genuinely sends Cancelled for this parcel, and that real webhook
        -- would silently miss the timeline. NULL can never equal a courier's
        -- raw string, so a real one always still lands.
        provider_status = NULL, provider_synced_at = ${a.now}, provider_last_error = NULL`,
    sql`status = 'pending' AND provider_ref IS NOT NULL`,
    timelineRow('courier_cancelled', a.message, a.now, a.actorId),
    sql`status = 'pending' AND provider_ref IS NOT NULL`,
  );
  return row ?? conflictOrMissing(db, id);
}

export async function recordCourierSyncError(
  db: Db,
  id: string,
  a: { now: number; message: string },
): Promise<void> {
  await db.execute(sql`
    UPDATE shop_fulfillments
       SET provider_last_error = left(${a.message}::text, 500), provider_synced_at = ${a.now}, revision = revision + 1
     WHERE (id = ${id}
        OR shipment_group_id = (SELECT shipment_group_id FROM shop_fulfillments WHERE id = ${id} AND shipment_group_id IS NOT NULL))
       AND provider = (SELECT provider FROM shop_fulfillments WHERE id = ${id})
       AND provider_ref = (SELECT provider_ref FROM shop_fulfillments WHERE id = ${id})`);
}

/** Parcels with a live courier booking whose story is not over, oldest sync first.
 *  Grouped members share one waybill, so `DISTINCT ON` keeps one deterministic
 *  primary per booking and the cron calls the courier once per combined box. */
export async function listCourierParcelsToSync(db: Db, limit: number): Promise<Fulfillment[]> {
  const res = await db.execute(sql`
    SELECT ${sql.raw(returning('ful'))}, ${LINES}
      FROM (
        SELECT DISTINCT ON (f.provider, f.provider_ref)
               ${sql.raw(returning('f'))}
          FROM shop_fulfillments f
         WHERE f.provider_ref IS NOT NULL AND f.status IN ('pending', 'shipped')
           AND f.courier_state NOT IN ('draft', 'delivered', 'returned', 'cancelled', 'failed')
         ORDER BY f.provider, f.provider_ref, f.created_at ASC, f.id ASC
      ) ful
     ORDER BY ful.provider_synced_at ASC NULLS FIRST, ful.id ASC
     LIMIT ${limit}`);
  return res.rows.map(rowToFulfillment);
}

/** A refund from the courier lowers what the parcel cost. */
export async function recordCourierCost(db: Db, f: Pick<Fulfillment, 'id' | 'shipmentGroupId'>, costMinor: number): Promise<void> {
  await db.execute(f.shipmentGroupId
    ? sql`UPDATE shop_shipment_groups SET provider_cost_minor = ${costMinor}::bigint WHERE id = ${f.shipmentGroupId}`
    : sql`UPDATE shop_fulfillments SET provider_cost_minor = ${costMinor}::bigint WHERE id = ${f.id}`);
}
