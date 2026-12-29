import type { Client } from "pg";
import { z } from "zod";
import type { TenantEnvelope } from "./tenant";
import { recordOrderCreated } from "./events";
import { hasNoControlChars } from "./input-primitives";

export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 1_000;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_FAILURES_SHOWN = 10;
export const IMPORT_ALLOWED_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "member"]);

export const CSV_HEADER = ["order_date", "customer_email", "product_sku", "quantity"] as const;

export const importStatuses = ["queued", "processing", "completed", "refused"] as const;
export type ImportStatus = (typeof importStatuses)[number];

export type ImportRowFields = {
  orderDate: string;
  customerEmail: string;
  productSku: string;
  quantity: string;
};

export type ImportRowInput = {
  rowNumber: number;
  fields: ImportRowFields;
  /** Set by the CSV parser when a row cannot be mapped to the four columns. */
  error?: string;
};

export type ImportBatchMessage = {
  importId: string;
  batchNumber: number;
  rows: ImportRowInput[];
  tenant: TenantEnvelope;
};

export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

export const bulkImportOrdersInputSchema = z.object({
  csv: z.string()
    .min(1, "Paste the CSV text, starting with the header order_date,customer_email,product_sku,quantity.")
    .max(MAX_CSV_CHARS, "Keep the CSV to 100,000 characters or fewer (about 1,000 order rows); split a larger file into smaller imports.")
    .describe("The full CSV text, including its header row: order_date,customer_email,product_sku,quantity"),
}).strict();

export const getImportStatusInputSchema = z.object({
  importId: z.uuid().describe("The import ID returned by bulk_import_orders"),
}).strict();

const importRowFieldsSchema = z.object({
  orderDate: z.string().max(32),
  customerEmail: z.string().max(400),
  productSku: z.string().max(128),
  quantity: z.string().max(32),
}).strict();

export const importBatchMessageSchema = z.object({
  importId: z.uuid(),
  batchNumber: z.number().int().min(1).max(Math.ceil(MAX_IMPORT_ROWS / IMPORT_BATCH_SIZE)),
  rows: z.array(z.object({
    rowNumber: z.number().int().min(1).max(MAX_IMPORT_ROWS),
    fields: importRowFieldsSchema,
    error: z.string().max(500).optional(),
  }).strict()).min(1).max(IMPORT_BATCH_SIZE),
  tenant: z.object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  }).strict(),
}).strict();

export type ImportBatchMessageInput = z.input<typeof importBatchMessageSchema>;

export const importFailureSchema = z.object({
  rowNumber: z.number().int(),
  reason: z.string(),
});

