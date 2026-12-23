-- ONE SLUG NAMESPACE PER LAUNCH ERA (range 1340-1359).
--
-- Hand-written, like every commerce migration: drizzle-kit has never seen
-- shop_products (drizzle.config.ts points at server/db/schema.ts only). The
-- declaration lives in `server/shop/catalog/schema.ts` and
-- `server/shop/catalog/schema-parity.test.ts` reconciles the two against a
-- database built from this folder.
--
-- WHY THE WHOLE-TABLE UNIQUE HAS TO GO. `shared/commerce/era.ts` splits the shop
-- at LAUNCH_AT, so the catalogue that was assembled before launch can be copied
-- forward into launch-era drafts and re-priced without disturbing the store that
-- is still trading today. Those copies want the ORIGINAL handle. A product that
-- has lived at /pla-1kg since August must still be at /pla-1kg on the day
-- PUBLIC_ERA flips — otherwise the shop opens with every URL on the site changed
-- by a suffix that was minted to dodge a row the customer will never see again.
-- `shop_products_slug_unique` cannot say "unique among the products that are live
-- at the same time", so the namespace has to be partitioned exactly the way every
-- read in `server/shop/catalog` already is.
--
-- THE BOUNDARY IS A LITERAL, AND IT CANNOT BE ANYTHING ELSE. An index predicate
-- must be a compile-time expression over the row: it cannot read a setting, a
-- column, or `shared/commerce/era.ts`. So the number is duplicated, and
-- `server/shop/catalog/era.test.ts` asserts this file's literals against
-- LAUNCH_AT rather than trusting the two to agree. If the launch date ever moves,
-- this migration is wrong and that test says so — moving the boundary after rows
-- exist would need a new pair of indexes, not an edit to these.
--
-- created_at IS THE PARTITION KEY BECAUSE IT IS THE DEFINITION OF AN ERA. A row's
-- era is the instant it was written, which is the same fact the reads use. Had
-- this been a new `era` column, every writer in the repository — the CSV import,
-- the event consumer, a manual order, a script nobody has met yet — would have had
-- to remember to set it, and the ones that forgot would land in whichever era the
-- default named.
--
-- NULL SLUGS ARE UNAFFECTED, WHICH IS WORTH STATING BECAUSE DRAFTS DEPEND ON IT.
-- Postgres treats NULLs as distinct in a unique index, so the many untitled drafts
-- holding NULL keep coexisting, in both partial indexes, exactly as they did under
-- the constraint. That is the behaviour `products.test.ts` protects.
--
-- A PLAIN INDEX ON slug REPLACES THE ONE THIS CONSTRAINT WAS ALSO PROVIDING.
-- `shop_products_slug_unique` was the only index on the column, and reads that do
-- not confine themselves to one era — `csv.ts` resolving a handle, an admin search
-- — cannot be served by a partial index whose predicate they do not imply. Without
-- this line, those queries would silently fall back to a sequential scan over the
-- whole catalogue. The partial indexes below stay the integrity authority.
--
-- ATOMICITY: the migrator runs a file inside one transaction, so there is no
-- window between the drop and the creates in which two live products could share
-- a handle.
ALTER TABLE shop_products
  DROP CONSTRAINT "shop_products_slug_unique";--> statement-breakpoint

CREATE INDEX "shop_products_slug_idx" ON shop_products ("slug");--> statement-breakpoint

CREATE UNIQUE INDEX "shop_products_prelaunch_slug_uq" ON shop_products ("slug")
  WHERE "created_at" < 1797195600000;--> statement-breakpoint

CREATE UNIQUE INDEX "shop_products_launch_slug_uq" ON shop_products ("slug")
  WHERE "created_at" >= 1797195600000;
