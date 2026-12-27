import { describe, expect, it } from "vitest";
import {
  DEAD_LETTER_ROW_REASON,
  ImportValidationError,
  MAX_CSV_CHARS,
  MAX_FAILURES_SHOWN,
  applyImportBatch,
  buildImportMessages,
  bulkImportOrdersInputSchema,
  createImportRecord,
  failDeadLetterBatch,
  getImportStatus,
  getImportStatusInputSchema,
  importBatchMessageSchema,
  parseOrdersCsv,
  refuseImportRecord,
  validateImportRow,
  type ImportBatchMessage,
  type ImportRowInput,
} from "../src/imports";
import {
  createFakeImportDatabase,
  seedCustomer,
  seedImport,
  seedProduct,
} from "./import-fake-db";

const importId = "11111111-1111-4111-8111-111111111111";
const otherImportId = "22222222-2222-4222-8222-222222222222";
const tenant = { orgId: "company-a", userId: "user-a", requestId: "request-1" };

function row(rowNumber: number, overrides: Partial<ImportRowInput["fields"]> = {}): ImportRowInput {
  return {
    rowNumber,
    fields: {
      orderDate: "2026-01-10",
      customerEmail: "jane@example.test",
      productSku: "P-101",
      quantity: "2",
      ...overrides,
    },
  };
}

function messageFor(rows: ImportRowInput[], overrides: Partial<ImportBatchMessage> = {}): ImportBatchMessage {
  return { importId, batchNumber: 1, rows, tenant, ...overrides };
}

describe("CSV order import parsing", () => {
  it("accepts a BOM, CRLF line endings, blank lines, reordered columns, and quoted values", () => {
    const csv = [
      "\uFEFFquantity,product_sku,customer_email,order_date",
      '2,P-101,"jane@example.test",2026-01-10',
      "",
      "1,P-102, bob@example.test ,2026-01-11",
      "",
    ].join("\r\n");

    expect(parseOrdersCsv(csv).rows).toEqual([
      {
        rowNumber: 1,
        fields: { orderDate: "2026-01-10", customerEmail: "jane@example.test", productSku: "P-101", quantity: "2" },
      },
      {
        rowNumber: 2,
        fields: { orderDate: "2026-01-11", customerEmail: "bob@example.test", productSku: "P-102", quantity: "1" },
      },
    ]);
  });

  it("reads commas, doubled quotes and newlines inside quoted fields", () => {
    const csv = 'order_date,customer_email,product_sku,quantity\n2026-01-10,"Doe, ""Jane"" <jane@example.test>",P-101,1\n';
    const [parsed] = parseOrdersCsv(csv).rows;
    expect(parsed?.fields.customerEmail).toBe('Doe, "Jane" <jane@example.test>');

    const multiline = 'order_date,customer_email,product_sku,quantity\n2026-01-10,"jane@example.test",P-101,1\n2026-01-11,"line\nbreak@example.test",P-102,1\n';
    const rows = parseOrdersCsv(multiline).rows;
    expect(rows).toHaveLength(2);
    expect(rows[1]?.fields.customerEmail).toBe("line\nbreak@example.test");
  });

  it("refuses a wrong, duplicate or missing header", () => {
    for (const header of [
      "order_date,customer_email,product_sku",
      "order_date,customer_email,product_sku,quantity,extra",
      "order_date,customer_email,product_sku,order_date",
      "",
    ]) {
      expect(() => parseOrdersCsv(`${header}\n2026-01-10,jane@example.test,P-101,1\n`)).toThrow(ImportValidationError);
    }
    expect(() => parseOrdersCsv("order_date,customer_email,product_sku,quantity\n")).toThrow(/header but no data rows/);
    expect(() => parseOrdersCsv("   ")).toThrow(/CSV is empty/);
  });

  it("enforces the character and row limits", () => {
    expect(() => parseOrdersCsv("x".repeat(MAX_CSV_CHARS + 1))).toThrow(/100,000 characters/);
    const tooMany = ["order_date,customer_email,product_sku,quantity"]
      .concat(Array.from({ length: 1_001 }, () => "2026-01-10,jane@example.test,P-101,1"))
      .join("\n");
    expect(() => parseOrdersCsv(tooMany)).toThrow(/1,001 data rows; the limit is 1,000/);
  });

  it("keeps good rows and flags rows with the wrong column count or an oversized value", () => {
    const csv = [
      "order_date,customer_email,product_sku,quantity",
      "2026-01-10,jane@example.test,P-101,2",
      "2026-01-11,jane@example.test",
      `2026-01-12,${"a".repeat(450)}@example.test,P-102,1`,
    ].join("\n");
    const rows = parseOrdersCsv(csv).rows;
    expect(rows).toHaveLength(3);
    expect(rows[0]?.error).toBeUndefined();
    expect(rows[1]?.error).toMatch(/Expected 4 columns/);
    expect(rows[2]?.error).toMatch(/customer_email is too long/);
    expect(rows[2]?.fields.customerEmail).toHaveLength(400);
    expect(importBatchMessageSchema.safeParse(messageFor(rows)).success).toBe(true);
  });

  it("refuses broken quoting and null characters", () => {
    expect(() => parseOrdersCsv('order_date,customer_email,product_sku,quantity\n2026-01-10,"jane@example.test,P-101,1\n')).toThrow(/never closed/);
    expect(() => parseOrdersCsv('order_date,customer_email,product_sku,quantity\n2026-01-10,"jane@example.test"x,P-101,1\n')).toThrow(/after a closing quote/);
    expect(() => parseOrdersCsv('order_date,customer_email,product_sku,quantity\n2026-01-10,ja"ne@example.test,P-101,1\n')).toThrow(/quote inside an unquoted field/);
    expect(() => parseOrdersCsv("order_date,customer_email,product_sku,quantity\n2026-01-10,jane@example.test,P-101,1\u0000\n")).toThrow(/null character/);
  });
});

