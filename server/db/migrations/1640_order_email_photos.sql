-- Photos staff attach to an order email. An emailed photo has to stay public
-- and must never be collected as an orphan, so the ids live with the email.
ALTER TABLE shop_order_email_intents
  ADD COLUMN image_ids text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
CREATE INDEX shop_order_email_intents_image_ids_idx
  ON shop_order_email_intents USING gin (image_ids) WHERE image_ids <> '{}';
--> statement-breakpoint
-- The first, text-only wording. It is seeded again, with pictures, unless edited.
DELETE FROM email_templates
 WHERE system_key = 'order.item_changed' AND updated_by IS NULL;
