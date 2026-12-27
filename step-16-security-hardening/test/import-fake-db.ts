import type { Client } from "pg";
import { createFakeEventDatabase, createFakeEventState, type FakeEventState } from "./event-fake-db";

export type FakeImport = {
  orgId: string;
  importId: string;
  createdBy: string;
  status: "queued" | "processing" | "completed" | "refused";
  totalRows: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FakeImportRow = {
  rowNumber: number;
  status: "done" | "failed";
  orderId: string | null;
  reason: string | null;
};

export type FakeOrder = {
  orderId: string;
  orgId: string;
  importId: string;
  rowNumber: number;
  customerId: string;
  orderDate: string;
  quantity: number;
  unitPrice: string;
};

export type FakeImportState = {
  imports: Map<string, FakeImport>;
  rows: Map<string, FakeImportRow>;
  customers: Map<string, string>;
  customerNames: Map<string, string>;
  products: Map<string, { productId: string; listPrice: string }>;
  orders: Map<string, FakeOrder>;
  nextOrderId: number;
};

const importKey = (orgId: string, importId: string) => `${orgId}:${importId}`;
const rowKey = (orgId: string, importId: string, rowNumber: number) => `${orgId}:${importId}:${rowNumber}`;
const orderKey = (orgId: string, importId: string, rowNumber: number) => `${orgId}:${importId}:${rowNumber}`;

export function createFakeImportState(): FakeImportState {
  return {
    imports: new Map(),
    rows: new Map(),
    customers: new Map(),
    customerNames: new Map(),
    products: new Map(),
    orders: new Map(),
    nextOrderId: 9001,
  };
}

export function seedImport(
  state: FakeImportState,
  input: { orgId: string; importId: string; createdBy: string; totalRows: number; status?: FakeImport["status"] },
): void {
  state.imports.set(importKey(input.orgId, input.importId), {
    orgId: input.orgId,
    importId: input.importId,
    createdBy: input.createdBy,
    status: input.status ?? "queued",
    totalRows: input.totalRows,
    refusalReason: input.status === "refused" ? "Refused earlier." : null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
}

export function seedCustomer(
  state: FakeImportState,
  orgId: string,
  email: string,
  customerId: string,
  // The display name travels with the customer so an `order.created` event can
  // carry it; it is not used for matching.
  customerName = `Customer ${customerId}`,
): void {
  state.customers.set(`${orgId}:${email.toLowerCase()}`, customerId);
  state.customerNames.set(`${orgId}:${customerId}`, customerName);
}

export function seedProduct(
  state: FakeImportState,
  orgId: string,
  sku: string,
  productId: string,
  listPrice = "12.50",
): void {
  state.products.set(`${orgId}:${sku}`, { productId, listPrice });
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number };

/**
 * A tiny in-memory stand-in for the handful of queries in src/imports.ts. It
 * matches SQL by shape and keeps rows per company, so tests can prove
 * idempotency and tenant scoping without Postgres.
 */
export function createFakeImportDatabase(
  state: FakeImportState = createFakeImportState(),
  eventState: FakeEventState = createFakeEventState(),
) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  // Event tables share the transaction with an import batch, so the same fake
  // answers both: unknown queries fall through to the event database.
  const eventDatabase = createFakeEventDatabase(eventState, queries);

  async function query(sql: string, values: unknown[] = []): Promise<QueryResult> {
    queries.push({ sql, values });

    if (sql.includes("INSERT INTO public.imports")) {
      const [orgId, importId, createdBy, totalRows] = values as [string, string, string, number];
      const key = importKey(orgId, importId);
      if (state.imports.has(key)) throw new Error("Fake import database: duplicate import_id.");
      state.imports.set(key, {
        orgId,
        importId,
        createdBy,
        status: "queued",
        totalRows: Number(totalRows),
        refusalReason: null,
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM public.imports") && sql.includes("FOR UPDATE")) {
      const row = state.imports.get(importKey(String(values[0]), String(values[1])));
      return row
        ? { rows: [{ status: row.status, total_rows: row.totalRows, created_by: row.createdBy }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (sql.includes("SET status = 'refused'")) {
      const [orgId, importId, createdBy, reason] = values as [string, string, string, string];
      const row = state.imports.get(importKey(orgId, importId));
      if (!row || row.createdBy !== createdBy || !["queued", "processing"].includes(row.status)) {
        return { rows: [], rowCount: 0 };
      }
      row.status = "refused";
      row.refusalReason = reason;
      row.updatedAt = "2026-12-20T00:01:00.000Z";
      return { rows: [{ import_id: importId }], rowCount: 1 };
    }

    if (sql.includes("SELECT row_number, status") && sql.includes("FROM public.import_rows")) {
      const [orgId, importId, rowNumbers] = values as [string, string, number[]];
      const rows = rowNumbers
        .map((rowNumber) => {
          const row = state.rows.get(rowKey(orgId, importId, rowNumber));
          return row ? { row_number: row.rowNumber, status: row.status } : null;
        })
        .filter((row): row is { row_number: number; status: string } => row !== null);
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("lower(email) AS email")) {
      const [orgId, emails] = values as [string, string[]];
      const rows = emails.flatMap((email) => {
        const customerId = state.customers.get(`${orgId}:${email}`);
        if (!customerId) return [];
        const customerName = state.customerNames.get(`${orgId}:${customerId}`) ?? `Customer ${customerId}`;
        return [{ customer_id: customerId, email, customer_name: customerName }];
      });
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("list_price::text")) {
      const [orgId, skus] = values as [string, string[]];
      const rows = skus.flatMap((sku) => {
        const product = state.products.get(`${orgId}:${sku}`);
        return product ? [{ product_id: product.productId, product_sku: sku, list_price: product.listPrice }] : [];
      });
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO public.orders")) {
      const [orgId, customerId, orderDate, importId, rowNumber] = values as [string, string, string, string, number];
      const key = orderKey(orgId, importId, rowNumber);
      if (state.orders.has(key)) return { rows: [], rowCount: 0 };
      const orderId = String(state.nextOrderId++);
      state.orders.set(key, {
        orderId,
        orgId,
        importId,
        rowNumber,
        customerId,
        orderDate,
        quantity: 0,
        unitPrice: "0.00",
      });
      return { rows: [{ order_id: orderId }], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO public.order_items")) {
      const [orgId, orderId, , quantity, unitPrice] = values as [string, string, string, number, string];
      const order = [...state.orders.values()].find((entry) => entry.orgId === orgId && entry.orderId === orderId);
      if (!order) throw new Error("Fake database: order item for a missing order.");
      order.quantity = quantity;
      order.unitPrice = unitPrice;
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT order_id::text") && sql.includes("FROM public.orders")) {
      const [orgId, importId, rowNumber] = values as [string, string, number];
      const order = state.orders.get(orderKey(orgId, importId, rowNumber));
      return order ? { rows: [{ order_id: order.orderId }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (sql.includes("INSERT INTO public.import_rows")) {
      const orgId = String(values[0]);
      const importId = String(values[1]);
      const rowNumber = Number(values[2]);
      const key = rowKey(orgId, importId, rowNumber);
      if (state.rows.has(key)) return { rows: [], rowCount: 0 };
      if (sql.includes("'done'")) {
        state.rows.set(key, { rowNumber, status: "done", orderId: String(values[3]), reason: null });
      } else {
        state.rows.set(key, { rowNumber, status: "failed", orderId: null, reason: String(values[3]) });
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT count(*) FILTER (WHERE status = 'done')")) {
      const [orgId, importId] = values as [string, string];
      const rows = [...state.rows.entries()]
        .filter(([key]) => key.startsWith(`${orgId}:${importId}:`))
        .map(([, row]) => row);
      return {
        rows: [{
          done: rows.filter((row) => row.status === "done").length,
          failed: rows.filter((row) => row.status === "failed").length,
        }],
        rowCount: 1,
      };
    }

    if (sql.includes("SET status = 'completed'")) {
      const [orgId, importId] = values as [string, string];
      const row = state.imports.get(importKey(orgId, importId));
      if (!row || !["queued", "processing"].includes(row.status)) return { rows: [], rowCount: 0 };
      row.status = "completed";
      row.updatedAt = "2026-12-20T00:02:00.000Z";
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'processing'")) {
      const [orgId, importId] = values as [string, string];
      const row = state.imports.get(importKey(orgId, importId));
      if (!row || !["queued", "processing"].includes(row.status)) return { rows: [], rowCount: 0 };
      row.status = "processing";
      row.updatedAt = "2026-12-20T00:01:30.000Z";
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT import_id::text, status, total_rows, refusal_reason")) {
      const [orgId, importId, userId] = values as [string, string, string];
      const row = state.imports.get(importKey(orgId, importId));
      if (!row || row.createdBy !== userId) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          import_id: row.importId,
          status: row.status,
          total_rows: row.totalRows,
          refusal_reason: row.refusalReason,
          created_at: row.createdAt,
          updated_at: row.updatedAt,
        }],
        rowCount: 1,
      };
    }

    if (sql.includes("SELECT row_number, reason") && sql.includes("status = 'failed'")) {
      const [orgId, importId, limit] = values as [string, string, number];
      const rows = [...state.rows.entries()]
        .filter(([key, row]) => key.startsWith(`${orgId}:${importId}:`) && row.status === "failed")
        .map(([, row]) => row)
        .sort((left, right) => left.rowNumber - right.rowNumber)
        .slice(0, limit)
        .map((row) => ({ row_number: row.rowNumber, reason: row.reason }));
      return { rows, rowCount: rows.length };
    }

    // The month total the threshold check reads comes from this fake's own
    // orders, so an import that crosses the threshold is visible here.
    if (sql.includes("coalesce(sum(i.quantity * i.unit_price)")) {
      const [orgId, from, to] = values as [string, string, string];
      const total = [...state.orders.values()]
        .filter((order) => order.orgId === orgId && order.orderDate >= from && order.orderDate < to)
        .reduce((sum, order) => sum + Number(order.unitPrice) * order.quantity, 0);
      return { rows: [{ total: total.toFixed(2) }], rowCount: 1 };
    }

    // Everything else (the event outbox, subscriptions, deliveries, the
    // threshold mark and company settings) is answered by the event database,
    // because one transaction writes both kinds of row.
    return eventDatabase.query(sql, values);
  }

  return { client: { query } as unknown as Client, state, queries };
}