describe("import row validation", () => {
  it("normalizes valid values and lowercases the customer email", () => {
    expect(validateImportRow({
      orderDate: " 2026-01-10 ",
      customerEmail: " Jane@Example.TEST ",
      productSku: " P-101 ",
      quantity: " 25 ",
    })).toEqual({
      ok: true,
      row: { orderDate: "2026-01-10", customerEmail: "jane@example.test", productSku: "P-101", quantity: 25 },
    });
  });

  it("explains each invalid field with a reason the user can act on", () => {
    const cases: Array<[Partial<ImportRowInput["fields"]>, RegExp]> = [
      [{ orderDate: "2026-02-30" }, /order_date must be a real date/],
      [{ orderDate: "10/01/2026" }, /order_date must be a real date/],
      [{ orderDate: "" }, /order_date is required/],
      [{ customerEmail: "not-an-email" }, /customer_email must be a valid email/],
      [{ customerEmail: "" }, /customer_email is required/],
      [{ productSku: "" }, /product_sku is required/],
      [{ productSku: "S".repeat(101) }, /product_sku is too long/],
      [{ quantity: "0" }, /quantity must be a whole number from 1 to 10000/],
      [{ quantity: "10001" }, /quantity must be a whole number from 1 to 10000/],
      [{ quantity: "2.5" }, /quantity must be a whole number from 1 to 10000/],
      [{ quantity: "-1" }, /quantity must be a whole number from 1 to 10000/],
      [{ quantity: "" }, /quantity is required/],
    ];
    for (const [overrides, expected] of cases) {
      const result = validateImportRow(row(1, overrides).fields);
      expect(result.ok, JSON.stringify(overrides)).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(expected);
    }

    const multiple = validateImportRow({ orderDate: "bad", customerEmail: "bad", productSku: "P-101", quantity: "0" });
    expect(multiple.ok).toBe(false);
    if (!multiple.ok) {
      expect(multiple.reason).toMatch(/order_date/);
      expect(multiple.reason).toMatch(/customer_email/);
      expect(multiple.reason).toMatch(/quantity/);
    }
  });
});

