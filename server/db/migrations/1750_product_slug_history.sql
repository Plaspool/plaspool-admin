CREATE TABLE IF NOT EXISTS shop_product_slugs (
  slug text NOT NULL,
  product_id text NOT NULL,
  created_at bigint NOT NULL,
  CONSTRAINT "shop_product_slugs_pk" PRIMARY KEY (slug, product_id),
  CONSTRAINT "shop_product_slugs_product_id_fk" FOREIGN KEY (product_id)
    REFERENCES shop_products (id) ON DELETE CASCADE
);
