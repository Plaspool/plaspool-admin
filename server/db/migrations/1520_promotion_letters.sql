-- Letters to the people a programme is aimed at, and the queue that carries them.
--
-- `notify_email` IS THE OPERATOR'S CHOICE, not a default: a programme that never
-- promised anybody a letter must not grow one because a column appeared. It defaults
-- to FALSE, and `notified_at` stays NULL until letters are actually queued, so the
-- pair doubles as the audit of when the campaign went out.
--
-- `letter_note` is the one free-text line the owner wants inside the letter - the
-- "bring your old spools in" sentence a template cannot carry. Shape-checked only;
-- the template renders it verbatim.
--
-- `marketing_email_intents.return_request_id` BECOMES NULLABLE AND GAINS A SIBLING.
-- A promotion letter is not about a return, and stuffing a promotion id into the
-- return column would make every return-only join downstream (`notify/mailer.ts`'s
-- projection, the return detail screen's intent list) a lie. The dedupe key carries
-- the identity instead: `promotion_letter:<promotion_id>:<email>`, unique through
-- the index that already exists on it, so replaying the queue is a no-op rather than
-- a second mail to the same address.
ALTER TABLE marketing_promotions
  ADD COLUMN IF NOT EXISTS notify_email boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE marketing_promotions
  ADD COLUMN IF NOT EXISTS letter_note text;
--> statement-breakpoint
ALTER TABLE marketing_promotions
  ADD COLUMN IF NOT EXISTS notified_at bigint;
--> statement-breakpoint
ALTER TABLE marketing_promotions
  ADD CONSTRAINT marketing_promotions_letter_note_ck
  CHECK (letter_note IS NULL OR (length(letter_note) <= 500 AND letter_note = btrim(letter_note)));
--> statement-breakpoint
ALTER TABLE marketing_promotions
  ADD CONSTRAINT marketing_promotions_notified_at_ck
  CHECK (notified_at IS NULL OR notified_at >= 0);
--> statement-breakpoint
ALTER TABLE marketing_email_intents
  ALTER COLUMN return_request_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE marketing_email_intents
  ADD COLUMN IF NOT EXISTS promotion_id text;
--> statement-breakpoint
-- A letter is either about a return or about a programme; never both, never neither.
ALTER TABLE marketing_email_intents
  ADD CONSTRAINT marketing_email_intents_subject_ck
  CHECK (
    (kind IN ('return_awarded','return_rejected') AND return_request_id IS NOT NULL AND promotion_id IS NULL)
    OR (kind = 'promotion_letter' AND promotion_id IS NOT NULL AND return_request_id IS NULL)
  );
--> statement-breakpoint
ALTER TABLE marketing_email_intents
  DROP CONSTRAINT marketing_email_intents_kind_ck;
--> statement-breakpoint
ALTER TABLE marketing_email_intents
  ADD CONSTRAINT marketing_email_intents_kind_ck
  CHECK (kind IN ('return_awarded','return_rejected','promotion_letter'));
--> statement-breakpoint
-- The queue drains per promotion; an address list scanned per letter is the read
-- this index exists to avoid.
CREATE INDEX IF NOT EXISTS marketing_email_intents_promotion_idx
  ON marketing_email_intents (promotion_id) WHERE promotion_id IS NOT NULL;
