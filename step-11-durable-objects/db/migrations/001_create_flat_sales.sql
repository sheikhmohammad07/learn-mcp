CREATE SCHEMA IF NOT EXISTS staging;

-- Deliberately messy import: the product-related cells are text so a few rows
-- can contain semicolon-separated values that the next migration must split.
CREATE TABLE staging.flat_sales (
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
  list_price text NOT NULL,
  quantity text NOT NULL,
  unit_price text NOT NULL,
  PRIMARY KEY (org_id, order_id, line_number)
);

INSERT INTO staging.flat_sales
  (org_id, order_id, line_number, order_date, customer_name, customer_email, city,
   product_sku, product_name, category_name, list_price, quantity, unit_price)
VALUES
  ('demo-stockroom',1001,1,'2025-01-12','Harbor Supply','orders@harbor.example','Boston','P-101;P-102','Packing Tape;Shipping Labels','Shipping;Shipping','4.50;12.00','20;8','4.25;11.50'),
  ('demo-stockroom',1002,1,'2025-02-03','Northstar Retail','buy@northstar.example','Chicago','P-201','Desk Organizer','Office','18.00','12','18.00'),
  ('demo-stockroom',1003,1,'2025-02-18','Harbor Supply','orders@harbor.example','Boston','P-103','Bubble Wrap','Shipping','22.00','5','21.00'),
  ('demo-stockroom',1004,1,'2025-03-07','Juniper Market','purchasing@juniper.example','Denver','P-301;P-302','Reusable Bottle;Cotton Tote','Housewares;Housewares','14.00;6.00','24;30','13.50;5.75'),
  ('demo-stockroom',1005,1,'2025-04-21','Northstar Retail','buy@northstar.example','Chicago','P-202','File Box','Office','9.00','16','8.50'),
  ('demo-stockroom',1006,1,'2025-05-14','Cedar Corner','team@cedar.example','Austin','P-101','Packing Tape','Shipping','4.50','40','4.10'),
  ('demo-stockroom',1007,1,'2025-06-09','Harbor Supply','orders@harbor.example','Boston','P-201;P-202','Desk Organizer;File Box','Office;Office','18.00;9.00','6;4','17.00;8.50'),
  ('demo-stockroom',1008,1,'2025-07-30','Juniper Market','purchasing@juniper.example','Denver','P-303','Glass Jar Set','Housewares','16.00','10','15.00'),
  ('demo-stockroom',1009,1,'2025-08-11','Cedar Corner','team@cedar.example','Austin','P-102','Shipping Labels','Shipping','12.00','12','11.25'),
  ('demo-stockroom',1010,1,'2025-09-25','Northstar Retail','buy@northstar.example','Chicago','P-203','Notebook Set','Office','11.00','20','10.50'),
  ('demo-stockroom',1011,1,'2025-10-16','Harbor Supply','orders@harbor.example','Boston','P-301','Reusable Bottle','Housewares','14.00','15','13.00'),
  ('demo-stockroom',1012,1,'2025-11-04','Juniper Market','purchasing@juniper.example','Denver','P-103','Bubble Wrap','Shipping','22.00','7','20.00'),
  ('demo-stockroom',1013,1,'2025-12-12','Cedar Corner','team@cedar.example','Austin','P-302','Cotton Tote','Housewares','6.00','50','5.50');
