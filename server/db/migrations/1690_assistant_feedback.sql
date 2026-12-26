-- What people said about Loopy's answers, kept after the chat is deleted so later answers can learn from it.
CREATE TABLE shop_assistant_feedback (
  message_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  rating text NOT NULL CONSTRAINT shop_assistant_feedback_rating_ck CHECK (rating IN ('up', 'down')),
  reason text,
  question text NOT NULL,
  answer text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX shop_assistant_feedback_recent_idx ON shop_assistant_feedback (updated_at DESC);
--> statement-breakpoint
-- Ratings given before this existed, with the question that came just before each answer.
INSERT INTO shop_assistant_feedback (message_id, user_id, rating, question, answer, created_at, updated_at)
SELECT m.id, c.user_id, m.rating,
       COALESCE((SELECT q.body FROM shop_assistant_messages q
                  WHERE q.chat_id = m.chat_id AND q.role = 'user' AND q.created_at <= m.created_at
                  ORDER BY q.created_at DESC LIMIT 1), ''),
       m.body, m.created_at, m.created_at
  FROM shop_assistant_messages m JOIN shop_assistant_chats c ON c.id = m.chat_id
 WHERE m.rating IS NOT NULL;
--> statement-breakpoint
-- True when the AI service itself refused for the day, so the meter reads full even if our own count did not reach it.
ALTER TABLE shop_assistant_usage ADD COLUMN refused boolean NOT NULL DEFAULT false;