export const importStatusSchema = z.object({
  importId: z.string(),
  status: z.enum(importStatuses),
  totalRows: z.number().int(),
  rowsDone: z.number().int(),
  rowsFailed: z.number().int(),
  rowsPending: z.number().int(),
  finished: z.boolean(),
  refusalReason: z.string().nullable(),
  failures: z.array(importFailureSchema),
  failuresTruncated: z.boolean(),
  failureSummary: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ImportStatusView = z.infer<typeof importStatusSchema>;

const fieldLimits: ReadonlyArray<{ column: (typeof CSV_HEADER)[number]; key: keyof ImportRowFields; limit: number }> = [
  { column: "order_date", key: "orderDate", limit: 32 },
  { column: "customer_email", key: "customerEmail", limit: 400 },
  { column: "product_sku", key: "productSku", limit: 128 },
  { column: "quantity", key: "quantity", limit: 32 },
];

function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let quoteClosed = false;
  let fieldStarted = false;
  let recordNumber = 1;

  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          inQuotes = false;
          quoteClosed = true;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (quoteClosed) {
      if (character === "," || character === "\n" || character === "\r") {
        record.push(field);
        field = "";
        fieldStarted = false;
        quoteClosed = false;
        if (character === ",") continue;
        if (character === "\r" && text[index + 1] === "\n") index++;
        records.push(record);
        record = [];
        recordNumber++;
        continue;
      }
      if (character === " " || character === "\t") continue;
      throw new ImportValidationError(`CSV record ${recordNumber} has text after a closing quote.`);
    }

    if (character === '"') {
      if (fieldStarted || field.length > 0) {
        throw new ImportValidationError(`CSV record ${recordNumber} has a quote inside an unquoted field.`);
      }
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (character === ",") {
      record.push(field);
      field = "";
      fieldStarted = false;
      continue;
    }
    if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      fieldStarted = false;
      recordNumber++;
      continue;
    }
    field += character;
    fieldStarted = true;
  }

  if (inQuotes) {
    throw new ImportValidationError(`CSV record ${recordNumber} has a quoted field that is never closed.`);
  }
  if (fieldStarted || field.length > 0 || record.length > 0 || quoteClosed) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * Parse and shape-check the CSV file. Header, size and row-count problems refuse
 * the whole import; a malformed data row is kept with an `error` so the
 * consumer can record that row as failed without dropping the good rows.
 */
export function parseOrdersCsv(csv: string): { rows: ImportRowInput[] } {
  const text = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  if (text.length > MAX_CSV_CHARS) {
    throw new ImportValidationError(
      `Keep the CSV to 100,000 characters or fewer (about 1,000 order rows); this file has ${text.length.toLocaleString("en-US")} characters.`,
    );
  }
  if (text.includes("\u0000")) {
    throw new ImportValidationError("The CSV contains a null character. Remove it and try again.");
  }

  const records = parseCsvRecords(text).filter(
    (record) => !(record.length === 1 && (record[0] ?? "").trim() === ""),
  );
  if (records.length === 0) {
    throw new ImportValidationError(`The CSV is empty. Add a header row: ${CSV_HEADER.join(",")}`);
  }

  const headerRecord = records[0]!;
  const header = headerRecord.map((value) => value.trim().toLowerCase());
  if (
    header.length !== CSV_HEADER.length
    || new Set(header).size !== header.length
    || !CSV_HEADER.every((column) => header.includes(column))
  ) {
    // Bound the echoed header so a crafted file cannot stuff 100 KB into an
    // error message, log line, or tool result.
    const shownHeader = headerRecord.slice(0, CSV_HEADER.length + 2)
      .map((cell) => (cell.length > 40 ? `${cell.slice(0, 40)}...` : cell))
      .join(",");
    const moreSuffix = headerRecord.length > CSV_HEADER.length + 2 ? ", ..." : "";
    throw new ImportValidationError(
      `The CSV header must be exactly: ${CSV_HEADER.join(",")}. Found: ${shownHeader || "(empty)"}${moreSuffix}.`,
    );
  }

  const columnIndex = new Map(header.map((column, index) => [column, index]));
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new ImportValidationError("The CSV has a header but no data rows.");
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `The CSV has ${dataRecords.length.toLocaleString("en-US")} data rows; the limit is 1,000 rows per import. Split it into smaller files.`,
    );
  }

  const rows = dataRecords.map((record, index): ImportRowInput => {
    const rowNumber = index + 1;
    if (record.length !== CSV_HEADER.length) {
      return {
        rowNumber,
        fields: { orderDate: "", customerEmail: "", productSku: "", quantity: "" },
        error: `Expected ${CSV_HEADER.length} columns (${CSV_HEADER.join(",")}) but found ${record.length}.`,
      };
    }
    const fields: ImportRowFields = {
      orderDate: (record[columnIndex.get("order_date")!] ?? "").trim(),
      customerEmail: (record[columnIndex.get("customer_email")!] ?? "").trim(),
      productSku: (record[columnIndex.get("product_sku")!] ?? "").trim(),
      quantity: (record[columnIndex.get("quantity")!] ?? "").trim(),
    };
    const oversized = fieldLimits.find(({ key, limit }) => fields[key].length > limit);
    if (oversized) {
      // Keep the message small for the queue while still reporting the row.
      return {
        rowNumber,
        fields: {
          orderDate: fields.orderDate.slice(0, 32),
          customerEmail: fields.customerEmail.slice(0, 400),
          productSku: fields.productSku.slice(0, 128),
          quantity: fields.quantity.slice(0, 32),
        },
        error: `${oversized.column} is too long (maximum ${oversized.limit} characters).`,
      };
    }
    return { rowNumber, fields };
  });

  return { rows };
}

