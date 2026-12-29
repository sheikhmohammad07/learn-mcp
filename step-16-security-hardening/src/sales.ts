import type { Client } from "pg";
import { z } from "zod";
import { recordOrderCreated, type EventSource } from "./events";
import {
  CONTROL_CHARS_MESSAGE,
  MAX_DATE_SPAN_DAYS,
  MAX_DATE_SPAN_MESSAGE,
  MAX_INT4,
  businessDateSchema,
  dateSpanDays,
  hasNoControlChars,
  isBusinessDate,
  isRealCalendarDate,
} from "./input-primitives";

export type OrderFilters = {
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
  limit: number;
  cursor?: string;
};

type CursorPayload = {
  orderDate: string;
  orderId: string;
  filters: string;
};

type OrderOptionCursorPayload = {
  sortName: string;
  id: string;
  filters: string;
};

export const searchOrderOptionsInputSchema = z.object({
  kind: z.enum(["customer", "product"]),
  query: z.string().trim().min(2).max(100).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE),
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(512).optional(),
}).strict();

export type SearchOrderOptionsInput = z.infer<typeof searchOrderOptionsInputSchema>;

function normalizedFilters(filters: OrderFilters): string {
  return JSON.stringify({
    fromDate: filters.fromDate ?? null,
    toDate: filters.toDate ?? null,
    customerId: filters.customerId ?? null,
    productId: filters.productId ?? null,
  });
}

