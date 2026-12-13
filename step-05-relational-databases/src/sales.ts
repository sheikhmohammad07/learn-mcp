import type { Client } from "pg";

export const businessQuestions = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "order_count",
  "average_order_value",
  "top_categories",
  "repeat_customers",
  "daily_revenue",
  "largest_orders",
  "sales_by_city",
] as const;

export type BusinessQuestion = (typeof businessQuestions)[number];

export async function describeSalesSchema(client: Client) {
  const result = await client.query(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema IN ('public', 'staging')
        AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items', 'flat_sales', 'flat_sales_1nf', 'orders_2nf', 'products_2nf', 'order_items_2nf')
      ORDER BY table_schema, table_name, ordinal_position`,
  );
  const constraints = await client.query(
    `SELECT n.nspname AS table_schema,
            t.relname AS table_name,
            CASE c.contype
              WHEN 'p' THEN 'PRIMARY KEY'
              WHEN 'f' THEN 'FOREIGN KEY'
              WHEN 'u' THEN 'UNIQUE'
              WHEN 'c' THEN 'CHECK'
              ELSE c.contype::text
            END AS constraint_type,
            c.conname AS constraint_name,
            pg_get_constraintdef(c.oid, true) AS definition
       FROM pg_constraint AS c
       JOIN pg_class AS t ON t.oid = c.conrelid
       JOIN pg_namespace AS n ON n.oid = t.relnamespace
      WHERE n.nspname IN ('public', 'staging')
        AND t.relname = ANY($1::text[])
      ORDER BY n.nspname, t.relname, c.conname`,
    [["customers", "categories", "products", "orders", "order_items", "flat_sales", "flat_sales_1nf", "orders_2nf", "products_2nf", "order_items_2nf"]],
  );
  return { columns: result.rows, constraints: constraints.rows };
}

const queryByQuestion: Record<BusinessQuestion, string> = {
  monthly_revenue: `SELECT date_trunc('month', o.order_date)::date AS period, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM orders o JOIN order_items i USING (org_id, order_id)
    WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY 1 ORDER BY 1`,
  top_products: `SELECT p.product_name AS label, sum(i.quantity)::bigint AS units, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM order_items i JOIN products p USING (org_id, product_id) JOIN orders o USING (org_id, order_id)
    WHERE i.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY p.product_name ORDER BY revenue DESC, label LIMIT 10`,
  best_customers: `SELECT c.customer_name AS label, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
    WHERE c.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY c.customer_name ORDER BY revenue DESC, label LIMIT 10`,
  order_count: `SELECT count(*)::bigint AS order_count FROM orders
    WHERE org_id = $1 AND order_date >= $2 AND order_date < $3`,
  average_order_value: `SELECT coalesce(avg(t.total), 0)::numeric(12,2) AS average_order_value FROM (
    SELECT o.order_id, sum(i.quantity * i.unit_price) AS total FROM orders o
    JOIN order_items i USING (org_id, order_id)
    WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3 GROUP BY o.order_id
  ) AS t`,
  top_categories: `SELECT c.category_name AS label, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM categories c JOIN products p USING (org_id, category_id) JOIN order_items i USING (org_id, product_id)
    JOIN orders o USING (org_id, order_id)
    WHERE c.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY c.category_name ORDER BY revenue DESC, label LIMIT 10`,
  repeat_customers: `SELECT count(*)::bigint AS repeat_customers FROM (
    SELECT customer_id FROM orders WHERE org_id = $1 AND order_date >= $2 AND order_date < $3
    GROUP BY customer_id HAVING count(*) > 1
  ) AS returning`,
  daily_revenue: `SELECT o.order_date AS period, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM orders o JOIN order_items i USING (org_id, order_id)
    WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY o.order_date ORDER BY o.order_date LIMIT 100`,
  largest_orders: `SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price)::numeric(12,2) AS total
    FROM orders o JOIN order_items i USING (org_id, order_id)
    WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY o.order_id, o.order_date ORDER BY total DESC, o.order_date LIMIT 10`,
  sales_by_city: `SELECT c.city AS label, sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue
    FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
    WHERE c.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
    GROUP BY c.city ORDER BY revenue DESC, label LIMIT 20`,
};

const flatSalesCte = `WITH flat_lines AS (
  SELECT f.org_id, f.order_id, f.order_date, f.customer_name, f.customer_email, f.city,
         item.product_sku, item.product_name, item.category_name,
         item.quantity::integer AS quantity, item.unit_price::numeric AS unit_price
    FROM staging.flat_sales AS f
    CROSS JOIN LATERAL unnest(
      string_to_array(f.product_sku, ';'),
      string_to_array(f.product_name, ';'),
      string_to_array(f.category_name, ';'),
      string_to_array(f.quantity, ';'),
      string_to_array(f.unit_price, ';')
    ) AS item(product_sku, product_name, category_name, quantity, unit_price)
   WHERE f.org_id = $1 AND f.order_date >= $2 AND f.order_date < $3
)`;

const flatQueryByQuestion: Record<BusinessQuestion, string> = {
  monthly_revenue: `${flatSalesCte}
    SELECT date_trunc('month', order_date)::date AS period,
           sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY 1 ORDER BY 1`,
  top_products: `${flatSalesCte}
    SELECT product_name AS label, sum(quantity)::bigint AS units,
           sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY product_name ORDER BY revenue DESC, label LIMIT 10`,
  best_customers: `${flatSalesCte}
    SELECT customer_name AS label, sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY customer_name ORDER BY revenue DESC, label LIMIT 10`,
  order_count: `${flatSalesCte}
    SELECT count(DISTINCT order_id)::bigint AS order_count FROM flat_lines`,
  average_order_value: `${flatSalesCte}
    SELECT coalesce(avg(total), 0)::numeric(12,2) AS average_order_value FROM (
      SELECT order_id, sum(quantity * unit_price) AS total FROM flat_lines GROUP BY order_id
    ) AS order_totals`,
  top_categories: `${flatSalesCte}
    SELECT category_name AS label, sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY category_name ORDER BY revenue DESC, label LIMIT 10`,
  repeat_customers: `${flatSalesCte}
    SELECT count(*)::bigint AS repeat_customers FROM (
      SELECT customer_email FROM (
        SELECT DISTINCT order_id, customer_email FROM flat_lines
      ) AS customer_orders GROUP BY customer_email HAVING count(*) > 1
    ) AS returning`,
  daily_revenue: `${flatSalesCte}
    SELECT order_date AS period, sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY order_date ORDER BY order_date LIMIT 100`,
  largest_orders: `${flatSalesCte}
    SELECT order_id, min(order_date) AS order_date,
           sum(quantity * unit_price)::numeric(12,2) AS total
      FROM flat_lines GROUP BY order_id ORDER BY total DESC, order_date LIMIT 10`,
  sales_by_city: `${flatSalesCte}
    SELECT city AS label, sum(quantity * unit_price)::numeric(12,2) AS revenue
      FROM flat_lines GROUP BY city ORDER BY revenue DESC, label LIMIT 20`,
};

export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  year: number,
) {
  const result = await client.query(queryByQuestion[question], [
    orgId,
    `${year}-01-01`,
    `${year + 1}-01-01`,
  ]);
  return result.rows;
}

function stableRow(row: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(row).sort(([left], [right]) => left.localeCompare(right)));
}

export async function compareSalesDesigns(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  year: number,
) {
  const params = [orgId, `${year}-01-01`, `${year + 1}-01-01`];
  const [flat, normalized] = await Promise.all([
    client.query(flatQueryByQuestion[question], params),
    client.query(queryByQuestion[question], params),
  ]);

  const remainingNormalized = new Map<string, number>();
  for (const row of normalized.rows as Record<string, unknown>[]) {
    const key = stableRow(row);
    remainingNormalized.set(key, (remainingNormalized.get(key) ?? 0) + 1);
  }

  const flatOnly: Record<string, unknown>[] = [];
  for (const row of flat.rows as Record<string, unknown>[]) {
    const key = stableRow(row);
    const remaining = remainingNormalized.get(key) ?? 0;
    if (remaining === 0) flatOnly.push(row);
    else remainingNormalized.set(key, remaining - 1);
  }

  const normalizedOnly: Record<string, unknown>[] = [];
  for (const [key, count] of remainingNormalized) {
    for (let index = 0; index < count; index += 1) {
      const row = normalized.rows.find((candidate) => stableRow(candidate as Record<string, unknown>) === key);
      if (row) normalizedOnly.push(row as Record<string, unknown>);
    }
  }

  const matches = flatOnly.length === 0 && normalizedOnly.length === 0;
  const anomalies = matches
    ? []
    : [`${question} returned ${flatOnly.length} flat-only row(s) and ${normalizedOnly.length} normalized-only row(s).`];

  return {
    question,
    flat: flat.rows,
    normalized: normalized.rows,
    differences: { flatOnly, normalizedOnly },
    matches,
    anomalies,
  };
}
