-- One discount made of several: free delivery, reductions by category or tag, limits and
-- conditions, held together in `combo`. 'choice' is offered to the shopper and never applied for them.
ALTER TABLE marketing_discount_codes ADD COLUMN IF NOT EXISTS combo jsonb;
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  DROP CONSTRAINT marketing_discount_codes_kind_ck,
  ADD CONSTRAINT marketing_discount_codes_kind_ck
    CHECK (kind IN ('percent','fixed_amount','free_shipping','combo'));
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  ADD CONSTRAINT marketing_discount_codes_combo_ck
    CHECK ((kind = 'combo') = (combo IS NOT NULL)
           AND (combo IS NULL OR (jsonb_typeof(combo) = 'object' AND currency IS NOT NULL)));
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  DROP CONSTRAINT marketing_discount_codes_apply_mode_ck,
  ADD CONSTRAINT marketing_discount_codes_apply_mode_ck
    CHECK (apply_mode IN ('code','auto') OR (apply_mode = 'choice' AND kind = 'combo'));
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  DROP CONSTRAINT marketing_discount_codes_auto_link_ck,
  ADD CONSTRAINT marketing_discount_codes_auto_link_ck
    CHECK (apply_mode = 'code' OR promotion_id IS NOT NULL OR kind = 'combo');
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  DROP CONSTRAINT marketing_discount_codes_scope_kind_ck,
  ADD CONSTRAINT marketing_discount_codes_scope_kind_ck
    CHECK (kind NOT IN ('free_shipping','combo')
           OR (scope_categories = '{}'::text[] AND scope_tags = '{}'::text[]));
--> statement-breakpoint
ALTER TABLE shop_carts
  DROP CONSTRAINT shop_carts_promotion_choice_ck,
  ADD CONSTRAINT shop_carts_promotion_choice_ck
    CHECK (promotion_choice IS NULL OR promotion_choice = 'none' OR promotion_choice ~ '^(prm|dsc)_');
