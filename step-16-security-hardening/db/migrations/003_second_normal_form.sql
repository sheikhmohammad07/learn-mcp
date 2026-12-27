-- In 1NF the line key is (org_id, order_id, line_number). Move facts that
-- depend only on the order key or product key into their own 2NF relations.
CREATE TABLE staging.orders_2nf (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  order_date date NOT NULL,
  customer_email text NOT NULL,
  customer_name text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id text NOT NULL,
  product_sku text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  list_price numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_sku)
);

CREATE TABLE staging.order_items_2nf (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  line_number integer NOT NULL,
  product_sku text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_sku) REFERENCES staging.products_2nf (org_id, product_sku)
);

INSERT INTO staging.orders_2nf
  (org_id, order_id, order_date, customer_email, customer_name, city)
SELECT DISTINCT ON (org_id, order_id)
       org_id, order_id, order_date, customer_email, customer_name, city
  FROM staging.flat_sales_1nf
 ORDER BY org_id, order_id, line_number;

INSERT INTO staging.products_2nf
  (org_id, product_sku, product_name, category_name, list_price)
SELECT DISTINCT ON (org_id, product_sku)
       org_id, product_sku, product_name, category_name, list_price
  FROM staging.flat_sales_1nf
 ORDER BY org_id, product_sku, order_date DESC, order_id DESC, line_number DESC;

INSERT INTO staging.order_items_2nf
  (org_id, order_id, line_number, product_sku, quantity, unit_price)
SELECT org_id, order_id, line_number, product_sku, quantity, unit_price
  FROM staging.flat_sales_1nf;
