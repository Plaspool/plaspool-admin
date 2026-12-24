-- Promotions: one campaign model that carries an offer, who may hold it, who gets
-- credit for a sale, and what that credit is worth. Educator and affiliate arrive as
-- seeded templates; the discount arithmetic stays on marketing_discount_codes so an
-- automatic promotion is priced by the engine that already prices typed codes.
-- Spec: docs/superpowers/specs/2026-12-24-promotions-affiliate-educator-design.md

CREATE TABLE IF NOT EXISTS marketing_promotions (
  id text PRIMARY KEY,
  key text NOT NULL,
  name text NOT NULL,
  description text,
  purpose text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  starts_at bigint,
  ends_at bigint,
  join_mode text NOT NULL DEFAULT 'apply',
  reapply_policy text NOT NULL DEFAULT 'cooldown_days',
  reapply_cooldown_days integer,
  attribution_mode text NOT NULL DEFAULT 'code',
  reward_type text NOT NULL DEFAULT 'none',
  reward_mode text,
  reward_bps integer,
  reward_points integer,
  reward_minor integer,
  reward_currency text,
  reward_trigger text NOT NULL DEFAULT 'at_fulfillment',
  reward_delay_days integer,
  discount_code_id text,
  member_code_template_id text,
  evidence_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  seeded boolean NOT NULL DEFAULT false,
  conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  note text,
  revision integer NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  created_by uuid,
  CONSTRAINT marketing_promotions_key_uq UNIQUE (key),
  CONSTRAINT marketing_promotions_key_ck CHECK (key ~ '^[a-z0-9][a-z0-9_-]{2,31}$'),
  CONSTRAINT marketing_promotions_name_ck CHECK (name <> '' AND name = btrim(name)),
  CONSTRAINT marketing_promotions_purpose_ck CHECK (purpose IN ('campaign','educator','affiliate')),
  CONSTRAINT marketing_promotions_status_ck CHECK (status IN ('draft','active','paused','archived')),
  CONSTRAINT marketing_promotions_join_mode_ck CHECK (join_mode IN ('auto','apply','staff')),
  CONSTRAINT marketing_promotions_reapply_policy_ck CHECK (reapply_policy IN ('free','cooldown_days','final_until_reopened')),
  CONSTRAINT marketing_promotions_attribution_mode_ck CHECK (attribution_mode IN ('code','binding','both')),
  CONSTRAINT marketing_promotions_reward_type_ck CHECK (reward_type IN ('none','points','cash')),
  CONSTRAINT marketing_promotions_reward_mode_ck CHECK (reward_mode IS NULL OR reward_mode IN ('percent_of_base','fixed_per_order')),
  CONSTRAINT marketing_promotions_reward_trigger_ck CHECK (reward_trigger IN ('at_capture','at_fulfillment','at_fulfillment_plus_days')),
  CONSTRAINT marketing_promotions_reward_none_ck CHECK (reward_type <> 'none' OR (
      reward_mode IS NULL AND reward_bps IS NULL AND reward_points IS NULL
      AND reward_minor IS NULL AND reward_currency IS NULL
      AND reward_trigger = 'at_fulfillment' AND reward_delay_days IS NULL)),
  CONSTRAINT marketing_promotions_reward_mode_ck2 CHECK (reward_type = 'none' OR reward_mode IS NOT NULL),
  CONSTRAINT marketing_promotions_percent_fields_ck CHECK (reward_mode <> 'percent_of_base' OR (
      reward_bps IS NOT NULL AND reward_points IS NULL AND reward_minor IS NULL)),
  CONSTRAINT marketing_promotions_fixed_fields_ck CHECK (reward_mode <> 'fixed_per_order' OR (
      reward_bps IS NULL
      AND ((reward_type = 'points' AND reward_points IS NOT NULL AND reward_minor IS NULL)
        OR (reward_type = 'cash'    AND reward_minor IS NOT NULL AND reward_currency IS NOT NULL)))),
  CONSTRAINT marketing_promotions_reward_bps_ck CHECK (reward_bps IS NULL OR reward_bps BETWEEN 1 AND 10000),
  CONSTRAINT marketing_promotions_reward_points_ck CHECK (reward_points IS NULL OR reward_points > 0),
  CONSTRAINT marketing_promotions_reward_minor_ck CHECK (reward_minor IS NULL OR reward_minor > 0),
  CONSTRAINT marketing_promotions_reward_currency_ck CHECK (reward_currency IS NULL OR reward_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT marketing_promotions_reward_delay_ck CHECK (
      (reward_trigger = 'at_fulfillment_plus_days') = (reward_delay_days IS NOT NULL)),
  CONSTRAINT marketing_promotions_reward_delay_range_ck CHECK (reward_delay_days IS NULL OR reward_delay_days BETWEEN 1 AND 365),
  CONSTRAINT marketing_promotions_reapply_cooldown_ck CHECK (
      (reapply_policy = 'cooldown_days') = (reapply_cooldown_days IS NOT NULL)),
  CONSTRAINT marketing_promotions_reapply_cooldown_range_ck CHECK (reapply_cooldown_days IS NULL OR reapply_cooldown_days BETWEEN 1 AND 365),
  CONSTRAINT marketing_promotions_evidence_join_ck CHECK (
      join_mode = 'apply' OR jsonb_array_length(evidence_fields) = 0),
  CONSTRAINT marketing_promotions_evidence_shape_ck CHECK (
      jsonb_typeof(evidence_fields) = 'array' AND jsonb_typeof(conditions) = 'object'),
  CONSTRAINT marketing_promotions_window_ck CHECK (
      starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT marketing_promotions_revision_ck CHECK (revision > 0)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS marketing_promotion_grants (
  promotion_id text NOT NULL,
  customer_email text NOT NULL,
  status text NOT NULL,
  source text NOT NULL DEFAULT 'customer',
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  decision_note text,
  decided_at bigint,
  decided_by text,
  bound_by_email text,
  bound_at bigint,
  revision integer NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  CONSTRAINT marketing_promotion_grants_pkey PRIMARY KEY (promotion_id, customer_email),
  CONSTRAINT marketing_promotion_grants_email_ck CHECK (
      customer_email <> '' AND customer_email = lower(customer_email)),
  CONSTRAINT marketing_promotion_grants_bound_email_ck CHECK (
      bound_by_email IS NULL OR (bound_by_email <> '' AND bound_by_email = lower(bound_by_email))),
  CONSTRAINT marketing_promotion_grants_bound_pair_ck CHECK (
      (bound_by_email IS NOT NULL) = (bound_at IS NOT NULL)),
  CONSTRAINT marketing_promotion_grants_self_bind_ck CHECK (
      bound_by_email IS NULL OR bound_by_email <> customer_email),
  CONSTRAINT marketing_promotion_grants_status_ck CHECK (
      status IN ('pending','approved','rejected','suspended')),
  CONSTRAINT marketing_promotion_grants_source_ck CHECK (source IN ('customer','admin')),
  CONSTRAINT marketing_promotion_grants_decision_ck CHECK (
      (status IN ('approved','rejected')) = (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CONSTRAINT marketing_promotion_grants_evidence_shape_ck CHECK (jsonb_typeof(evidence) = 'object'),
  CONSTRAINT marketing_promotion_grants_revision_ck CHECK (revision > 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_grants_email_idx
  ON marketing_promotion_grants (customer_email);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_grants_status_idx
  ON marketing_promotion_grants (promotion_id, status);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS marketing_promotion_events (
  id text PRIMARY KEY,
  promotion_id text NOT NULL,
  customer_email text,
  type text NOT NULL,
  actor_type text NOT NULL,
  actor_id text,
  note text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at bigint NOT NULL,
  CONSTRAINT marketing_promotion_events_type_ck CHECK (
      type IN ('applied','approved','rejected','revoked','note','reward_paid')),
  CONSTRAINT marketing_promotion_events_actor_ck CHECK (actor_type IN ('admin','customer','system')),
  CONSTRAINT marketing_promotion_events_email_ck CHECK (
      customer_email IS NULL OR (customer_email <> '' AND customer_email = lower(customer_email)))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_events_subject_idx
  ON marketing_promotion_events (promotion_id, customer_email, occurred_at DESC, id DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS marketing_promotion_attributions (
  order_id text PRIMARY KEY,
  promotion_id text NOT NULL,
  affiliate_email text NOT NULL,
  buyer_email text NOT NULL,
  basis text NOT NULL,
  code text NOT NULL,
  order_number text NOT NULL,
  net_goods_minor integer NOT NULL,
  currency text NOT NULL,
  placed_at bigint NOT NULL,
  CONSTRAINT marketing_promotion_attributions_email_ck CHECK (
      affiliate_email = lower(affiliate_email) AND buyer_email = lower(buyer_email)
      AND affiliate_email <> ''),
  CONSTRAINT marketing_promotion_attributions_self_ck CHECK (affiliate_email <> buyer_email),
  CONSTRAINT marketing_promotion_attributions_basis_ck CHECK (basis IN ('code','binding')),
  CONSTRAINT marketing_promotion_attributions_net_ck CHECK (net_goods_minor >= 0),
  CONSTRAINT marketing_promotion_attributions_currency_ck CHECK (currency ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_attributions_affiliate_idx
  ON marketing_promotion_attributions (affiliate_email, placed_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_attributions_promotion_idx
  ON marketing_promotion_attributions (promotion_id);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS marketing_promotion_rewards (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  promotion_id text NOT NULL,
  affiliate_email text NOT NULL,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  base_minor integer NOT NULL,
  rate_bps integer,
  amount_points integer,
  amount_minor integer,
  currency text,
  valuation jsonb NOT NULL DEFAULT '{}'::jsonb,
  accrued_at bigint NOT NULL,
  available_at bigint,
  settled_at bigint,
  settle_note text,
  ledger_entry_id text,
  CONSTRAINT marketing_promotion_rewards_order_uq UNIQUE (order_id),
  CONSTRAINT marketing_promotion_rewards_email_ck CHECK (
      affiliate_email <> '' AND affiliate_email = lower(affiliate_email)),
  CONSTRAINT marketing_promotion_rewards_kind_ck CHECK (kind IN ('points','cash')),
  CONSTRAINT marketing_promotion_rewards_status_ck CHECK (
      status IN ('pending','available','reversed','paid')),
  CONSTRAINT marketing_promotion_rewards_base_ck CHECK (base_minor >= 0),
  CONSTRAINT marketing_promotion_rewards_rate_ck CHECK (rate_bps IS NULL OR rate_bps BETWEEN 1 AND 10000),
  CONSTRAINT marketing_promotion_rewards_amount_ck CHECK (
      ((kind = 'points') = (amount_points IS NOT NULL AND amount_minor IS NULL AND currency IS NULL))
      AND ((kind = 'cash') = (amount_minor IS NOT NULL AND currency IS NOT NULL AND amount_points IS NULL))),
  CONSTRAINT marketing_promotion_rewards_amount_sign_ck CHECK (amount_points IS NULL OR amount_points >= 0),
  CONSTRAINT marketing_promotion_rewards_minor_sign_ck CHECK (amount_minor IS NULL OR amount_minor >= 0),
  CONSTRAINT marketing_promotion_rewards_currency_ck CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  CONSTRAINT marketing_promotion_rewards_paid_kind_ck CHECK (status <> 'paid' OR kind = 'cash'),
  CONSTRAINT marketing_promotion_rewards_available_ck CHECK (status <> 'available' OR available_at IS NOT NULL),
  CONSTRAINT marketing_promotion_rewards_settled_ck CHECK (status <> 'paid' OR settled_at IS NOT NULL),
  CONSTRAINT marketing_promotion_rewards_ledger_ck CHECK (
      kind = 'cash' OR ledger_entry_id IS NULL OR available_at IS NOT NULL),
  CONSTRAINT marketing_promotion_rewards_valuation_ck CHECK (jsonb_typeof(valuation) = 'object')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_rewards_affiliate_idx
  ON marketing_promotion_rewards (affiliate_email, status);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_promotion_rewards_promotion_idx
  ON marketing_promotion_rewards (promotion_id, status);
--> statement-breakpoint

ALTER TABLE marketing_discount_codes
  ADD COLUMN IF NOT EXISTS promotion_id text,
  ADD COLUMN IF NOT EXISTS apply_mode text NOT NULL DEFAULT 'code';
--> statement-breakpoint
ALTER TABLE marketing_discount_codes
  ADD CONSTRAINT marketing_discount_codes_apply_mode_ck CHECK (apply_mode IN ('code','auto')),
  ADD CONSTRAINT marketing_discount_codes_auto_link_ck CHECK (apply_mode = 'code' OR promotion_id IS NOT NULL);
--> statement-breakpoint

ALTER TABLE marketing_ledger
  ADD COLUMN IF NOT EXISTS promotion_id text;
--> statement-breakpoint
ALTER TABLE marketing_ledger
  DROP CONSTRAINT marketing_ledger_kind_ck,
  ADD CONSTRAINT marketing_ledger_kind_ck
    CHECK (kind IN ('return_award','manual','redemption','redemption_release','promotion_reward','promotion_reversal')),
  ADD CONSTRAINT marketing_ledger_promotion_link_ck CHECK (
      kind NOT IN ('promotion_reward','promotion_reversal')
      OR (promotion_id IS NOT NULL AND order_id IS NOT NULL)),
  ADD CONSTRAINT marketing_ledger_promotion_sign_ck CHECK (kind <> 'promotion_reward' OR delta > 0),
  ADD CONSTRAINT marketing_ledger_reversal_sign_ck CHECK (kind <> 'promotion_reversal' OR delta < 0),
  ADD CONSTRAINT marketing_ledger_promotion_program_ck CHECK (
      kind NOT IN ('promotion_reward','promotion_reversal') OR program_id IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS marketing_ledger_reward_uq
  ON marketing_ledger (order_id) WHERE kind = 'promotion_reward';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS marketing_ledger_reversal_uq
  ON marketing_ledger (order_id) WHERE kind = 'promotion_reversal';
--> statement-breakpoint

INSERT INTO marketing_promotions
  (id, key, name, description, purpose, status, join_mode, reapply_policy,
   reapply_cooldown_days, attribution_mode, reward_type, reward_mode, reward_bps,
   reward_trigger, discount_code_id, member_code_template_id, evidence_fields, seeded, note,
   revision, created_at, updated_at)
VALUES
  ('prm_educator', 'educator', 'Educator discount',
   '15% off every order for someone who teaches. A goodwill programme: no commission, no expiry.',
   'educator', 'active', 'apply', 'cooldown_days', 30, 'code', 'none', NULL, NULL,
   'at_fulfillment', 'dsc_educator_auto', NULL,
   '[{"key":"school","label":"School, club or class name","kind":"text","required":true},
     {"key":"detail_url","label":"A page, post or video about your classes","kind":"link","required":false}]'::jsonb,
   true, 'Seeded by migration 1420. Renameable; the key and the purpose are not.', 1,
   1786600006010, 1786600006010),
  ('prm_affiliate', 'affiliate', 'Affiliate programme',
   'Join instantly, share your code. Shoppers who buy with it take 5% off and you earn 10% of the goods total in SpoolPoints.',
   'affiliate', 'active', 'auto', 'free', NULL, 'code', 'points', 'percent_of_base', 1000,
   'at_fulfillment', NULL, 'dsc_affiliate_template', '[]'::jsonb,
   true, 'Seeded by migration 1420. Each member''s code is minted at join against this promotion.', 1,
   1786600006010, 1786600006010)
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint

INSERT INTO marketing_discount_codes
  (id, code, kind, percent_bps, status, ends_at, max_redemptions, promotion_id,
   apply_mode, note, revision, created_at, updated_at)
VALUES
  ('dsc_educator_auto', 'EDUCATOR-15', 'percent', 1500, 'active', NULL, NULL,
   'prm_educator', 'auto',
   'Prices the seeded educator promotion. Never typable: apply_mode auto means the server resolves it from a grant.',
   1, 1786600006010, 1786600006010),
  /* The affiliate programme's rate lives here too rather than in a column on the
   * promotion, because the discount table is what already knows how to price a
   * percentage. This row is a COPY SOURCE for members' personal codes: it is
   * `auto`, so no shopper can type it and no grant resolves it at checkout. */
  ('dsc_affiliate_template', 'AFFILIATE-5', 'percent', 500, 'active', NULL, NULL,
   'prm_affiliate', 'auto',
   'Template only. Minted member codes copy kind and percent from this row; it is never applied.',
   1, 1786600006010, 1786600006010)
ON CONFLICT (id) DO NOTHING;
