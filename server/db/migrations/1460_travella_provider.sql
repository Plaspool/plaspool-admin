-- TRAVELLA IS A COURIER, SO FIVE CHECK CONSTRAINTS HAVE TO LEARN THE NAME (range 1460-1479).
--
-- Hand-written, like every commerce migration: `drizzle.config.ts` points only at
-- `server/db/schema.ts`, so drizzle-kit has never seen any of these tables. The
-- declarations are `server/shop/logistics/schema.ts` and the `shopFulfillments`
-- block of `server/db/commerce-schema.ts`, and both now spell the value list from
-- `PROVIDER_IDS` in `server/shop/logistics/port.ts` rather than repeating a
-- literal. `schema-parity.test.ts` reconciles the two by constraint NAME, so this
-- file changing a constraint's expression cannot break it — and the reason the
-- declarations are derived is precisely that they cannot drift from this file a
-- second time.
--
-- ═══ WHY THIS MIGRATION EXISTS AT ALL ═══
--
-- `.$type<'fez' | 'terminal'>()` is compile-time only and buys nothing at runtime,
-- which is the rule `server/db/commerce-schema.ts` states in its own header. The
-- CHECKs are the actual authority. So widening `ProviderId` in TypeScript without
-- touching these five constraints would produce the worst available failure: a
-- Travella booking that typechecks, passes every guard in `service.ts`, spends
-- real money at the courier, and then dies on `23514 check constraint
-- "shop_logistics_webhooks_provider_ck"` while trying to LOG the delivery. The
-- parcel is booked; the record of it is refused.
--
-- That is not hypothetical. It is the reason the webhook payload could not be
-- captured during reconnaissance on 2026-12-17: `POST
-- /api/shop/logistics/travella/webhook` was reaching the handler, and the insert
-- was the thing that failed.
--
-- ═══ WHY FIVE, AND WHY NOT FEWER ═══
--
-- Every table that can hold a courier's name pins that name:
--
--   shop_logistics_settings   — which courier is switched on at all. Without it,
--                               a Travella could never be SELECTED.
--   shop_fulfillments         — which courier booked this parcel. Without it, a
--                               Travella booking could never be RECORDED.
--   shop_logistics_webhooks   — whose callback arrived. Without it, a verified
--                               delivery is logged as a failure to log.
--   shop_logistics_places     — a courier's own cached city list. Travella
--                               publishes none (there is no such endpoint, and the
--                               adapter omits `places`), so nothing writes here
--                               today — but a cache table whose CHECK names two
--                               couriers is a lie about the third, and the next
--                               courier that does publish a list would inherit the
--                               bug. Same for:
--   shop_logistics_exports    — the international catalogue. Travella is
--                               Nigeria-only today and the adapter omits
--                               `exports` as well.
--
-- LEAVING THE LAST TWO ALONE IS THE TRAP THIS FILE IS DOCUMENTING. They cost
-- nothing to widen and everything to forget, because a constraint that is only
-- wrong once somebody needs it is found at the worst possible moment.
--
-- ═══ WHY WIDENING IS SAFE IN BOTH DIRECTIONS ═══
--
-- A CHECK is a ceiling, not a floor: relaxing it cannot invalidate a single
-- existing row, so there is no backfill, no `NOT VALID`, and no data window in
-- which old rows are unverified. Rolling this migration back is also safe — a row
-- already carrying 'travella' would be refused by the OLD constraint, which is
-- exactly the behaviour a rollback is asking for, and the operator would hear
-- about it as a refusal rather than as silent corruption.
--
-- Plain `DROP CONSTRAINT`, not `IF EXISTS`. If one of these five is missing from a
-- database that says it ran 0990, 0992 and 1080, the ledger and the schema
-- disagree, and this migration should stop rather than quietly paper over it. The
-- migrator runs a file in one transaction, so a failure on the third statement
-- leaves the first two unapplied.
ALTER TABLE shop_logistics_settings
  DROP CONSTRAINT "shop_logistics_settings_provider_ck",
  ADD CONSTRAINT "shop_logistics_settings_provider_ck"
    CHECK (provider IN ('manual', 'fez', 'terminal', 'travella'));--> statement-breakpoint

ALTER TABLE shop_fulfillments
  DROP CONSTRAINT "shop_fulfillments_provider_ck",
  ADD CONSTRAINT "shop_fulfillments_provider_ck"
    CHECK (provider IS NULL OR provider IN ('fez', 'terminal', 'travella'));--> statement-breakpoint

ALTER TABLE shop_logistics_webhooks
  DROP CONSTRAINT "shop_logistics_webhooks_provider_ck",
  ADD CONSTRAINT "shop_logistics_webhooks_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella'));--> statement-breakpoint

ALTER TABLE shop_logistics_places
  DROP CONSTRAINT "shop_logistics_places_provider_ck",
  ADD CONSTRAINT "shop_logistics_places_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella'));--> statement-breakpoint

ALTER TABLE shop_logistics_exports
  DROP CONSTRAINT "shop_logistics_exports_provider_ck",
  ADD CONSTRAINT "shop_logistics_exports_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella'));