export type ValidatedImportRow = {
  orderDate: string;
  customerEmail: string;
  productSku: string;
  quantity: number;
};

const emailSchema = z.email().max(320);
const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;

function isRealIsoDate(value: string): boolean {
  if (!isoDatePattern.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  if (year < 1900 || year > 2100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

export function validateImportRow(fields: ImportRowFields): { ok: true; row: ValidatedImportRow } | { ok: false; reason: string } {
  const issues: string[] = [];

  const orderDate = fields.orderDate.trim();
  if (!orderDate) issues.push("order_date is required.");
  else if (!isRealIsoDate(orderDate)) issues.push("order_date must be a real date in YYYY-MM-DD format.");

  const customerEmail = fields.customerEmail.trim().toLowerCase();
  if (!customerEmail) issues.push("customer_email is required.");
  else if (!hasNoControlChars(customerEmail)) issues.push("customer_email must not contain control characters.");
  else if (!emailSchema.safeParse(customerEmail).success) issues.push("customer_email must be a valid email address.");

  const productSku = fields.productSku.trim();
  if (!productSku) issues.push("product_sku is required.");
  else if (!hasNoControlChars(productSku)) issues.push("product_sku must not contain control characters.");
  else if (productSku.length > 100) issues.push("product_sku is too long.");

  const quantityText = fields.quantity.trim();
  let quantity = 0;
  if (!quantityText) {
    issues.push("quantity is required.");
  } else if (!/^\d+$/.test(quantityText)) {
    issues.push("quantity must be a whole number from 1 to 10000.");
  } else {
    quantity = Number(quantityText);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
      issues.push("quantity must be a whole number from 1 to 10000.");
    }
  }

  if (issues.length > 0) return { ok: false, reason: issues.join(" ").slice(0, 500) };
  return { ok: true, row: { orderDate, customerEmail, productSku, quantity } };
}

export function buildImportMessages(input: {
  importId: string;
  rows: ImportRowInput[];
  tenant: TenantEnvelope;
}): ImportBatchMessage[] {
  const messages: ImportBatchMessage[] = [];
  for (let start = 0; start < input.rows.length; start += IMPORT_BATCH_SIZE) {
    messages.push({
      importId: input.importId,
      batchNumber: messages.length + 1,
      rows: input.rows.slice(start, start + IMPORT_BATCH_SIZE),
      tenant: input.tenant,
    });
  }
  return messages;
}

function parseImportStatus(value: string): ImportStatus | null {
  return (importStatuses as readonly string[]).includes(value) ? (value as ImportStatus) : null;
}

function isoTimestamp(value: Date | string): string {
  return new Date(value instanceof Date ? value.getTime() : value).toISOString();
}

export async function createImportRecord(
  client: Client,
  orgId: string,
  input: { importId: string; createdBy: string; totalRows: number },
): Promise<void> {
  await client.query(
    `INSERT INTO public.imports (org_id, import_id, created_by, status, total_rows)
     VALUES ($1, $2::uuid, $3, 'queued', $4)`,
    [orgId, input.importId, input.createdBy, input.totalRows],
  );
}

export async function refuseImportRecord(
  client: Client,
  orgId: string,
  importId: string,
  createdBy: string,
  reason: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.imports
        SET status = 'refused', refusal_reason = $4, updated_at = now(), completed_at = now()
      WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3
        AND status IN ('queued', 'processing')
      RETURNING import_id::text`,
    [orgId, importId, createdBy, reason.slice(0, 500)],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

type LockedImportRow = {
  status: string;
  total_rows: number;
  created_by: string;
};

type ImportBatchResult = {
  outcome: "processed" | "missing" | "not_owner" | "closed";
  status: ImportStatus | null;
  rowsDone: number;
  rowsFailed: number;
  totalRows: number;
  /** Outbox rows written by this batch; publish them after the transaction commits. */
  eventIds: string[];
};

async function lockImport(
  client: Client,
  orgId: string,
  importId: string,
): Promise<LockedImportRow | null> {
  const result = await client.query<LockedImportRow>(
    `SELECT status, total_rows, created_by
       FROM public.imports
      WHERE org_id = $1 AND import_id = $2::uuid
      FOR UPDATE`,
    [orgId, importId],
  );
  return result.rows[0] ?? null;
}

async function refreshImportStatus(
  client: Client,
  orgId: string,
  importId: string,
  totalRows: number,
): Promise<{ status: ImportStatus; rowsDone: number; rowsFailed: number }> {
  const counts = await client.query<{ done: number; failed: number }>(
    `SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
            count(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM public.import_rows
      WHERE org_id = $1 AND import_id = $2::uuid`,
    [orgId, importId],
  );
  const rowsDone = Number(counts.rows[0]?.done ?? 0);
  const rowsFailed = Number(counts.rows[0]?.failed ?? 0);

  if (rowsDone + rowsFailed >= totalRows) {
    await client.query(
      `UPDATE public.imports
          SET status = 'completed', updated_at = now(), completed_at = now()
        WHERE org_id = $1 AND import_id = $2::uuid AND status IN ('queued', 'processing')`,
      [orgId, importId],
    );
    return { status: "completed", rowsDone, rowsFailed };
  }
  await client.query(
    `UPDATE public.imports
        SET status = 'processing', updated_at = now()
      WHERE org_id = $1 AND import_id = $2::uuid AND status IN ('queued', 'processing')`,
    [orgId, importId],
  );
  return { status: "processing", rowsDone, rowsFailed };
}

async function recordFailedRow(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason)
     VALUES ($1, $2::uuid, $3, 'failed', $4)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, rowNumber, reason.slice(0, 500)],
  );
}

type PreparedRow =
  | { rowNumber: number; valid: true; row: ValidatedImportRow }
  | { rowNumber: number; valid: false; reason: string };

type CustomerLookup = { customer_id: string; email: string; customer_name: string };
type ProductLookup = { product_id: string; product_sku: string; list_price: string };

/** One imported line's total as a two-decimal string, from the catalog price. */
function importedLineTotal(quantity: number, unitPrice: string): string {
  const [whole, fraction = ""] = unitPrice.split(".");
  const priceCents = BigInt(whole || "0") * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
  const totalCents = priceCents * BigInt(quantity);
  return `${totalCents / 100n}.${(totalCents % 100n).toString().padStart(2, "0")}`;
}

/**
 * Apply one queued batch inside a tenant transaction. Rows already recorded for
 * this import are skipped, and orders use (org_id, import_id, import_row_number)
 * as a natural key, so a redelivered message changes nothing.
 */
export async function applyImportBatch(
  client: Client,
  orgId: string,
  message: ImportBatchMessage,
): Promise<ImportBatchResult> {
  const locked = await lockImport(client, orgId, message.importId);
  if (!locked) return { outcome: "missing", status: null, rowsDone: 0, rowsFailed: 0, totalRows: 0, eventIds: [] };
  const currentStatus = parseImportStatus(locked.status);
  const totalRows = Number(locked.total_rows);
  if (locked.created_by !== message.tenant.userId) {
    return { outcome: "not_owner", status: currentStatus, rowsDone: 0, rowsFailed: 0, totalRows, eventIds: [] };
  }
  if (currentStatus === "refused" || currentStatus === "completed") {
    return { outcome: "closed", status: currentStatus, rowsDone: 0, rowsFailed: 0, totalRows, eventIds: [] };
  }

  if (currentStatus === "queued") {
    await client.query(
      "UPDATE public.imports SET status = 'processing', updated_at = now() WHERE org_id = $1 AND import_id = $2::uuid",
      [orgId, message.importId],
    );
  }

  const existingRows = await client.query<{ row_number: number; status: string }>(
    `SELECT row_number, status
       FROM public.import_rows
      WHERE org_id = $1 AND import_id = $2::uuid AND row_number = ANY($3::integer[])`,
    [orgId, message.importId, message.rows.map((row) => row.rowNumber)],
  );
  const recorded = new Set(existingRows.rows.map((row) => Number(row.row_number)));
  /** Outbox rows written by this batch, published only after it commits. */
  const eventIds: string[] = [];

  const prepared: PreparedRow[] = message.rows.map((row) => {
    if (row.error) return { rowNumber: row.rowNumber, valid: false, reason: row.error };
    const validated = validateImportRow(row.fields);
    return validated.ok
      ? { rowNumber: row.rowNumber, valid: true, row: validated.row }
      : { rowNumber: row.rowNumber, valid: false, reason: validated.reason };
  });

  const pendingRows = prepared.filter((row) => !recorded.has(row.rowNumber));
  const emails = [...new Set(pendingRows.flatMap((row) => (row.valid ? [row.row.customerEmail] : [])))];
  const skus = [...new Set(pendingRows.flatMap((row) => (row.valid ? [row.row.productSku] : [])))];

  const customerRows: CustomerLookup[] = emails.length === 0
    ? []
    : (await client.query<CustomerLookup>(
        `SELECT customer_id::text, lower(email) AS email, customer_name
           FROM public.customers
          WHERE org_id = $1 AND lower(email) = ANY($2::text[])`,
        [orgId, emails],
      )).rows;
  // The display name rides along only so the `order.created` payload can carry
  // it; no email or other customer detail leaves the database with the event.
  const customerByEmail = new Map(customerRows.map((row) => [row.email, { id: row.customer_id, name: row.customer_name }]));

  const productRows: ProductLookup[] = skus.length === 0
    ? []
    : (await client.query<ProductLookup>(
        `SELECT product_id::text, product_sku, list_price::text
           FROM public.products
          WHERE org_id = $1 AND product_sku = ANY($2::text[])`,
        [orgId, skus],
      )).rows;
  const productBySku = new Map(productRows.map((row) => [row.product_sku, row]));

  for (const row of pendingRows) {
    if (!row.valid) {
      await recordFailedRow(client, orgId, message.importId, row.rowNumber, row.reason);
      continue;
    }
    const customer = customerByEmail.get(row.row.customerEmail);
    const product = productBySku.get(row.row.productSku);
    const missing: string[] = [];
    if (!customer) missing.push(`Customer email ${row.row.customerEmail} was not found in this company.`);
    if (!product) missing.push(`Product SKU ${row.row.productSku} was not found in this company.`);
    if (missing.length > 0) {
      await recordFailedRow(client, orgId, message.importId, row.rowNumber, missing.join(" "));
      continue;
    }
    if (!customer || !product) continue;

    const inserted = await client.query<{ order_id: string }>(
      `INSERT INTO public.orders (org_id, customer_id, order_date, import_id, import_row_number)
       VALUES ($1, $2::bigint, $3::date, $4::uuid, $5)
       ON CONFLICT (org_id, import_id, import_row_number) WHERE import_id IS NOT NULL DO NOTHING
       RETURNING order_id::text`,
      [orgId, customer.id, row.row.orderDate, message.importId, row.rowNumber],
    );
    let orderId = inserted.rows[0]?.order_id;
    const createdNow = orderId !== undefined;
    if (orderId) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2::integer, 1, $3::bigint, $4, $5::numeric)`,
        [orgId, orderId, product.product_id, row.row.quantity, product.list_price],
      );
    } else {
      const existingOrder = await client.query<{ order_id: string }>(
        `SELECT order_id::text
           FROM public.orders
          WHERE org_id = $1 AND import_id = $2::uuid AND import_row_number = $3`,
        [orgId, message.importId, row.rowNumber],
      );
      orderId = existingOrder.rows[0]?.order_id;
      if (!orderId) throw new Error("An imported order could not be found after an idempotent insert.");
    }
    await client.query(
      `INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_id)
       VALUES ($1, $2::uuid, $3, 'done', $4::integer)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [orgId, message.importId, row.rowNumber, orderId],
    );

    // An order written here is committed with its events in one transaction,
    // exactly like create_order. A row whose order already existed was
    // published by the attempt that created it, so it emits nothing new.
    if (createdNow && orderId) {
      const written = await recordOrderCreated(client, {
        orgId,
        actorUserId: message.tenant.userId,
        source: "bulk_import",
      }, {
        orderId,
        orderDate: row.row.orderDate,
        lineCount: 1,
        total: importedLineTotal(row.row.quantity, product.list_price),
        customerId: customer.id,
        customerName: customer.name,
      });
      eventIds.push(...written);
    }
  }

  const refreshed = await refreshImportStatus(client, orgId, message.importId, totalRows);
  return { outcome: "processed", ...refreshed, totalRows, eventIds };
}

export const DEAD_LETTER_ROW_REASON =
  "This import batch failed after several attempts and was moved to the dead-letter queue; the row was not imported. Check it and import it again.";

/** Mark every not-yet-recorded row of a dead-lettered batch as failed. */
export async function failDeadLetterBatch(
  client: Client,
  orgId: string,
  message: ImportBatchMessage,
): Promise<ImportBatchResult> {
  const locked = await lockImport(client, orgId, message.importId);
  if (!locked) return { outcome: "missing", status: null, rowsDone: 0, rowsFailed: 0, totalRows: 0, eventIds: [] };
  const currentStatus = parseImportStatus(locked.status);
  const totalRows = Number(locked.total_rows);
  if (locked.created_by !== message.tenant.userId) {
    return { outcome: "not_owner", status: currentStatus, rowsDone: 0, rowsFailed: 0, totalRows, eventIds: [] };
  }
  if (currentStatus === "refused" || currentStatus === "completed") {
    return { outcome: "closed", status: currentStatus, rowsDone: 0, rowsFailed: 0, totalRows, eventIds: [] };
  }

  for (const row of message.rows) {
    await recordFailedRow(client, orgId, message.importId, row.rowNumber, DEAD_LETTER_ROW_REASON);
  }
  const refreshed = await refreshImportStatus(client, orgId, message.importId, totalRows);
  // A dead-lettered batch imported nothing, so it caused no events.
  return { outcome: "processed", ...refreshed, totalRows, eventIds: [] };
}

type ImportStatusRow = {
  import_id: string;
  status: string;
  total_rows: number;
  refusal_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export async function getImportStatus(
  client: Client,
  orgId: string,
  userId: string,
  importId: string,
): Promise<ImportStatusView | null> {
  const result = await client.query<ImportStatusRow>(
    `SELECT import_id::text, status, total_rows, refusal_reason, created_at, updated_at
       FROM public.imports
      WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3`,
    [orgId, importId, userId],
  );
  const row = result.rows[0];
  if (!row) return null;

  const counts = await client.query<{ done: number; failed: number }>(
    `SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
            count(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM public.import_rows
      WHERE org_id = $1 AND import_id = $2::uuid`,
    [orgId, importId],
  );
  const rowsDone = Number(counts.rows[0]?.done ?? 0);
  const rowsFailed = Number(counts.rows[0]?.failed ?? 0);

  const failureRows = rowsFailed === 0
    ? []
    : (await client.query<{ row_number: number; reason: string }>(
        `SELECT row_number, reason
           FROM public.import_rows
          WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
          ORDER BY row_number
          LIMIT $3`,
        [orgId, importId, MAX_FAILURES_SHOWN + 1],
      )).rows;
  const failuresTruncated = failureRows.length > MAX_FAILURES_SHOWN;
  const failures = failureRows.slice(0, MAX_FAILURES_SHOWN).map((failure) => ({
    rowNumber: Number(failure.row_number),
    reason: failure.reason,
  }));

  const totalRows = Number(row.total_rows);
  const status = parseImportStatus(row.status) ?? "processing";
  const finished = status === "completed" || status === "refused";
  const failureSummary = rowsFailed === 0
    ? "No rows failed."
    : failuresTruncated
      ? `${rowsFailed} rows failed; showing the first ${MAX_FAILURES_SHOWN} in row order. Fix them and start a new import for those rows.`
      : `${rowsFailed} row${rowsFailed === 1 ? "" : "s"} failed.`;

  return {
    importId: row.import_id,
    status,
    totalRows,
    rowsDone,
    rowsFailed,
    rowsPending: Math.max(0, totalRows - rowsDone - rowsFailed),
    finished,
    refusalReason: row.refusal_reason,
    failures,
    failuresTruncated,
    failureSummary,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}