function encodeCursor(payload: CursorPayload): string {
  return btoa(JSON.stringify(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeCursor(cursor: string, filters: OrderFilters): CursorPayload {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as Partial<CursorPayload>;
    if (
      typeof payload.orderDate !== "string" || !isRealCalendarDate(payload.orderDate) ||
      typeof payload.orderId !== "string" || !/^[1-9]\d{0,9}$/.test(payload.orderId)
        || Number(payload.orderId) > MAX_INT4 ||
      payload.filters !== normalizedFilters(filters)
    ) throw new Error("invalid cursor");
    return payload as CursorPayload;
  } catch {
    throw new RangeError("The cursor is invalid or does not match these filters. Start again without a cursor.");
  }
}

function optionFilters(kind: SearchOrderOptionsInput["kind"], query: string): string {
  return JSON.stringify({ kind, query: query.toLowerCase() });
}

function encodeOptionCursor(payload: OrderOptionCursorPayload): string {
  return btoa(JSON.stringify(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeOptionCursor(cursor: string, filters: string): OrderOptionCursorPayload {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as Partial<OrderOptionCursorPayload>;
    if (
      typeof payload.sortName !== "string" || payload.sortName.length > 512 ||
      typeof payload.id !== "string" || !/^\d{1,19}$/.test(payload.id) ||
      payload.filters !== filters
    ) throw new Error("invalid cursor");
    return payload as OrderOptionCursorPayload;
  } catch {
    throw new RangeError("The search cursor is invalid or does not match this search. Start again without a cursor.");
  }
}

export async function searchOrderOptions(
  client: Client,
  orgId: string,
  input: SearchOrderOptionsInput,
) {
  const filters = optionFilters(input.kind, input.query);
  const values: unknown[] = [orgId, input.query];
  const clauses = ["org_id = $1"];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  if (input.kind === "customer") {
    clauses.push("(strpos(lower(customer_name), lower($2)) > 0 OR customer_id::text = $2)");
  } else {
    clauses.push("(strpos(lower(product_name), lower($2)) > 0 OR strpos(lower(product_sku), lower($2)) > 0 OR product_id::text = $2)");
  }

  const cursor = input.cursor ? decodeOptionCursor(input.cursor, filters) : undefined;
  const sortName = input.kind === "customer" ? "lower(customer_name)" : "lower(product_name)";
  const idColumn = input.kind === "customer" ? "customer_id" : "product_id";
  if (cursor) {
    const cursorName = add(cursor.sortName);
    const cursorId = add(cursor.id);
    clauses.push(`(${sortName}, ${idColumn}) > (${cursorName}, ${cursorId}::bigint)`);
  }
  const limit = add(input.pageSize + 1);
  const projection = input.kind === "customer"
    ? "customer_id::text AS id, customer_name AS name, NULL::text AS sku, NULL::text AS list_price, lower(customer_name) AS sort_name"
    : "product_id::text AS id, product_name AS name, product_sku AS sku, list_price::text AS list_price, lower(product_name) AS sort_name";
  const table = input.kind === "customer" ? "customers" : "products";
  const result = await client.query<{
    id: string;
    name: string;
    sku: string | null;
    list_price: string | null;
    sort_name: string;
  }>(
    `SELECT ${projection}
       FROM ${table}
      WHERE ${clauses.join(" AND ")}
      ORDER BY ${sortName}, ${idColumn}
      LIMIT ${limit}`,
    values,
  );
  const hasMore = result.rows.length > input.pageSize;
  const matches = result.rows.slice(0, input.pageSize).map(({ id, name, sku, list_price }) => ({
    id,
    name,
    sku,
    listPrice: list_price,
  }));
  const last = result.rows[input.pageSize - 1];
  const nextCursor = hasMore && last
    ? encodeOptionCursor({ sortName: last.sort_name, id: last.id, filters })
    : null;

  return { kind: input.kind, matches, hasMore, nextCursor };
}

export async function listOrders(client: Client, orgId: string, filters: OrderFilters) {
  // Validate here as well as in the tool schema so direct callers cannot send
  // values that would fail Postgres `::bigint` or `::date` casts.
  for (const id of [filters.customerId, filters.productId]) {
    if (id !== undefined && !postgresBigintId.safeParse(id).success) {
      throw new RangeError("customerId and productId must be positive PostgreSQL bigint IDs.");
    }
  }
  for (const date of [filters.fromDate, filters.toDate]) {
    if (date !== undefined && !isBusinessDate(date)) {
      throw new RangeError("Use real fromDate/toDate values between 1900-01-01 and 2100-12-31.");
    }
  }
  if (filters.fromDate && filters.toDate) {
    if (filters.fromDate >= filters.toDate) throw new RangeError("toDate must be later than fromDate.");
    if (dateSpanDays(filters.fromDate, filters.toDate) > MAX_DATE_SPAN_DAYS) {
      throw new RangeError(MAX_DATE_SPAN_MESSAGE);
    }
  }

  const values: unknown[] = [orgId];
  const clauses = ["o.org_id = $1"];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  if (filters.fromDate) clauses.push(`o.order_date >= ${add(filters.fromDate)}::date`);
  if (filters.toDate) clauses.push(`o.order_date < ${add(filters.toDate)}::date`);
  if (filters.customerId) clauses.push(`o.customer_id = ${add(filters.customerId)}::bigint`);
  if (filters.productId) {
    const productParam = add(filters.productId);
    clauses.push(`EXISTS (SELECT 1 FROM order_items fi WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fi.product_id = ${productParam}::bigint)`);
  }
  if (filters.cursor) {
    const cursor = decodeCursor(filters.cursor, filters);
    clauses.push(`(o.order_date, o.order_id) < (${add(cursor.orderDate)}::date, ${add(cursor.orderId)}::integer)`);
  }

  const limitParam = add(filters.limit + 1);
  const result = await client.query(
    `SELECT o.order_id::text AS order_id, o.order_date::text AS order_date,
            o.customer_id::text AS customer_id,
            CASE WHEN char_length(c.customer_name) > 256
                 THEN left(c.customer_name, 255) || '…'
                 ELSE c.customer_name END AS customer_name,
            count(i.line_number)::integer AS item_count,
            coalesce(sum(i.quantity * i.unit_price), 0)::numeric(12,2)::text AS total
       FROM orders o
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE ${clauses.join(" AND ")}
      GROUP BY o.org_id, o.order_id, o.order_date, o.customer_id, c.customer_name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT ${limitParam}`,
    values,
  );
  const hasMore = result.rows.length > filters.limit;
  const orders = result.rows.slice(0, filters.limit) as Array<Record<string, unknown> & { order_id: string; order_date: string; total: string }>;
  const last = orders.at(-1);
  const nextCursor = hasMore && last
    ? encodeCursor({ orderDate: last.order_date, orderId: last.order_id, filters: normalizedFilters(filters) })
    : null;
  const pageRevenue = orders.reduce((sum, order) => sum + Number(order.total), 0).toFixed(2);
  return { orders, hasMore, nextCursor, pageRevenue };
}

export type SalesGroup = "month" | "product" | "customer";

export async function getSalesSummary(
  client: Client,
  orgId: string,
  fromDate: string,
  toDate: string,
  groupBy: SalesGroup,
) {
  if (!isBusinessDate(fromDate) || !isBusinessDate(toDate) || fromDate >= toDate) {
    throw new RangeError("Use real dates between 1900-01-01 and 2100-12-31 with toDate later than fromDate.");
  }
  if (dateSpanDays(fromDate, toDate) > MAX_DATE_SPAN_DAYS) {
    throw new RangeError(MAX_DATE_SPAN_MESSAGE);
  }
  if (groupBy === "month") {
    return runBusinessQuestion(client, orgId, "monthly_revenue", fromDate, toDate);
  }

  const queries: Record<Exclude<SalesGroup, "month">, string> = {
    product: `SELECT p.product_name AS label, p.product_id::text AS product_id, p.product_sku,
                     count(DISTINCT o.order_id)::bigint::text AS order_count,
                     sum(i.quantity)::bigint::text AS units,
                     sum(i.quantity * i.unit_price)::numeric(12,2)::text AS revenue
                FROM order_items i JOIN products p USING (org_id, product_id)
                JOIN orders o USING (org_id, order_id)
               WHERE i.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
                GROUP BY p.product_id, p.product_sku, p.product_name ORDER BY revenue DESC, label LIMIT 100`,
    customer: `SELECT c.customer_name AS label, c.customer_id::text AS customer_id,
                      count(DISTINCT o.order_id)::bigint::text AS order_count,
                      coalesce(sum(i.quantity), 0)::bigint::text AS units,
                      coalesce(sum(i.quantity * i.unit_price), 0)::numeric(12,2)::text AS revenue
                 FROM customers c JOIN orders o USING (org_id, customer_id)
                 JOIN order_items i USING (org_id, order_id)
                WHERE c.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
                GROUP BY c.customer_id, c.customer_name ORDER BY revenue DESC, label LIMIT 100`,
  };
  const result = await client.query(queries[groupBy], [orgId, fromDate, toDate]);
  return result.rows;
}

export const postgresBigintId = z.string()
  .regex(/^[1-9]\d{0,18}$/, "Use a positive database ID with at most 19 digits.")
  .refine(
    (value) => !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) <= 9_223_372_036_854_775_807n,
    "This ID exceeds PostgreSQL's supported range.",
  );

export const orderItemSchema = z.object({
  productId: postgresBigintId.describe("A product ID from this company's catalog"),
  quantity: z.number().int().min(1, "Quantity must be at least 1.").max(10_000, "Quantity cannot exceed 10,000."),
}).strict();

export const orderItemsSchema = z.array(orderItemSchema)
  .min(1, "Add at least one order item.")
  .max(50, "An order can contain at most 50 distinct products.")
  .refine(
    (items) => new Set(items.map((item) => item.productId)).size === items.length,
    "Each product may appear only once; combine its quantities.",
  );

export const createOrderInputSchema = z.object({
  customerId: postgresBigintId.describe("The signed-in company's customer ID"),
  orderDate: businessDateSchema.optional().describe("Order date in YYYY-MM-DD format (1900 to 2100); defaults to today"),
  items: orderItemsSchema,
}).strict();

export type NewOrder = z.infer<typeof createOrderInputSchema>;

export type OrderEmission = {
  /** The verified user whose action created the order; never taken from input. */
  actorUserId: string;
  source: EventSource;
};

export async function createOrder(client: Client, orgId: string, input: NewOrder, emission: OrderEmission) {
  const validated = createOrderInputSchema.parse(input);
  const orderDate = validated.orderDate ?? new Date().toISOString().slice(0, 10);
  const customer = await client.query<{ customer_name: string }>(
    "SELECT customer_name FROM customers WHERE org_id = $1 AND customer_id = $2::bigint",
    [orgId, validated.customerId],
  );
  const customerName = customer.rows[0]?.customer_name;
  if (customer.rowCount !== 1 || customerName === undefined) throw new Error("CUSTOMER_OR_PRODUCT_UNAVAILABLE");

  const productIds = validated.items.map((item) => item.productId);
  const products = await client.query<{ product_id: string; list_price: string }>(
    "SELECT product_id::text, list_price::text FROM products WHERE org_id = $1 AND product_id = ANY($2::bigint[])",
    [orgId, productIds],
  );
  const prices = new Map(products.rows.map((product) => [product.product_id, product.list_price]));
  if (prices.size !== new Set(productIds).size || productIds.some((id) => !prices.has(id))) {
    throw new Error("CUSTOMER_OR_PRODUCT_UNAVAILABLE");
  }

  const order = await client.query<{ order_id: string }>(
    "INSERT INTO orders (org_id, customer_id, order_date) VALUES ($1, $2::bigint, $3::date) RETURNING order_id::text",
    [orgId, validated.customerId, orderDate],
  );
  const orderId = order.rows[0]?.order_id;
  if (!orderId) throw new Error("ORDER_CREATE_FAILED");

  let totalCents = 0n;
  for (const [index, item] of validated.items.entries()) {
    const price = prices.get(item.productId);
    if (!price) throw new Error("CUSTOMER_OR_PRODUCT_UNAVAILABLE");
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, $2::integer, $3, $4::bigint, $5, $6::numeric)",
      [orgId, orderId, index + 1, item.productId, item.quantity, price],
    );
    const [whole, fraction = ""] = price.split(".");
    const priceCents = BigInt(whole ?? "0") * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
    totalCents += priceCents * BigInt(item.quantity);
  }
  const total = `${totalCents / 100n}.${(totalCents % 100n).toString().padStart(2, "0")}`;
  // The outbox rows are written in this same transaction, so an order and its
  // events commit or roll back together; publishing happens after the commit.
  const eventIds = await recordOrderCreated(
    client,
    { orgId, actorUserId: emission.actorUserId, source: emission.source },
    {
      orderId,
      orderDate,
      lineCount: validated.items.length,
      total,
      customerId: validated.customerId,
      customerName,
    },
  );
  // The display name travels with the order only so the outbox event can carry
  // it; tool output keeps the same four fields it always had.
  return { orderId, orderDate, lineCount: validated.items.length, total, customerName, eventIds };
}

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
    GROUP BY 1 ORDER BY 1 LIMIT 100`,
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
  // "returning" is a reserved word in Postgres, so the subquery needs another alias.
  repeat_customers: `SELECT count(*)::bigint AS repeat_customers FROM (
    SELECT customer_id FROM orders WHERE org_id = $1 AND order_date >= $2 AND order_date < $3
    GROUP BY customer_id HAVING count(*) > 1
  ) AS repeat_buyers`,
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
    ) AS repeat_buyers`,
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
  return runBusinessQuestion(client, orgId, question, `${year}-01-01`, `${year + 1}-01-01`);
}

async function runBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  fromDate: string,
  toDate: string,
) {
  const result = await client.query(queryByQuestion[question], [orgId, fromDate, toDate]);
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
