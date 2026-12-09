CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  customer_name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  category_name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id bigint GENERATED ALWAYS AS IDENTITY,
  product_sku text NOT NULL,
  product_name text NOT NULL,
  category_id bigint NOT NULL,
  list_price numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  customer_id bigint NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  line_number integer NOT NULL,
  product_id bigint NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

INSERT INTO customers (org_id, customer_name, email, city)
SELECT DISTINCT ON (org_id, customer_email) org_id, customer_name, customer_email, city
  FROM staging.flat_sales ORDER BY org_id, customer_email, order_date DESC;

INSERT INTO categories (org_id, category_name)
SELECT DISTINCT org_id, category_name FROM staging.flat_sales;

INSERT INTO products (org_id, product_sku, product_name, category_id, list_price)
SELECT DISTINCT ON (f.org_id, f.product_sku)
       f.org_id, f.product_sku, f.product_name, c.category_id, f.list_price
  FROM staging.flat_sales f
  JOIN categories c ON c.org_id = f.org_id AND c.category_name = f.category_name
 ORDER BY f.org_id, f.product_sku, f.order_date DESC;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT ON (f.org_id, f.order_id)
       f.org_id, f.order_id, c.customer_id, f.order_date
  FROM staging.flat_sales f
  JOIN customers c ON c.org_id = f.org_id AND c.email = f.customer_email
 ORDER BY f.org_id, f.order_id, f.line_number;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
SELECT f.org_id, f.order_id, f.line_number, p.product_id, f.quantity, f.unit_price
  FROM staging.flat_sales f
  JOIN products p ON p.org_id = f.org_id AND p.product_sku = f.product_sku;

CREATE INDEX orders_org_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_org_product_idx ON order_items (org_id, product_id);
