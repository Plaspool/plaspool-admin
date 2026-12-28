ALTER TABLE shop_logistics_settings
  DROP CONSTRAINT "shop_logistics_settings_provider_ck",
  ADD CONSTRAINT "shop_logistics_settings_provider_ck"
    CHECK (provider IN ('manual', 'fez', 'terminal', 'travella', 'gigl'));--> statement-breakpoint
ALTER TABLE shop_fulfillments
  DROP CONSTRAINT "shop_fulfillments_provider_ck",
  ADD CONSTRAINT "shop_fulfillments_provider_ck"
    CHECK (provider IS NULL OR provider IN ('fez', 'terminal', 'travella', 'gigl'));--> statement-breakpoint
ALTER TABLE shop_logistics_webhooks
  DROP CONSTRAINT "shop_logistics_webhooks_provider_ck",
  ADD CONSTRAINT "shop_logistics_webhooks_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella', 'gigl'));--> statement-breakpoint
ALTER TABLE shop_logistics_places
  DROP CONSTRAINT "shop_logistics_places_provider_ck",
  ADD CONSTRAINT "shop_logistics_places_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella', 'gigl'));--> statement-breakpoint
ALTER TABLE shop_logistics_exports
  DROP CONSTRAINT "shop_logistics_exports_provider_ck",
  ADD CONSTRAINT "shop_logistics_exports_provider_ck"
    CHECK (provider IN ('fez', 'terminal', 'travella', 'gigl'));
