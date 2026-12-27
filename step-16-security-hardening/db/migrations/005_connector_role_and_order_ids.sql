DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_06_connector'
  ) THEN
    CREATE ROLE stockroom_step_06_connector
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

CREATE SEQUENCE orders_order_id_seq;
SELECT setval('orders_order_id_seq', GREATEST(COALESCE(MAX(order_id), 1), 1)) FROM orders;
ALTER TABLE orders ALTER COLUMN order_id SET DEFAULT nextval('orders_order_id_seq');
ALTER SEQUENCE orders_order_id_seq OWNED BY orders.order_id;

GRANT USAGE ON SCHEMA public, staging TO stockroom_step_06_connector;
GRANT SELECT ON customers, categories, products, orders, order_items TO stockroom_step_06_connector;
GRANT INSERT ON orders, order_items TO stockroom_step_06_connector;
GRANT SELECT ON staging.flat_sales, staging.flat_sales_1nf,
  staging.orders_2nf, staging.products_2nf, staging.order_items_2nf
  TO stockroom_step_06_connector;
GRANT USAGE, SELECT ON SEQUENCE orders_order_id_seq TO stockroom_step_06_connector;
REVOKE TRUNCATE ON customers, categories, products, orders, order_items
  FROM stockroom_step_06_connector;
