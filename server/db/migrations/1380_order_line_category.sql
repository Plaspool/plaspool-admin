ALTER TABLE shop_order_lines ADD COLUMN category_name text;--> statement-breakpoint
CREATE OR REPLACE FUNCTION shop_order_lines_category_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT o.source FROM shop_orders o WHERE o.id = OLD.order_id) = 'manual' THEN
    RETURN NEW;
  END IF;
  IF NEW.category_name IS DISTINCT FROM OLD.category_name THEN
    RAISE EXCEPTION 'an order line category snapshot is immutable' USING ERRCODE = 'ORD01';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS shop_order_lines_category_immutable ON shop_order_lines;--> statement-breakpoint
CREATE TRIGGER shop_order_lines_category_immutable
BEFORE UPDATE ON shop_order_lines
FOR EACH ROW EXECUTE FUNCTION shop_order_lines_category_guard();
