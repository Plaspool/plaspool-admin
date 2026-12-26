-- Settings for custom 3D prints, and what the queue needs to know about each job.
CREATE TABLE IF NOT EXISTS shop_print_settings (
  id text PRIMARY KEY CONSTRAINT shop_print_settings_one_ck CHECK (id = 'main'),
  enabled boolean NOT NULL DEFAULT true,
  max_file_mb integer NOT NULL DEFAULT 95 CONSTRAINT shop_print_settings_mb_ck CHECK (max_file_mb BETWEEN 1 AND 95),
  materials jsonb NOT NULL DEFAULT '["PLA","PETG","ABS","ASA","TPU"]'::jsonb,
  turnaround text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1,
  updated_at bigint NOT NULL,
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO shop_print_settings (id, updated_at) VALUES ('main', 0) ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
ALTER TABLE shop_print_requests
  ADD COLUMN IF NOT EXISTS quote_weight integer,
  ADD COLUMN IF NOT EXISTS lead_days integer,
  ADD COLUMN IF NOT EXISTS staff_note text NOT NULL DEFAULT '';
