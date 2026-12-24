-- SHIPPING MATCHING (range 1440-1459; spec docs/superpowers/specs/2026-12-24-shipping-matching-design.md).
--
-- HAND-WRITTEN IN FULL, as every commerce migration is: drizzle-kit has never
-- seen these tables and can neither generate nor undo this DDL.
--
-- Product-owner shipping matching: when the same customer places multiple paid
-- online orders to the same shipping address before a courier delivery has been
-- booked, staff can combine them into one physical shipment and book one courier
-- pickup for the combined parcel. Each order keeps its own fulfilment row (its
-- own lines, its own fulfilled_qty accounting, its own timeline, its own emails,
-- its own mystery-box reveal), and every member fulfilment points at a shared
-- shop_shipment_groups row.
--
-- WHY A PARENT GROUP TABLE AND NOT A MULTI-ORDER FULFILMENT. shop_fulfillments
-- is 1:N from shop_orders and the shop_fulfillment_lines_apply trigger (ORD04)
-- refuses a fulfilment that reaches across orders. Relaxing that trigger would
-- unravel per-order fulfilled_qty accounting, per-order email dedupe keys
-- (shipment:<fulfillmentId>, delivered:<fulfillmentId>, review_invite:<orderId>),
-- per-order mystery-box reveal, and the storefront's per-order tracking view.
-- The group table lets one physical box carry N orders without touching any of
-- those invariants.
--
-- WHY THE BOOKING STAYS ON THE MEMBERS AND NOT THE GROUP. The courier columns
-- (provider, provider_ref, carrier, tracking, state) are fanned out to EVERY
-- member fulfilment rather than moved onto the group, so the whole existing
-- courier machinery — recordCourierBooking/Snapshot/Cancelled/Draft, the webhook
-- and sweep, the per-parcel label and slip PDFs, ship/deliver — keeps reading and
-- writing shop_fulfillments exactly as it always did, only across a wider row set.
-- The one figure that must NOT be duplicated across members is the courier's fee,
-- so provider_cost_minor lives on the GROUP (a single shared bill) and is NULL on
-- grouped member rows. The group table itself is therefore identity plus that fee.

CREATE TABLE shop_shipment_groups (
  id text PRIMARY KEY,
  -- Normalised customer email + shipping address (see server/shop/orders/matching.ts).
  -- Recorded so a re-read can prove the group's members still match; a drifted
  -- address refuses further combining rather than silently grouping two buyers.
  match_key text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  -- The single courier fee for the combined box. NULL until booked. Members carry
  -- NULL here so a report that sums provider_cost_minor never counts one delivery
  -- once per order.
  provider_cost_minor bigint,
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT shop_shipment_groups_provider_cost_ck CHECK (provider_cost_minor IS NULL OR provider_cost_minor >= 0),
  CONSTRAINT shop_shipment_groups_revision_ck CHECK (revision > 0)
);
--> statement-breakpoint
ALTER TABLE shop_fulfillments
  ADD COLUMN shipment_group_id text REFERENCES shop_shipment_groups(id) ON DELETE SET NULL;
--> statement-breakpoint
-- The old partial unique index assumed one parcel per (provider, provider_ref).
-- A grouped parcel deliberately shares its group's single waybill across every
-- member row. The owner key keeps that repetition inside ONE shipment group while
-- still refusing the same waybill on another group or standalone parcel, so a
-- webhook's deterministic primary always resolves to the only booking owner.
DROP INDEX shop_fulfillments_provider_ref_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX shop_fulfillments_provider_ref_uq
  ON shop_fulfillments (
    provider,
    provider_ref,
    (CASE
      WHEN shipment_group_id IS NULL THEN 'fulfillment:' || id
      ELSE 'group:' || shipment_group_id
    END)
  )
  WHERE provider_ref IS NOT NULL;
--> statement-breakpoint
-- Non-unique lookup so a webhook or a poll can resolve every member parcel of a
-- grouped booking by (provider, provider_ref).
CREATE INDEX shop_fulfillments_provider_ref_idx
  ON shop_fulfillments (provider, provider_ref) WHERE provider_ref IS NOT NULL;
--> statement-breakpoint
CREATE INDEX shop_fulfillments_shipment_group_idx
  ON shop_fulfillments (shipment_group_id) WHERE shipment_group_id IS NOT NULL;
--> statement-breakpoint
-- DROP-THEN-ADD, as 0990 and 1110: Postgres cannot widen a CHECK in place.
-- Strictly wider than 1110's list, so no existing row can fail it.
ALTER TABLE shop_order_events
  DROP CONSTRAINT shop_order_events_type_ck;
--> statement-breakpoint
ALTER TABLE shop_order_events
  ADD CONSTRAINT shop_order_events_type_ck CHECK (
    type IN ('placed', 'payment_authorized', 'payment_failed', 'paid',
             'fulfillment_created', 'shipped', 'delivered',
             'fulfillment_cancelled', 'cancelled', 'refunded', 'refund_failed',
             'courier_booked', 'courier_update', 'courier_cancelled', 'edited',
             'shipment_grouped', 'shipment_ungrouped'));
--> statement-breakpoint
-- COMPANY-ONLY PACKAGING: the SHIP FROM block on a parcel label and a packing
-- slip must print PlaSpool, never a personal staff name (e.g. "EMMA Abah").
-- The renderer in label.ts now hard-codes the brand as the sender name, but any
-- ship-from row already saved with a personal name is sanitised here so the
-- warehouse address on the courier's pickup sheet is also the company's.
UPDATE shop_logistics_settings
   SET ship_from = jsonb_set(ship_from, '{name}', '"PlaSpool"'::jsonb)
 WHERE id = 'main'
   AND ship_from IS NOT NULL
   AND COALESCE(ship_from->>'name', '') <> 'PlaSpool';
