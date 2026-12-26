-- Loopy, the analytics assistant: private chats, and how much of the daily AI allowance is used.
CREATE TABLE shop_assistant_chats (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX shop_assistant_chats_user_idx ON shop_assistant_chats (user_id, updated_at DESC);
--> statement-breakpoint
CREATE TABLE shop_assistant_messages (
  id text PRIMARY KEY,
  chat_id text NOT NULL REFERENCES shop_assistant_chats (id) ON DELETE CASCADE,
  role text NOT NULL CONSTRAINT shop_assistant_messages_role_ck CHECK (role IN ('user', 'assistant')),
  body text NOT NULL,
  quote text,
  blocks jsonb NOT NULL DEFAULT '[]'::jsonb,
  checked boolean NOT NULL DEFAULT true,
  rating text CONSTRAINT shop_assistant_messages_rating_ck CHECK (rating IN ('up', 'down')),
  created_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX shop_assistant_messages_chat_idx ON shop_assistant_messages (chat_id, created_at);
--> statement-breakpoint
CREATE TABLE shop_assistant_usage (
  day text NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  neurons numeric NOT NULL DEFAULT 0,
  questions integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
