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
  -- Snapshot the agreed sale price; later catalog price changes must not
  -- rewrite historical revenue.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

INSERT INTO customers (org_id, customer_name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
       org_id, customer_name, customer_email, city
  FROM staging.orders_2nf
 ORDER BY org_id, customer_email, order_date DESC, order_id DESC;

INSERT INTO categories (org_id, category_name)
SELECT DISTINCT org_id, category_name
  FROM staging.products_2nf;

INSERT INTO products (org_id, product_sku, product_name, category_id, list_price)
SELECT p.org_id, p.product_sku, p.product_name, c.category_id, p.list_price
  FROM staging.products_2nf AS p
  JOIN categories AS c
    ON c.org_id = p.org_id AND c.category_name = p.category_name;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
  FROM staging.orders_2nf AS o
  JOIN customers AS c
    ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
SELECT i.org_id, i.order_id, i.line_number, p.product_id, i.quantity, i.unit_price
  FROM staging.order_items_2nf AS i
  JOIN products AS p
    ON p.org_id = i.org_id AND p.product_sku = i.product_sku;

CREATE INDEX orders_org_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_org_product_idx ON order_items (org_id, product_id);
