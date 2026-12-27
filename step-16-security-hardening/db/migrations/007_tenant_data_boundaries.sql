DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT n.nspname, c.relname
      FROM pg_catalog.pg_class AS c
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r'
       AND ((n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items'))
         OR (n.nspname = 'staging' AND c.relname IN ('flat_sales', 'flat_sales_1nf', 'orders_2nf', 'products_2nf', 'order_items_2nf')))
     ORDER BY n.nspname, c.relname
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', relation.nspname, relation.relname);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', relation.nspname, relation.relname);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I.%I', relation.nspname, relation.relname);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      relation.nspname, relation.relname
    );
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.reject_business_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'stockroom_step_06_connector'
     OR EXISTS (
       SELECT 1
         FROM pg_catalog.pg_class AS c
         JOIN pg_catalog.pg_roles AS r ON r.oid = c.relowner
        WHERE c.oid = TG_RELID
          AND r.rolname = current_user
     ) THEN
    RAISE EXCEPTION 'TRUNCATE is disabled for this database role.' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT n.nspname, c.relname
      FROM pg_catalog.pg_class AS c
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r'
       AND ((n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items'))
         OR (n.nspname = 'staging' AND c.relname IN ('flat_sales', 'flat_sales_1nf', 'orders_2nf', 'products_2nf', 'order_items_2nf')))
     ORDER BY n.nspname, c.relname
  LOOP
    EXECUTE format('REVOKE TRUNCATE ON TABLE %I.%I FROM PUBLIC, stockroom_step_06_connector', relation.nspname, relation.relname);
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_business_truncate ON %I.%I', relation.nspname, relation.relname);
    EXECUTE format('CREATE TRIGGER prevent_business_truncate BEFORE TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION public.reject_business_truncate()', relation.nspname, relation.relname);
  END LOOP;
END
$$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC, stockroom_step_06_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_step_06_connector;
GRANT SELECT ON customers, categories, products, orders, order_items TO stockroom_step_06_connector;
GRANT INSERT ON orders, order_items TO stockroom_step_06_connector;
GRANT SELECT ON staging.flat_sales, staging.flat_sales_1nf,
  staging.orders_2nf, staging.products_2nf, staging.order_items_2nf
  TO stockroom_step_06_connector;
GRANT USAGE, SELECT ON SEQUENCE orders_order_id_seq TO stockroom_step_06_connector;

DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT n.nspname, c.relname
      FROM pg_catalog.pg_class AS c
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm')
       AND n.nspname IN ('public', 'staging')
  LOOP
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM PUBLIC, stockroom_step_06_connector', relation.nspname, relation.relname);
  END LOOP;
END
$$;
