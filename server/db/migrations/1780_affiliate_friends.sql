ALTER TABLE marketing_affiliate_settings
  ADD COLUMN IF NOT EXISTS own_discount boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS earn_by text NOT NULL DEFAULT 'order'
    CONSTRAINT marketing_affiliate_settings_earn_ck CHECK (earn_by IN ('order', 'spend')),
  ADD COLUMN IF NOT EXISTS step_minor bigint NOT NULL DEFAULT 1000000
    CONSTRAINT marketing_affiliate_settings_step_ck CHECK (step_minor >= 100),
  ADD COLUMN IF NOT EXISTS points_per_step integer NOT NULL DEFAULT 10
    CONSTRAINT marketing_affiliate_settings_step_points_ck CHECK (points_per_step BETWEEN 1 AND 1000000),
  ADD COLUMN IF NOT EXISTS max_points integer
    CONSTRAINT marketing_affiliate_settings_max_ck CHECK (max_points BETWEEN 1 AND 1000000),
  ADD COLUMN IF NOT EXISTS friend_percent_bps integer NOT NULL DEFAULT 500
    CONSTRAINT marketing_affiliate_settings_friend_ck CHECK (friend_percent_bps BETWEEN 0 AND 9000),
  ADD COLUMN IF NOT EXISTS friend_min_order_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT marketing_affiliate_settings_friend_min_ck CHECK (friend_min_order_minor >= 0),
  ADD COLUMN IF NOT EXISTS friend_max_off_minor bigint
    CONSTRAINT marketing_affiliate_settings_friend_max_ck CHECK (friend_max_off_minor > 0);
--> statement-breakpoint
ALTER TABLE shop_carts ADD COLUMN IF NOT EXISTS referral_device jsonb;
--> statement-breakpoint
ALTER TABLE marketing_affiliate_entries
  ADD COLUMN IF NOT EXISTS review text
    CONSTRAINT marketing_affiliate_entries_review_ck CHECK (review IN ('waiting', 'counted', 'refused')),
  ADD COLUMN IF NOT EXISTS review_reason text,
  ADD COLUMN IF NOT EXISTS reviewed_at bigint,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_entries_review_idx
  ON marketing_affiliate_entries (created_at) WHERE review = 'waiting';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_affiliate_uses (
  order_id text PRIMARY KEY,
  affiliate_email text NOT NULL REFERENCES marketing_affiliates (email),
  buyer_keys text[] NOT NULL DEFAULT '{}',
  customer_id text,
  phone text,
  device_id text,
  browser text,
  network text,
  created_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_uses_buyer_idx ON marketing_affiliate_uses USING gin (buyer_keys);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_uses_device_idx ON marketing_affiliate_uses (device_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_uses_phone_idx ON marketing_affiliate_uses (phone);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_uses_network_idx ON marketing_affiliate_uses (network, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_affiliate_devices (
  email text NOT NULL REFERENCES marketing_affiliates (email),
  device_id text NOT NULL,
  browser text,
  network text,
  seen_at bigint NOT NULL,
  PRIMARY KEY (email, device_id)
);
--> statement-breakpoint
INSERT INTO marketing_affiliate_uses (order_id, affiliate_email, buyer_keys, customer_id, created_at)
SELECT e.order_id, e.email, ARRAY[lower(btrim(o.email))], o.customer_id, e.created_at
  FROM marketing_affiliate_entries e JOIN shop_orders o ON o.id = e.order_id
 WHERE e.kind = 'sale' AND o.email IS NOT NULL
ON CONFLICT (order_id) DO NOTHING;