describe("import messages and tool inputs", () => {
  it("splits rows into batches of 50 and keeps row numbers and the tenant envelope", () => {
    const rows = Array.from({ length: 120 }, (_, index) => row(index + 1));
    const messages = buildImportMessages({ importId, rows, tenant });
    expect(messages.map((message) => message.rows.length)).toEqual([50, 50, 20]);
    expect(messages.map((message) => message.batchNumber)).toEqual([1, 2, 3]);
    expect(messages.flatMap((message) => message.rows.map((entry) => entry.rowNumber))).toEqual(
      Array.from({ length: 120 }, (_, index) => index + 1),
    );
    for (const message of messages) {
      expect(message.tenant).toEqual(tenant);
      expect(importBatchMessageSchema.safeParse(message).success).toBe(true);
    }
  });

  it("rejects malformed queue messages before they touch the database", () => {
    expect(importBatchMessageSchema.safeParse({ ...messageFor([row(1)]), tenant: undefined }).success).toBe(false);
    expect(importBatchMessageSchema.safeParse({ ...messageFor([row(1)]), importId: "not-a-uuid" }).success).toBe(false);
    expect(importBatchMessageSchema.safeParse({ ...messageFor([row(1)]), extra: true }).success).toBe(false);
    expect(importBatchMessageSchema.safeParse(messageFor(Array.from({ length: 51 }, (_, index) => row(index + 1)))).success).toBe(false);
    const badField = messageFor([row(1)]);
    expect(importBatchMessageSchema.safeParse({
      ...badField,
      rows: [{ ...badField.rows[0], fields: { ...badField.rows[0]!.fields, orgId: "company-b" } }],
    }).success).toBe(false);
  });

  it("checks the CSV character limit and the import ID format in the tool schemas", () => {
    const tooLong = bulkImportOrdersInputSchema.safeParse({ csv: "a".repeat(MAX_CSV_CHARS + 1) });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error?.issues[0]?.message).toMatch(/100,000 characters/);
    expect(bulkImportOrdersInputSchema.safeParse({ csv: "" }).success).toBe(false);
    expect(bulkImportOrdersInputSchema.safeParse({
      csv: "order_date,customer_email,product_sku,quantity\n2026-01-10,jane@example.test,P-101,1\n",
    }).success).toBe(true);
    expect(getImportStatusInputSchema.safeParse({ importId }).success).toBe(true);
    expect(getImportStatusInputSchema.safeParse({ importId: "123" }).success).toBe(false);
    expect(getImportStatusInputSchema.safeParse({ importId, orgId: "company-b" }).success).toBe(false);
  });
});

