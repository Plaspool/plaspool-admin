-- CAP THE STORE-WIDE BULK LADDER AT 10% (range 1360-1379). DATA ONLY.
--
-- 0600 seeded five percent at three, ten at five, fifteen at ten. The owner has
-- since written per-product overrides through the admin UI, and every one of them
-- tops out at ten — so the store-wide default was the last place still quoting
-- fifteen. This brings the inherited ladder down to the same ceiling.
--
-- WHY A MIGRATION AND NOT AN ADMIN EDIT: `PUT /shop/admin/bulk-tiers` can write
-- this scope, but no screen calls it — `defaultBulkTiers`/`saveDefaultBulkTiers`
-- in `src/data/api-shop.ts` are unreached by any route, so the only editor on
-- screen is the per-product override. A migration is also the only thing that
-- carries the change to EVERY database, including the PGlite the suite rebuilds
-- from this folder, which is what keeps a test database and a production one
-- quoting the same price.
--
-- 0600 ITSELF IS IMMUTABLE — the ledger hashes its bytes — so the cap is this file
-- rather than an edit to the seed. Same shape as 0540 fixing 0520.
--
-- THE PREDICATE IS SELF-IDENTIFYING: each rung moves only while it still holds the
-- value 0600 gave it, so a ladder an owner has since edited by hand can never be
-- clobbered, and re-running the file is a no-op. `product_id IS NULL` is the
-- store-wide scope, and the ids below are what `replaceTiers` regenerates for it
-- (`blk_default_0005`, `blk_default_0010`), so the two spellings agree.
--
-- THE RESULT STAYS LEGAL AND STAYS ASCENDING: 500 < 800 < 1000 inside the
-- `percent_bps > 0 AND <= 5000` check. Ascending matters. `pickTier`
-- (`shared/commerce/catalog-port.ts`) returns the highest `minQty` that qualifies
-- rather than the highest percentage, and the storefront's `bulkAffordance` breaks
-- a percentage tie toward the SMALLEST quantity — so a flat 10% at five and ten
-- would advertise "Save up to 10% on 5+" and leave the top rung unreachable.
--
-- `updated_at` is a literal, as in 0600: these rows must be byte-identical
-- wherever this file is applied, and every timestamp here is epoch-ms, never
-- `now()`. 1797292800000 is 2026-12-15T00:00:00Z.
UPDATE shop_bulk_tiers
   SET percent_bps = 800,
       updated_at = 1797292800000
 WHERE product_id IS NULL
   AND min_qty = 5
   AND percent_bps = 1000;--> statement-breakpoint
UPDATE shop_bulk_tiers
   SET percent_bps = 1000,
       updated_at = 1797292800000
 WHERE product_id IS NULL
   AND min_qty = 10
   AND percent_bps = 1500;
