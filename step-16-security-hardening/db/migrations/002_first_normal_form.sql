DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM staging.flat_sales
     WHERE cardinality(string_to_array(product_sku, ';')) IS DISTINCT FROM cardinality(string_to_array(product_name, ';'))
        OR cardinality(string_to_array(product_sku, ';')) IS DISTINCT FROM cardinality(string_to_array(category_name, ';'))
        OR cardinality(string_to_array(product_sku, ';')) IS DISTINCT FROM cardinality(string_to_array(list_price, ';'))
        OR cardinality(string_to_array(product_sku, ';')) IS DISTINCT FROM cardinality(string_to_array(quantity, ';'))
        OR cardinality(string_to_array(product_sku, ';')) IS DISTINCT FROM cardinality(string_to_array(unit_price, ';'))
  ) THEN
    RAISE EXCEPTION 'Each semicolon-separated product field must have the same number of values.';
  END IF;
END $$;

CREATE TABLE staging.flat_sales_1nf (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  line_number integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  city text NOT NULL,
  product_sku text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  list_price numeric(10,2) NOT NULL CHECK (list_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

INSERT INTO staging.flat_sales_1nf
  (org_id, order_id, line_number, order_date, customer_name, customer_email, city,
   product_sku, product_name, category_name, list_price, quantity, unit_price)
SELECT f.org_id,
       f.order_id,
       row_number() OVER (PARTITION BY f.org_id, f.order_id ORDER BY f.line_number, item.ordinality)::integer,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.city,
       item.product_sku,
       item.product_name,
       item.category_name,
       item.list_price::numeric(10,2),
       item.quantity::integer,
       item.unit_price::numeric(10,2)
  FROM staging.flat_sales AS f
 CROSS JOIN LATERAL unnest(
   string_to_array(f.product_sku, ';'),
   string_to_array(f.product_name, ';'),
   string_to_array(f.category_name, ';'),
   string_to_array(f.list_price, ';'),
   string_to_array(f.quantity, ';'),
   string_to_array(f.unit_price, ';')
 ) WITH ORDINALITY AS item(product_sku, product_name, category_name, list_price, quantity, unit_price, ordinality);