describe("idempotent import batches", () => {
  function setup(totalRows = 3) {
    const fake = createFakeImportDatabase();
    seedImport(fake.state, { orgId: "company-a", importId, createdBy: "user-a", totalRows });
    seedCustomer(fake.state, "company-a", "jane@example.test", "41");
    seedProduct(fake.state, "company-a", "P-101", "71", "12.50");
    seedCustomer(fake.state, "company-b", "other@example.test", "42");
    seedProduct(fake.state, "company-b", "P-101", "72", "999.00");
    return fake;
  }

  it("imports good rows and records failed rows with reasons in one tenant transaction", async () => {
    const fake = setup(4);
    const message = messageFor([
      row(1),
      row(2, { customerEmail: "not-an-email" }),
      row(3, { customerEmail: "missing@example.test", productSku: "NOPE-1" }),
      row(4, { customerEmail: "other@example.test" }),
    ]);

    const result = await applyImportBatch(fake.client, "company-a", message);
    expect(result).toMatchObject({ outcome: "processed", status: "completed", rowsDone: 1, rowsFailed: 3, totalRows: 4 });

    const orders = [...fake.state.orders.values()];
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ orgId: "company-a", importId, rowNumber: 1, customerId: "41", orderDate: "2026-01-10", quantity: 2, unitPrice: "12.50" });
    expect(fake.state.rows.get(`company-a:${importId}:1`)).toMatchObject({ status: "done", orderId: orders[0]?.orderId, reason: null });
    expect(fake.state.rows.get(`company-a:${importId}:2`)?.reason).toMatch(/customer_email must be a valid email/);
    expect(fake.state.rows.get(`company-a:${importId}:3`)?.reason).toMatch(/Customer email missing@example.test/);
    expect(fake.state.rows.get(`company-a:${importId}:3`)?.reason).toMatch(/Product SKU NOPE-1/);
    // The email exists only in company-b, so row 4 fails in company-a.
    expect(fake.state.rows.get(`company-a:${importId}:4`)?.reason).toMatch(/Customer email other@example.test/);
    expect(fake.state.imports.get(`company-a:${importId}`)?.status).toBe("completed");
  });

  it("delivers the same batch twice without creating a second order or changing failed rows", async () => {
    const fake = setup(2);
    const message = messageFor([
      row(1),
      row(2, { productSku: "MISSING" }),
    ]);

    await applyImportBatch(fake.client, "company-a", message);
    const orderIds = [...fake.state.orders.values()].map((order) => order.orderId);
    const rowSnapshot = JSON.stringify([...fake.state.rows.entries()]);

    const replay = await applyImportBatch(fake.client, "company-a", message);
    expect(replay).toMatchObject({ outcome: "closed", status: "completed", rowsDone: 0, rowsFailed: 0 });
    expect([...fake.state.orders.values()].map((order) => order.orderId)).toEqual(orderIds);
    expect(JSON.stringify([...fake.state.rows.entries()])).toBe(rowSnapshot);

    // Even if the product now exists, a recorded failed row is not retried in place.
    seedProduct(fake.state, "company-a", "MISSING", "79", "5.00");
    await applyImportBatch(fake.client, "company-a", message);
    expect(fake.state.orders.size).toBe(1);
    expect(fake.state.rows.get(`company-a:${importId}:2`)?.status).toBe("failed");
  });

  it("moves an import from queued to processing to completed across batches", async () => {
    const fake = setup(2);
    const first = await applyImportBatch(fake.client, "company-a", messageFor([row(1)], { batchNumber: 1 }));
    expect(first).toMatchObject({ outcome: "processed", status: "processing", rowsDone: 1, rowsFailed: 0 });
    expect(fake.state.imports.get(`company-a:${importId}`)?.status).toBe("processing");

    const second = await applyImportBatch(fake.client, "company-a", messageFor([row(2)], { batchNumber: 2 }));
    expect(second).toMatchObject({ outcome: "processed", status: "completed", rowsDone: 2, rowsFailed: 0 });
    expect(fake.state.orders.size).toBe(2);
  });

  it("refuses to write for a missing import, another user, or an already closed import", async () => {
    const fake = setup(2);
    const missing = await applyImportBatch(fake.client, "company-a", messageFor([row(1)], { importId: otherImportId }));
    expect(missing.outcome).toBe("missing");

    const wrongUser = await applyImportBatch(fake.client, "company-a", messageFor([row(1)], { tenant: { ...tenant, userId: "user-b" } }));
    expect(wrongUser.outcome).toBe("not_owner");

    seedImport(fake.state, { orgId: "company-a", importId: otherImportId, createdBy: "user-a", totalRows: 1, status: "refused" });
    const closed = await applyImportBatch(fake.client, "company-a", messageFor([row(1)], { importId: otherImportId }));
    expect(closed.outcome).toBe("closed");
    expect(fake.state.orders.size).toBe(0);
  });

  it("creates an import record and refuses it once, keeping the first reason", async () => {
    const fake = createFakeImportDatabase();
    await createImportRecord(fake.client, "company-a", { importId, createdBy: "user-a", totalRows: 3 });
    expect(fake.state.imports.get(`company-a:${importId}`)).toMatchObject({ status: "queued", totalRows: 3, refusalReason: null });

    expect(await refuseImportRecord(fake.client, "company-a", importId, "user-a", "Not allowed any more.")).toBe(true);
    expect(await refuseImportRecord(fake.client, "company-a", importId, "user-a", "Second reason.")).toBe(false);
    expect(fake.state.imports.get(`company-a:${importId}`)).toMatchObject({
      status: "refused",
      refusalReason: "Not allowed any more.",
    });
    // Another company cannot refuse company-a's import.
    seedImport(fake.state, { orgId: "company-b", importId: otherImportId, createdBy: "user-a", totalRows: 1 });
    expect(await refuseImportRecord(fake.client, "company-b", importId, "user-a", "Wrong company.")).toBe(false);
  });

  it("marks every row of a dead-lettered batch failed and leaves finished imports alone", async () => {
    const fake = setup(2);
    await applyImportBatch(fake.client, "company-a", messageFor([row(1)], { batchNumber: 1 }));
    const deadLettered = messageFor([row(2)], { batchNumber: 2 });

    const result = await failDeadLetterBatch(fake.client, "company-a", deadLettered);
    expect(result).toMatchObject({ outcome: "processed", status: "completed", rowsDone: 1, rowsFailed: 1 });
    expect(fake.state.rows.get(`company-a:${importId}:2`)).toMatchObject({
      status: "failed",
      reason: DEAD_LETTER_ROW_REASON,
    });
    expect(fake.state.rows.get(`company-a:${importId}:1`)?.status).toBe("done");
    expect(fake.state.orders.size).toBe(1);

    // A duplicate dead-letter delivery changes nothing.
    await failDeadLetterBatch(fake.client, "company-a", deadLettered);
    expect(fake.state.rows.get(`company-a:${importId}:2`)?.reason).toBe(DEAD_LETTER_ROW_REASON);
    expect((await failDeadLetterBatch(fake.client, "company-a", deadLettered)).outcome).toBe("closed");
  });
});

