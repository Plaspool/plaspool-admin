-- Database backup/import control plane (range 1340-1359).
-- Operational state lives outside public and is excluded from application exports.

CREATE SCHEMA IF NOT EXISTS plaspool_control;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.backup_jobs (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('export', 'import')),
  status text NOT NULL CHECK (status IN (
    'awaiting_passphrase', 'queued', 'running', 'awaiting_upload', 'verifying',
    'verified', 'completed', 'failed', 'dead_letter', 'cancelled'
  )),
  requested_by uuid NOT NULL,
  requested_email text NOT NULL,
  include_secrets boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  attempts integer NOT NULL DEFAULT 0,
  lease_owner text,
  lease_expires_at bigint,
  fencing_token text,
  checkpoint jsonb,
  archive_id text,
  artifact_id text,
  staging_schema text,
  candidate_schema text,
  error_code text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (kind, requested_by, idempotency_key)
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS backup_jobs_status_idx
  ON plaspool_control.backup_jobs (status, updated_at);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS backup_jobs_requested_by_idx
  ON plaspool_control.backup_jobs (requested_by, created_at DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.artifacts (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES plaspool_control.backup_jobs(id) ON DELETE CASCADE,
  object_key text NOT NULL UNIQUE,
  content_type text NOT NULL,
  size_bytes bigint,
  checksum text,
  token_hash text,
  key_envelope jsonb,
  expires_at bigint NOT NULL,
  redeemed_at bigint,
  created_at bigint NOT NULL
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS artifacts_job_idx
  ON plaspool_control.artifacts (job_id, created_at DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.multipart_uploads (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES plaspool_control.backup_jobs(id) ON DELETE CASCADE,
  artifact_id uuid NOT NULL REFERENCES plaspool_control.artifacts(id) ON DELETE CASCADE,
  upload_id text NOT NULL UNIQUE,
  part_size bigint NOT NULL,
  total_parts integer NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'completed', 'aborted', 'lost')),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.multipart_parts (
  upload_id uuid NOT NULL REFERENCES plaspool_control.multipart_uploads(id) ON DELETE CASCADE,
  part_number integer NOT NULL,
  etag text NOT NULL,
  checksum text,
  size_bytes bigint NOT NULL,
  uploaded_at bigint NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.deliveries (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES plaspool_control.backup_jobs(id) ON DELETE CASCADE,
  artifact_id uuid NOT NULL REFERENCES plaspool_control.artifacts(id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_message_id text,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'delivered', 'bounced', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.audit (
  id bigserial PRIMARY KEY,
  action text NOT NULL,
  actor_user_id uuid,
  job_id uuid,
  artifact_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at bigint NOT NULL
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS audit_job_idx ON plaspool_control.audit (job_id, created_at);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS audit_actor_idx ON plaspool_control.audit (actor_user_id, created_at DESC);--> statement-breakpoint

CREATE OR REPLACE FUNCTION plaspool_control.prevent_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plaspool_control.audit is append-only';
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS audit_append_only ON plaspool_control.audit;--> statement-breakpoint

CREATE TRIGGER audit_append_only
  BEFORE UPDATE OR DELETE ON plaspool_control.audit
  FOR EACH ROW EXECUTE FUNCTION plaspool_control.prevent_audit_mutation();--> statement-breakpoint

DROP TRIGGER IF EXISTS audit_no_truncate ON plaspool_control.audit;--> statement-breakpoint

CREATE TRIGGER audit_no_truncate
  BEFORE TRUNCATE ON plaspool_control.audit
  FOR EACH STATEMENT EXECUTE FUNCTION plaspool_control.prevent_audit_mutation();--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.reauth_challenges (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  code_hash text NOT NULL,
  expires_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  consumed_at bigint,
  created_at bigint NOT NULL
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS reauth_challenges_user_idx
  ON plaspool_control.reauth_challenges (user_id, created_at DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.reauth_grants (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  challenge_id uuid NOT NULL REFERENCES plaspool_control.reauth_challenges(id) ON DELETE CASCADE,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS reauth_grants_user_idx
  ON plaspool_control.reauth_grants (user_id, expires_at DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.authority (
  id integer PRIMARY KEY CHECK (id = 1),
  generation text NOT NULL,
  live_schema text NOT NULL DEFAULT 'public',
  retired_schema text,
  archive_hash text,
  import_id uuid,
  version bigint NOT NULL DEFAULT 1,
  updated_at bigint NOT NULL
);--> statement-breakpoint

INSERT INTO plaspool_control.authority (id, generation, updated_at)
VALUES (1, 'genesis', 0)
ON CONFLICT (id) DO NOTHING;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.barrier (
  id integer PRIMARY KEY CHECK (id = 1),
  closed boolean NOT NULL DEFAULT false,
  generation text NOT NULL,
  updated_at bigint NOT NULL
);--> statement-breakpoint

INSERT INTO plaspool_control.barrier (id, generation, updated_at)
VALUES (1, 'genesis', 0)
ON CONFLICT (id) DO NOTHING;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.schema_migrations (
  schema_name text NOT NULL,
  tag text NOT NULL,
  hash text NOT NULL,
  applied_at bigint NOT NULL,
  PRIMARY KEY (schema_name, tag)
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.resend_webhook_events (
  id text PRIMARY KEY,
  received_at bigint NOT NULL
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS plaspool_control.external_operations (
  id uuid PRIMARY KEY,
  job_id uuid REFERENCES plaspool_control.backup_jobs(id) ON DELETE CASCADE,
  operation_key text NOT NULL UNIQUE,
  provider text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  reference text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);--> statement-breakpoint
