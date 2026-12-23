-- Free-shipping discount codes: a third code kind whose value is a delivery
-- waiver rather than a reduction in the goods price, plus the columns that
-- carry the waived amount through the order and campaign ledger.
-- Spec: docs/superpowers/specs/2026-12-22-free-shipping-discount-codes-design.md
ALTER TABLE marketing_discount_codes
  ADD COLUMN IF NOT EXISTS shipping_cap_minor integer,
  ADD CONSTRAINT marketing_discount_codes_shipping_cap_ck
    CHECK (shipping_cap_minor IS NULL OR shipping_cap_minor > 0),
  ADD CONSTRAINT marketing_discount_codes_shipping_cap_kind_ck
    CHECK (shipping_cap_minor IS NULL OR kind = 'free_shipping');
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  DROP CONSTRAINT marketing_discount_codes_kind_ck,
  ADD CONSTRAINT marketing_discount_codes_kind_ck
    CHECK (kind IN ('percent', 'fixed_amount', 'free_shipping'));
--> statement-breakpoint
ALTER TABLE shop_orders
  ADD COLUMN IF NOT EXISTS shipping_waived integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT shop_orders_shipping_waived_ck
    CHECK (shipping_waived >= 0);
--> statement-breakpoint
ALTER TABLE marketing_discount_redemptions
  ADD COLUMN IF NOT EXISTS shipping_waived_minor integer,
  ADD CONSTRAINT marketing_discount_redemptions_shipping_waived_ck
    CHECK (shipping_waived_minor IS NULL OR shipping_waived_minor >= 0);
