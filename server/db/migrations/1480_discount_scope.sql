-- Discount scope: which basket lines a code is allowed to reduce.
--
-- Two name lists rather than a third kind or a nullable flag. An EMPTY array is
-- "unrestricted", which is exactly what every code written before this migration
-- meant, so no backfill runs, no existing row changes meaning, and the arithmetic
-- for a code that names nothing is the arithmetic that already ships.
--
-- THE SCOPE IS NOT MONEY and deliberately gets no money column of its own. What a
-- code took off each line is already recorded as `codeDiscount` on every frozen
-- totals line, and `discountTotal` is the sum of those parts — so the ledger
-- already shows WHICH lines benefited without a new column, and the redemption
-- consumer keeps writing the same figure it always wrote. The rule itself is
-- snapshotted inside `frozen_totals.discount`, so a receipt can name the promise
-- ("15% off Filament") as it stood at the freeze even after the code is edited.
--
-- Free text is matched, not ids: `shop_products.category` is a denormalised
-- `text` and `tags` a `text[]`, and migration 0200's managed category table is a
-- URL registry, not where a product's category lives. Comparisons fold case, the
-- rule `0010_catalogue_case_fold.sql` establishes for this vocabulary.
ALTER TABLE marketing_discount_codes
  ADD COLUMN IF NOT EXISTS scope_categories text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS scope_tags text[] NOT NULL DEFAULT '{}'::text[];
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  ADD CONSTRAINT marketing_discount_codes_scope_categories_ck
    CHECK (
      cardinality(scope_categories) <= 20
      AND NOT (scope_categories && ARRAY['']::text[])
      AND array_position(scope_categories, NULL) IS NULL
    ),
  ADD CONSTRAINT marketing_discount_codes_scope_tags_ck
    CHECK (
      cardinality(scope_tags) <= 20
      AND NOT (scope_tags && ARRAY['']::text[])
      AND array_position(scope_tags, NULL) IS NULL
    );
--> statement-breakpoint
-- `free_shipping` reduces the delivery charge and reads no basket line, so a
-- scope on it is a promise nothing can honour. Refusing the pair here is the only
-- place it can be refused mechanically: the code is create-only, so a row that
-- exists is a row that was never edited into the combination.
ALTER TABLE marketing_discount_codes
  ADD CONSTRAINT marketing_discount_codes_scope_kind_ck
    CHECK (
      kind <> 'free_shipping'
      OR (scope_categories = '{}'::text[] AND scope_tags = '{}'::text[])
    );
