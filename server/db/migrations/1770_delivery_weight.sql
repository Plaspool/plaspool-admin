ALTER TABLE shop_shipping_options
  ADD COLUMN included_kg integer NOT NULL DEFAULT 5,
  ADD COLUMN per_kg_minor bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT shop_shipping_options_included_kg_ck CHECK (included_kg BETWEEN 0 AND 1000),
  ADD CONSTRAINT shop_shipping_options_per_kg_minor_ck CHECK (per_kg_minor >= 0);
--> statement-breakpoint
UPDATE shop_shipping_options
   SET per_kg_minor = CASE WHEN zone_id = 'zone_abuja' THEN 50000 ELSE 100000 END
 WHERE zone_id <> 'zone_international';
