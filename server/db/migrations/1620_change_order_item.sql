-- Staff can swap an item on a paid online order that has not been packed: the
-- customer wanted black and ordered clear. The price paid never moves. A line
-- stays immutable to every other writer: only an update that also counts itself
-- in item_changes gets past the guards, and only for units not in a parcel.
ALTER TABLE shop_order_lines ADD COLUMN item_changes integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shop_order_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT o.source FROM shop_orders o WHERE o.id = OLD.order_id) = 'manual' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'shop_order_lines is append-only: an order is a financial record'
      USING ERRCODE = 'ORD01';
  END IF;
  IF NEW.item_changes = OLD.item_changes + 1
     AND (NEW.id, NEW.order_id, NEW.line_no, NEW.unit_amount, NEW.fulfilled_qty)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.order_id, OLD.line_no, OLD.unit_amount, OLD.fulfilled_qty)
     AND (
       (NEW.variant_id <> OLD.variant_id AND OLD.fulfilled_qty = 0
        AND NEW.qty = OLD.qty AND NEW.line_total = OLD.line_total)
       OR
       (NEW.variant_id = OLD.variant_id AND NEW.qty < OLD.qty AND NEW.line_total <= OLD.line_total
        AND (NEW.sku, NEW.title, NEW.option_values) IS NOT DISTINCT FROM (OLD.sku, OLD.title, OLD.option_values))
     ) THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.order_id, NEW.line_no, NEW.variant_id, NEW.sku, NEW.title,
      NEW.option_values, NEW.qty, NEW.unit_amount, NEW.line_total, NEW.item_changes)
     IS DISTINCT FROM
     (OLD.id, OLD.order_id, OLD.line_no, OLD.variant_id, OLD.sku, OLD.title,
      OLD.option_values, OLD.qty, OLD.unit_amount, OLD.line_total, OLD.item_changes) THEN
    RAISE EXCEPTION 'an order line snapshot is immutable; only fulfilled_qty may change'
      USING ERRCODE = 'ORD01';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shop_order_lines_category_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT o.source FROM shop_orders o WHERE o.id = OLD.order_id) = 'manual' THEN
    RETURN NEW;
  END IF;
  IF NEW.category_name IS DISTINCT FROM OLD.category_name
     AND NOT (NEW.item_changes = OLD.item_changes + 1 AND NEW.variant_id <> OLD.variant_id) THEN
    RAISE EXCEPTION 'an order line category snapshot is immutable' USING ERRCODE = 'ORD01';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
ALTER TABLE shop_order_email_intents
  DROP CONSTRAINT shop_order_email_intents_kind_ck;
--> statement-breakpoint
ALTER TABLE shop_order_email_intents
  ADD CONSTRAINT shop_order_email_intents_kind_ck CHECK (
    kind IN ('placed', 'confirmation', 'shipment', 'delivered',
             'cancellation', 'refund', 'refund_failed',
             'review_invite', 'review_approved', 'staff_new_order', 'item_changed')
  );
