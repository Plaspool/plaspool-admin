ALTER TABLE shop_logistics_settings
  ADD COLUMN courier_choice boolean NOT NULL DEFAULT false,
  ADD COLUMN choice_couriers jsonb,
  ADD COLUMN combine_shipping boolean NOT NULL DEFAULT false,
  ADD COLUMN auto_book_from bigint,
  ADD COLUMN auto_book_wait_minutes integer NOT NULL DEFAULT 60,
  ADD CONSTRAINT shop_logistics_settings_wait_ck CHECK (auto_book_wait_minutes BETWEEN 0 AND 4320),
  ADD CONSTRAINT shop_logistics_settings_choice_ck CHECK (choice_couriers IS NULL OR jsonb_typeof(choice_couriers) = 'array');--> statement-breakpoint
ALTER TABLE shop_carts ADD COLUMN delivery_email text;--> statement-breakpoint
ALTER TABLE shop_orders
  ADD COLUMN courier_provider text,
  ADD COLUMN courier_carrier text,
  ADD COLUMN courier_quote_minor integer,
  ADD COLUMN combine_with_order_id text REFERENCES shop_orders(id) ON DELETE SET NULL,
  ADD COLUMN combine_saved_minor integer NOT NULL DEFAULT 0;--> statement-breakpoint
CREATE INDEX shop_orders_combine_with_idx ON shop_orders (combine_with_order_id) WHERE combine_with_order_id IS NOT NULL;--> statement-breakpoint
CREATE TABLE shop_order_dispatches (
  order_id text PRIMARY KEY REFERENCES shop_orders(id) ON DELETE CASCADE,
  state text NOT NULL,
  reason text,
  message text,
  attempts integer NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL,
  CONSTRAINT shop_order_dispatches_state_ck CHECK (state IN ('retry', 'booking', 'booked', 'failed', 'handled'))
);--> statement-breakpoint
CREATE INDEX shop_order_dispatches_failed_idx ON shop_order_dispatches (updated_at) WHERE state = 'failed';--> statement-breakpoint
ALTER TABLE shop_order_email_intents
  DROP CONSTRAINT shop_order_email_intents_kind_ck;--> statement-breakpoint
ALTER TABLE shop_order_email_intents
  ADD CONSTRAINT shop_order_email_intents_kind_ck CHECK (
    kind IN ('placed', 'confirmation', 'shipment', 'delivered', 'cancellation',
             'refund', 'refund_failed', 'review_invite', 'review_approved',
             'staff_new_order', 'item_changed', 'staff_ship_by_hand')
  );
