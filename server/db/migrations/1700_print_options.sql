-- The 3D printing page's state, and which materials and colours are in stock. Empty until first saved.
ALTER TABLE shop_print_settings
  ADD COLUMN IF NOT EXISTS options jsonb NOT NULL DEFAULT '{}'::jsonb;
