-- A promotion owns the banners and blog posts linked to it: they show only while it is on.
ALTER TABLE marketing_banners
  ADD COLUMN promotion_id text REFERENCES marketing_promotions (id) ON DELETE SET NULL,
  ADD COLUMN popup jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
CREATE INDEX marketing_banners_promotion_idx
  ON marketing_banners (promotion_id) WHERE promotion_id IS NOT NULL;
--> statement-breakpoint
-- `ref` is a post's id, or its slug when the post ships inside the shop's own code.
CREATE TABLE marketing_promotion_posts (
  ref text PRIMARY KEY,
  promotion_id text NOT NULL REFERENCES marketing_promotions (id) ON DELETE CASCADE,
  ends_at bigint,
  created_at bigint NOT NULL,
  created_by uuid,
  CONSTRAINT marketing_promotion_posts_ref_ck CHECK (ref <> '')
);
--> statement-breakpoint
CREATE INDEX marketing_promotion_posts_promotion_idx
  ON marketing_promotion_posts (promotion_id);
--> statement-breakpoint
CREATE TABLE marketing_banner_views (
  banner_id text NOT NULL REFERENCES marketing_banners (id) ON DELETE CASCADE,
  customer_id text NOT NULL,
  shown integer NOT NULL DEFAULT 1,
  clicked boolean NOT NULL DEFAULT false,
  last_at bigint NOT NULL,
  PRIMARY KEY (banner_id, customer_id)
);