describe("import status reporting", () => {
  it("reports counts, finished state, and up to ten failed rows with a summary", async () => {
    const fake = createFakeImportDatabase();
    seedImport(fake.state, { orgId: "company-a", importId, createdBy: "user-a", totalRows: 15 });
    seedCustomer(fake.state, "company-a", "jane@example.test", "41");
    seedProduct(fake.state, "company-a", "P-101", "71");
    const rows = Array.from({ length: 15 }, (_, index) => row(index + 1, index < 5 ? {} : { quantity: "0" }));
    await applyImportBatch(fake.client, "company-a", messageFor(rows));

    const status = await getImportStatus(fake.client, "company-a", "user-a", importId);
    expect(status).toMatchObject({
      importId,
      status: "completed",
      totalRows: 15,
      rowsDone: 5,
      rowsFailed: 10,
      rowsPending: 0,
      finished: true,
      refusalReason: null,
      failuresTruncated: false,
    });
    expect(status?.failures).toHaveLength(MAX_FAILURES_SHOWN);
    expect(status?.failures[0]).toEqual({ rowNumber: 6, reason: expect.stringMatching(/quantity/) });
    expect(status?.failureSummary).toMatch(/10 rows failed/);
    expect(status?.createdAt).toBe("2026-12-20T00:00:00.000Z");
  });

  it("truncates long failure lists, shows refusals, and hides another user's import", async () => {
    const fake = createFakeImportDatabase();
    seedImport(fake.state, { orgId: "company-a", importId, createdBy: "user-a", totalRows: 12 });
    const rows = Array.from({ length: 12 }, (_, index) => row(index + 1, { quantity: "0" }));
    await applyImportBatch(fake.client, "company-a", messageFor(rows));

    const truncated = await getImportStatus(fake.client, "company-a", "user-a", importId);
    expect(truncated).toMatchObject({ rowsFailed: 12, failuresTruncated: true, rowsDone: 0 });
    expect(truncated?.failures).toHaveLength(MAX_FAILURES_SHOWN);
    expect(truncated?.failureSummary).toMatch(/12 rows failed; showing the first 10/);

    await expect(getImportStatus(fake.client, "company-a", "user-b", importId)).resolves.toBeNull();
    await expect(getImportStatus(fake.client, "company-b", "user-a", importId)).resolves.toBeNull();

    seedImport(fake.state, { orgId: "company-a", importId: otherImportId, createdBy: "user-a", totalRows: 1, status: "refused" });
    const refused = await getImportStatus(fake.client, "company-a", "user-a", otherImportId);
    expect(refused).toMatchObject({
      status: "refused",
      finished: true,
      refusalReason: "Refused earlier.",
      rowsDone: 0,
      rowsFailed: 0,
      rowsPending: 1,
    });
  });
});
