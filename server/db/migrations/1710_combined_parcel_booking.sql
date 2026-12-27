-- Parcels combined into one box share one courier booking. 1440's index refused exactly that,
-- so a combined box could never be booked. Only a parcel on its own must own its reference.
DROP INDEX shop_fulfillments_provider_ref_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX shop_fulfillments_provider_ref_uq
  ON shop_fulfillments (provider, provider_ref)
  WHERE provider_ref IS NOT NULL AND shipment_group_id IS NULL;
