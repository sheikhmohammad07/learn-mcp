# Step 05: Relational database walkthrough

## The flat sales table

`staging.flat_sales` is the deliberately messy import. Each row repeats the customer's name, email and city, along with product and order facts. Most rows have one product per cell, but three rows use semicolon-separated values in `product_sku`, `product_name`, `category_name`, `list_price`, `quantity` and `unit_price`. The values at each position belong together. This makes the import useful for seeing why a spreadsheet is not yet a well-shaped relational table.

The initial row key is `(org_id, order_id, line_number)`. The `org_id` is always part of the key: two companies may use the same order number and line number without sharing a record.

## First normal form (1NF)

**Rule:** every cell contains one value, and every row represents one item on one order.

**What breaks it:** in the raw rows, `product_sku`, `product_name`, `category_name`, `list_price`, `quantity` and `unit_price` can contain more than one semicolon-separated value. For example, order 1001's first raw line contains both `P-101` and `P-102` in one `product_sku` cell. This also means the row is not yet at the desired one-product-per-line grain.

**Migration:** `002_first_normal_form.sql` checks that each related list has the same number of values, splits them by position, converts prices and quantities to numeric types, and writes one row per product into `staging.flat_sales_1nf`. It assigns a line number within each order and keeps the customer details repeated so the remaining dependencies are visible.

## Second normal form (2NF)

**Rule:** be in 1NF, and every non-key fact must depend on the whole key, not just part of a composite key.

**What breaks it:** in `staging.flat_sales_1nf`, the key is `(org_id, order_id, line_number)`. `order_date`, `customer_email`, `customer_name` and `city` depend on `(org_id, order_id)`, not on the line number. `product_name`, `category_name` and `list_price` depend on `(org_id, product_sku)`, not on the whole order-line key. Only the quantity and the agreed sale price describe that particular order line.

**Migration:** `003_second_normal_form.sql` separates order-level facts into `staging.orders_2nf`, product-level facts into `staging.products_2nf`, and per-order-line facts into `staging.order_items_2nf`. The primary and foreign keys include `org_id`, so an order item cannot point to another company's order or product.

## Third normal form (3NF)

**Rule:** be in 2NF, and non-key facts must depend only on the key, not on another non-key fact.

**What breaks it:** `staging.orders_2nf` still stores the customer's name and city beside `customer_email`; the email identifies those customer facts, so they depend on a non-key value in the order relation. `staging.products_2nf` stores `category_name` alongside product facts; category identity belongs in its own relation.

**Migration:** `004_third_normal_form.sql` creates the final `customers`, `categories`, `products`, `orders` and `order_items` tables and moves the 2NF data into them. Each table has a company-scoped primary key. The foreign keys also include `org_id`, and the schema uses `NOT NULL`, `CHECK` and `UNIQUE` constraints to enforce valid values and per-company uniqueness.

### Why `unit_price` stays on `order_items`

`products.list_price` is today's catalog price. `order_items.unit_price` is the price the customer actually agreed to pay on that historical order. Keeping the sale-time price on the order item preserves historical revenue when the catalog price changes later.

## Final entity relationship diagram

```mermaid
erDiagram
    CUSTOMERS {
        text org_id PK
        bigint customer_id PK
        text customer_name
        text email UK
        text city
    }
    CATEGORIES {
        text org_id PK
        bigint category_id PK
        text category_name UK
    }
    PRODUCTS {
        text org_id PK
        bigint product_id PK
        text product_sku UK
        text product_name
        bigint category_id FK
        numeric list_price
    }
    ORDERS {
        text org_id PK
        integer order_id PK
        bigint customer_id FK
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK
        integer order_id PK, FK
        integer line_number PK
        bigint product_id FK
        integer quantity
        numeric unit_price
    }

    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : sells
```

The diagram marks the columns that form each primary key. In the SQL, every relationship is a composite foreign key that includes `org_id`, even where the diagram draws the relationship between entities.

## Demo and personal company data

All sample rows belong to `demo-stockroom`. After migrations are applied, `npm run db:seed -- <your-org-id>` copies the demo's raw and 1NF sales rows plus its normalized business records into the signed-in company. The script refuses to use `demo-stockroom` as the target and uses `ON CONFLICT` so repeating the seed does not duplicate records.
