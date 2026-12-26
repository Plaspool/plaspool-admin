-- Which automatic offer a shopper gets, when more than one covers them.
--
-- ONE COLUMN, THREE STATES, and the middle one is why it is not a boolean.
--
--   NULL      never decided. The shop gives them its best, exactly as it does
--             today, so every cart row written before this migration keeps
--             behaving identically and no backfill runs.
--   'none'    the shopper looked at the offers and declined them all. This is NOT
--             the same row as NULL and cannot be folded into it: a cart priced
--             with no discount would otherwise have the discount silently handed
--             back on the next reprice, which is a refusal overwritten by a
--             default. The sentinel is spelled rather than stored as NULL because
--             NULL is already spent on "undecided", and a second column to say
--             "the NULL was on purpose" is two columns that can disagree.
--   'prm_…'   the shopper chose that programme. The prefix is `ID.promotion` in
--             `server/marketing/ids.ts`, so the shape is checkable here.
--
-- THE ID IS NOT A FOREIGN KEY, deliberately, and this is the same call migration
-- 1500 made for `marketing_promotions.audience_id`. A cart is a short-lived,
-- abandoned-by-most row; a RESTRICT key would make archiving-safe deletion of a
-- campaign depend on every basket left lying around, and CASCADE would erase a
-- shopper's stated refusal for a programme that was never on their order. The
-- route refuses an id it is not currently offering, and `priceCart` treats a
-- choice that no longer qualifies as undecided rather than as an error — a
-- shopper must be able to pay.
--
-- NOTHING IS FROZEN FROM THIS COLUMN. `frozen_totals.promotion` already records
-- which programme paid for the discount that was actually charged, so the order
-- carries the outcome and the column carries only the live basket's preference.
ALTER TABLE shop_carts
  ADD COLUMN IF NOT EXISTS promotion_choice text;
--> statement-breakpoint
ALTER TABLE shop_carts
  ADD CONSTRAINT shop_carts_promotion_choice_ck
    CHECK (
      promotion_choice IS NULL
      OR promotion_choice = 'none'
      OR (promotion_choice <> '' AND promotion_choice ~ '^prm_')
    );
