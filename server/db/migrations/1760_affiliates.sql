CREATE TABLE IF NOT EXISTS marketing_affiliate_settings (
  id text PRIMARY KEY CONSTRAINT marketing_affiliate_settings_one_ck CHECK (id = 'main'),
  points_per_order integer NOT NULL DEFAULT 50 CONSTRAINT marketing_affiliate_settings_points_ck CHECK (points_per_order BETWEEN 0 AND 1000000),
  point_value_minor integer NOT NULL DEFAULT 4000 CONSTRAINT marketing_affiliate_settings_value_ck CHECK (point_value_minor BETWEEN 1 AND 10000000),
  min_order_minor integer NOT NULL DEFAULT 2000000 CONSTRAINT marketing_affiliate_settings_order_ck CHECK (min_order_minor >= 0),
  min_payout_points integer NOT NULL DEFAULT 250 CONSTRAINT marketing_affiliate_settings_payout_ck CHECK (min_payout_points >= 1),
  min_items integer NOT NULL DEFAULT 2 CONSTRAINT marketing_affiliate_settings_items_ck CHECK (min_items BETWEEN 1 AND 1000),
  tiers jsonb NOT NULL DEFAULT '[{"fromMinor":0,"percentBps":500},{"fromMinor":30000000,"percentBps":1000}]'::jsonb
    CONSTRAINT marketing_affiliate_settings_tiers_ck CHECK (jsonb_typeof(tiers) = 'array'),
  on_bulk boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  updated_at bigint NOT NULL
);
--> statement-breakpoint
INSERT INTO marketing_affiliate_settings (id, updated_at) VALUES ('main', 0) ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_affiliates (
  email text PRIMARY KEY CONSTRAINT marketing_affiliates_email_ck CHECK (email <> '' AND email = lower(email)),
  code text NOT NULL CONSTRAINT marketing_affiliates_code_uq UNIQUE
    CONSTRAINT marketing_affiliates_code_ck CHECK (code ~ '^[A-Z0-9]{3,20}$'),
  name text,
  revision integer NOT NULL DEFAULT 1,
  created_at bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_affiliate_payouts (
  id text PRIMARY KEY,
  email text NOT NULL REFERENCES marketing_affiliates (email),
  points integer NOT NULL CONSTRAINT marketing_affiliate_payouts_points_ck CHECK (points > 0),
  amount_minor bigint NOT NULL CONSTRAINT marketing_affiliate_payouts_amount_ck CHECK (amount_minor > 0),
  bank_name text NOT NULL,
  account_number text NOT NULL,
  account_name text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CONSTRAINT marketing_affiliate_payouts_status_ck
    CHECK (status IN ('requested', 'paid', 'declined')),
  note text,
  created_at bigint NOT NULL,
  decided_at bigint,
  decided_by uuid
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS marketing_affiliate_payouts_open_uq
  ON marketing_affiliate_payouts (email) WHERE status = 'requested';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_affiliate_entries (
  id text PRIMARY KEY,
  email text NOT NULL REFERENCES marketing_affiliates (email),
  kind text NOT NULL CONSTRAINT marketing_affiliate_entries_kind_ck
    CHECK (kind IN ('sale', 'voucher', 'payout', 'payout_return', 'manual')),
  points integer NOT NULL CONSTRAINT marketing_affiliate_entries_points_ck CHECK (points <> 0),
  order_id text CONSTRAINT marketing_affiliate_entries_order_uq UNIQUE,
  discount_id text,
  payout_id text,
  note text,
  created_at bigint NOT NULL,
  CONSTRAINT marketing_affiliate_entries_sale_ck CHECK ((kind = 'sale') = (order_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_affiliate_entries_email_idx
  ON marketing_affiliate_entries (email, created_at DESC);
--> statement-breakpoint
ALTER TABLE shop_carts ADD COLUMN IF NOT EXISTS referral_code text;
--> statement-breakpoint
UPDATE marketing_promotions
   SET description = 'Money off your own orders, and points when people buy through your link.',
       join_mode = 'apply', reward_type = 'none', reward_mode = NULL, reward_bps = NULL,
       reward_points = NULL, reward_minor = NULL, reward_currency = NULL,
       reward_trigger = 'at_fulfillment', reward_delay_days = NULL,
       evidence_fields = '[{"key":"channel","label":"Your page, channel or website","kind":"link","required":true},
         {"key":"audience","label":"Who follows you, and what do you share?","kind":"text","required":false}]'::jsonb,
       revision = revision + 1
 WHERE id = 'prm_affiliate';
--> statement-breakpoint
UPDATE marketing_discount_codes
   SET code = 'AFFILIATE-TIERS', note = 'Counts the discount affiliates get on their own orders. The amounts are on the Affiliates page.',
       revision = revision + 1
 WHERE id = 'dsc_affiliate_template';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_settings (
  id text PRIMARY KEY CONSTRAINT mcp_settings_one_ck CHECK (id = 'main'),
  full_write boolean NOT NULL DEFAULT false,
  updated_at bigint NOT NULL,
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO mcp_settings (id, updated_at) VALUES ('main', 0) ON CONFLICT (id) DO NOTHING;
