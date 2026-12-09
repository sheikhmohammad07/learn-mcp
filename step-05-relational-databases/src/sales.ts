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
    `SELECT tc.table_schema, tc.table_name, tc.constraint_type, tc.constraint_name,
            kcu.column_name
       FROM information_schema.table_constraints AS tc
       LEFT JOIN information_schema.key_column_usage AS kcu
         ON kcu.constraint_schema = tc.constraint_schema
        AND kcu.constraint_name = tc.constraint_name
        AND kcu.table_name = tc.table_name
      WHERE tc.table_schema IN ('public', 'staging')
        AND tc.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items', 'flat_sales', 'flat_sales_1nf', 'orders_2nf', 'products_2nf', 'order_items_2nf')
      ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position`,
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

export async function compareSalesDesigns(client: Client, orgId: string, year: number) {
  const params = [orgId, `${year}-01-01`, `${year + 1}-01-01`];
  const [flat, normalized] = await Promise.all([
    client.query(
      `SELECT sum(item.quantity::integer * item.unit_price::numeric)::numeric(12,2) AS revenue,
              count(DISTINCT f.order_id)::bigint AS orders
         FROM staging.flat_sales AS f
         CROSS JOIN LATERAL unnest(
           string_to_array(f.quantity, ';'),
           string_to_array(f.unit_price, ';')
         ) AS item(quantity, unit_price)
        WHERE f.org_id = $1 AND f.order_date >= $2 AND f.order_date < $3`,
      params,
    ),
    client.query(
      `SELECT sum(i.quantity * i.unit_price)::numeric(12,2) AS revenue, count(DISTINCT o.order_id)::bigint AS orders
         FROM orders o JOIN order_items i USING (org_id, order_id)
        WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3`,
      params,
    ),
  ]);
  return { flat: flat.rows[0], normalized: normalized.rows[0] };
}
