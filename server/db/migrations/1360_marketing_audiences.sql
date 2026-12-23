ALTER TABLE marketing_banners ADD COLUMN IF NOT EXISTS audience_id text;--> statement-breakpoint
ALTER TABLE marketing_banners ADD COLUMN IF NOT EXISTS image_id text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_audiences (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  created_by uuid,
  CONSTRAINT marketing_audiences_name_ck CHECK (name <> '' AND name = btrim(name)),
  CONSTRAINT marketing_audiences_kind_ck CHECK (kind IN ('everyone','signed_in','signed_in_not_educator','subscribed','not_subscribed','has_basket','has_ordered')),
  CONSTRAINT marketing_audiences_revision_ck CHECK (revision > 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS marketing_audiences_name_uq ON marketing_audiences (lower(name));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS marketing_audience_members (
  audience_id text NOT NULL,
  email text NOT NULL,
  created_at bigint NOT NULL,
  created_by uuid,
  CONSTRAINT marketing_audience_members_pkey PRIMARY KEY (audience_id, email),
  CONSTRAINT marketing_audience_members_email_ck CHECK (email <> '' AND email = lower(email))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS marketing_audience_members_email_idx ON marketing_audience_members (email);--> statement-breakpoint
ALTER TABLE shop_customers ADD COLUMN IF NOT EXISTS is_educator boolean NOT NULL DEFAULT false;--> statement-breakpoint
INSERT INTO marketing_audiences (id, name, kind, revision, created_at, updated_at)
VALUES ('aud_educators_unverified', 'Educators — not yet verified', 'signed_in_not_educator', 1, 1786600005900, 1786600005900)
ON CONFLICT DO NOTHING;
