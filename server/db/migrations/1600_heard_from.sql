-- The one-tap "Where did you hear about us?" asked after a payment, once per email.
CREATE TABLE IF NOT EXISTS shop_survey_settings (
  id text PRIMARY KEY CONSTRAINT shop_survey_settings_one_ck CHECK (id = 'main'),
  enabled boolean NOT NULL DEFAULT true,
  question text NOT NULL,
  options jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  updated_at bigint NOT NULL,
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO shop_survey_settings (id, question, options, updated_at) VALUES (
  'main',
  'Where did you hear about us?',
  '["Instagram","TikTok","WhatsApp","Facebook","X (Twitter)","YouTube","Google","A friend","School or event"]'::jsonb,
  0
) ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shop_survey_answers (
  email text PRIMARY KEY CONSTRAINT shop_survey_answers_email_ck CHECK (email = lower(email) AND email <> ''),
  answer text NOT NULL,
  detail text,
  answered_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shop_survey_answers_at_idx ON shop_survey_answers (answered_at DESC);
