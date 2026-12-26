-- OAuth for the two MCP servers, stored admin guides, and customer 3D print requests.
CREATE TABLE IF NOT EXISTS mcp_clients (
  id text PRIMARY KEY,
  audience text NOT NULL CONSTRAINT mcp_clients_audience_ck CHECK (audience IN ('admin','shop')),
  name text NOT NULL,
  redirect_uris jsonb NOT NULL,
  created_at bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_codes (
  code_hash text PRIMARY KEY,
  client_id text NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  subject_id text NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  expires_at bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id text PRIMARY KEY,
  client_id text NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  audience text NOT NULL CONSTRAINT mcp_tokens_audience_ck CHECK (audience IN ('admin','shop')),
  subject_id text NOT NULL,
  access_hash text NOT NULL CONSTRAINT mcp_tokens_access_uq UNIQUE,
  access_expires_at bigint NOT NULL,
  refresh_hash text NOT NULL CONSTRAINT mcp_tokens_refresh_uq UNIQUE,
  refresh_expires_at bigint NOT NULL,
  previous_refresh_hash text,
  rotated_at bigint NOT NULL,
  created_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mcp_tokens_previous_idx ON mcp_tokens (previous_refresh_hash);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS mcp_guides (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guide jsonb NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shop_print_requests (
  id text PRIMARY KEY,
  reference text NOT NULL CONSTRAINT shop_print_requests_reference_uq UNIQUE,
  customer_id text NOT NULL REFERENCES shop_customers(id),
  status text NOT NULL CONSTRAINT shop_print_requests_status_ck
    CHECK (status IN ('awaiting_file','submitted','quoted','printing','done','declined','cancelled')),
  spec jsonb NOT NULL,
  address jsonb NOT NULL,
  link_hash text NOT NULL CONSTRAINT shop_print_requests_link_uq UNIQUE,
  file_key text,
  file_name text,
  file_size integer,
  quote_amount integer CONSTRAINT shop_print_requests_quote_ck CHECK (quote_amount IS NULL OR quote_amount > 0),
  quote_note text,
  variant_id text REFERENCES shop_variants(id) ON DELETE SET NULL,
  cart_id text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shop_print_requests_customer_idx ON shop_print_requests (customer_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shop_print_requests_status_idx ON shop_print_requests (status, created_at DESC);
