import { safeLogError } from "./redaction";
import type { Client } from "pg";
import { z } from "zod";
import { businessDateSchema } from "./input-primitives";
import {
  createTenantEnvelope,
  lookupMemberRole,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { withTenantDatabase } from "./tenant-db";

export const REPORT_PAGE_SIZE = 100;
export const MAX_REPORT_PAGES = 1_000;
export const MAX_REPORT_MONTHS = 24;
export const SALES_REPORT_APPROVAL_EVENT = "sales-report-approved";
export const SALES_REPORT_APPROVAL_TIMEOUT = "7 days";
export const SALES_REPORT_CONFIRMATION_EVENT = "sales-report-confirmed";
export const SALES_REPORT_CONFIRMATION_TIMEOUT = "1 day";
export const REPORT_FAILURE_NEXT_ACTION = "Start a new sales report.";

export const reportStatuses = [
  "queued",
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type ReportStatus = (typeof reportStatuses)[number];

const terminalStatuses: ReadonlySet<ReportStatus> = new Set([
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
]);

function monthOrdinal(year: number, month: number): number {
  return year * 12 + (month - 1);
}

function parseMonthKey(value: string): { year: number; month: number } {
  const [yearText = "0", monthText = "0"] = value.split("-");
  return { year: Number(yearText), month: Number(monthText) };
}

export const startSalesReportInputSchema = z.object({
  year: z.number().int().min(2000).max(2100).default(2025)
    .describe("Calendar year to report on; defaults to 2025, which contains the sample sales"),
}).strict();

export const reportMonthSchema = z.string().regex(
  /^(?:20\d{2}|2100)-(0[1-9]|1[0-2])$/,
  "Use YYYY-MM between 2000-01 and 2100-12, for example 2025-01.",
);

export const generateSalesReportInputSchema = z.union([
  z.object({
    year: z.number().int().min(2000).max(2100).default(2025)
      .describe("Calendar year to report on; defaults to 2025, which contains the sample sales"),
  }).strict(),
  z.object({
    startMonth: reportMonthSchema.describe("First month of the report, as YYYY-MM"),
    endMonth: reportMonthSchema.describe("Last month of the report, as YYYY-MM, included in the report"),
  }).strict().refine((value) => {
    const start = parseMonthKey(value.startMonth);
    const end = parseMonthKey(value.endMonth);
    return monthOrdinal(start.year, start.month) <= monthOrdinal(end.year, end.month);
  }, { message: "endMonth must be on or after startMonth.", path: ["endMonth"] }).refine((value) => {
    const start = parseMonthKey(value.startMonth);
    const end = parseMonthKey(value.endMonth);
    return monthOrdinal(end.year, end.month) - monthOrdinal(start.year, start.month) + 1 <= MAX_REPORT_MONTHS;
  }, { message: `A sales report can cover at most ${MAX_REPORT_MONTHS} months.`, path: ["endMonth"] }),
]);

export type GenerateSalesReportInput = z.infer<typeof generateSalesReportInputSchema>;

export type ReportPeriod = {
  readonly year: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly monthCount: number;
};

/** Turn a single year or an inclusive YYYY-MM range into half-open report dates. */
export function resolveReportPeriod(input: GenerateSalesReportInput): ReportPeriod {
  if ("startMonth" in input) {
    const start = parseMonthKey(input.startMonth);
    const end = parseMonthKey(input.endMonth);
    const startOrdinal = monthOrdinal(start.year, start.month);
    const endOrdinal = monthOrdinal(end.year, end.month);
    if (endOrdinal < startOrdinal) throw new RangeError("endMonth must be on or after startMonth.");
    const monthCount = endOrdinal - startOrdinal + 1;
    if (monthCount > MAX_REPORT_MONTHS) {
      throw new RangeError(`A sales report can cover at most ${MAX_REPORT_MONTHS} months.`);
    }
    const endYear = end.month === 12 ? end.year + 1 : end.year;
    const endMonth = end.month === 12 ? 1 : end.month + 1;
    return {
      year: start.year,
      periodStart: `${input.startMonth}-01`,
      periodEnd: `${endYear}-${String(endMonth).padStart(2, "0")}-01`,
      monthCount,
    };
  }
  return {
    year: input.year,
    periodStart: `${input.year}-01-01`,
    periodEnd: `${input.year + 1}-01-01`,
    monthCount: 12,
  };
}

export function monthCountBetween(periodStart: string, periodEnd: string): number {
  const start = parseMonthKey(periodStart.slice(0, 7));
  const end = parseMonthKey(periodEnd.slice(0, 7));
  return monthOrdinal(end.year, end.month) - monthOrdinal(start.year, start.month);
}

export const getReportStatusInputSchema = z.object({
  runId: z.uuid().describe("The report run ID returned by start_sales_report"),
}).strict();

export const approveReportInputSchema = z.object({
  runId: z.uuid().describe("The report run ID returned by start_sales_report"),
}).strict();

export const startSalesReportOutputSchema = z.object({
  runId: z.uuid(),
  status: z.literal("queued"),
  year: z.number().int(),
});

export const approveReportOutputSchema = z.object({
  runId: z.uuid(),
  approvalSent: z.literal(true),
  message: z.string(),
});

export const approvalEventPayloadSchema = z.object({
  approverId: z.string().trim().min(1).max(200),
}).strict();

export type ApprovalEventPayload = z.infer<typeof approvalEventPayloadSchema>;

export const confirmationEventPayloadSchema = z.object({
  confirmedBy: z.string().trim().min(1).max(200),
  inputRequestId: z.string().trim().min(1).max(200),
  choice: z.enum(["accepted", "declined"]),
}).strict();

export type ConfirmationEventPayload = z.infer<typeof confirmationEventPayloadSchema>;

export const reportCursorSchema = z.object({
  orderDate: z.iso.date(),
  orderId: z.number().int().min(0),
}).strict();

export type ReportCursor = z.infer<typeof reportCursorSchema>;

export const salesReportWorkflowParamsSchema = z.object({
  tenant: z.object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  }).strict(),
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  periodStart: businessDateSchema.optional(),
  periodEnd: businessDateSchema.optional(),
}).strict().refine((value) => !value.periodStart || !value.periodEnd || value.periodEnd > value.periodStart, {
  message: "The report period end must be later than its start.",
  path: ["periodEnd"],
});

export type SalesReportWorkflowParams = {
  readonly tenant: TenantEnvelope;
  readonly reportId: string;
  readonly year: number;
  readonly periodStart?: string;
  readonly periodEnd?: string;
};

export const monthlyTotalSchema = z.object({
  period: z.string(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string(),
}).strict();
export type MonthlyTotal = z.infer<typeof monthlyTotalSchema>;

export const productTotalSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string(),
}).strict();
export type ProductTotal = z.infer<typeof productTotalSchema>;

export const customerTotalSchema = z.object({
  customerId: z.string(),
  name: z.string(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string(),
}).strict();
export type CustomerTotal = z.infer<typeof customerTotalSchema>;

export const reportSummarySchema = z.object({
  year: z.number().int(),
  totalRevenue: z.string(),
  orderCount: z.number().int(),
  unitCount: z.number().int(),
  topMonth: z.object({
    period: z.string(),
    revenue: z.string(),
  }).strict().nullable(),
  topProduct: z.object({
    productId: z.string(),
    sku: z.string(),
    name: z.string(),
    revenue: z.string(),
  }).strict().nullable(),
  topCustomer: z.object({
    customerId: z.string(),
    name: z.string(),
    revenue: z.string(),
  }).strict().nullable(),
}).strict();
export type SalesReportSummary = z.infer<typeof reportSummarySchema>;

export const reportProgressSchema = z.object({
  pagesRead: z.number().int(),
  ordersRead: z.number().int(),
}).strict();

export const reportConfirmationSchema = z.object({
  required: z.boolean(),
  inputRequestId: z.string().nullable(),
  expiresAt: z.string().nullable(),
  choice: z.enum(["accepted", "declined"]).nullable(),
  estimatedOrderCount: z.number().int().nullable(),
}).strict();

export const reportStatusViewSchema = z.object({
  runId: z.uuid(),
  status: z.enum(reportStatuses),
  workflowStatus: z.string(),
  currentStep: z.string(),
  year: z.number().int(),
  periodStart: z.string(),
  periodEnd: z.string(),
  monthCount: z.number().int(),
  progress: reportProgressSchema,
  confirmation: reportConfirmationSchema,
  summary: reportSummarySchema.nullable(),
  refusalReason: z.string().nullable(),
  cancelReason: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  error: z.object({
    step: z.string(),
    reason: z.string(),
    nextAction: z.string(),
  }).strict().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  approvedAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
}).strict();
export type ReportStatusView = z.infer<typeof reportStatusViewSchema>;

export type OrderPageResult = {
  pageNumber: number;
  orderCount: number;
  lineCount: number;
  hasMore: boolean;
  nextCursor: ReportCursor | null;
};

export type ReportRecord = {
  reportId: string;
  requestedBy: string;
  year: number;
  periodStart: string;
  periodEnd: string;
  monthCount: number;
  status: ReportStatus;
  currentStep: string;
  confirmationRequired: boolean;
  inputRequestId: string | null;
  inputRequestExpiresAt: string | null;
  confirmationChoice: "accepted" | "declined" | null;
  confirmationAnsweredBy: string | null;
  confirmationAnsweredAt: string | null;
  estimatedOrderCount: number | null;
  pagesRead: number;
  ordersRead: number;
  summary: SalesReportSummary | null;
  monthlyTotals: MonthlyTotal[];
  productTotals: ProductTotal[];
  customerTotals: CustomerTotal[];
  refusalReason: string | null;
  failureReason: string | null;
  cancelReason: string | null;
  cancelledAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type ReportRow = {
  report_id: string;
  requested_by: string;
  year: number | string;
  period_start: string;
  period_end: string;
  status: string;
  current_step: string;
  confirmation_required: boolean;
  input_request_id: string | null;
  input_request_expires_at: Date | string | null;
  confirmation_choice: string | null;
  confirmation_answered_by: string | null;
  confirmation_answered_at: Date | string | null;
  estimated_order_count: number | string | null;
  pages_read: number | string;
  orders_read: number | string;
  summary: unknown;
  monthly_totals: unknown;
  product_totals: unknown;
  customer_totals: unknown;
  refusal_reason: string | null;
  failure_reason: string | null;
  cancel_reason: string | null;
  cancelled_at: Date | string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const REPORT_COLUMNS = `report_id::text, requested_by, year,
  period_start::text AS period_start, period_end::text AS period_end,
  status, current_step, confirmation_required, input_request_id,
  input_request_expires_at, confirmation_choice, confirmation_answered_by,
  confirmation_answered_at, estimated_order_count, pages_read, orders_read,
  summary, monthly_totals, product_totals, customer_totals, refusal_reason,
  failure_reason, cancel_reason, cancelled_at, approved_by, approved_at,
  published_at, created_at, updated_at`;

function isReportStatus(value: string): value is ReportStatus {
  return (reportStatuses as readonly string[]).includes(value);
}

function isoTimestamp(value: Date | string): string {
  return new Date(value instanceof Date ? value.getTime() : value).toISOString();
}

function nullableTimestamp(value: Date | string | null): string | null {
  return value === null ? null : isoTimestamp(value);
}

function parseConfirmationChoice(value: string | null): "accepted" | "declined" | null {
  return value === "accepted" || value === "declined" ? value : null;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function normalizeReason(reason: string): string {
  const trimmed = reason.trim().slice(0, 500);
  return trimmed || "The report could not be completed.";
}

function parseReportRow(row: ReportRow): ReportRecord {
  if (!isReportStatus(row.status)) {
    throw new Error("The sales report has an unknown status.");
  }
  const summaryValue = parseJsonValue(row.summary);
  const parsedSummary = reportSummarySchema.safeParse(summaryValue);
  return {
    reportId: String(row.report_id),
    requestedBy: row.requested_by,
    year: Number(row.year),
    periodStart: row.period_start,
    periodEnd: row.period_end,
    monthCount: monthCountBetween(row.period_start, row.period_end),
    status: row.status,
    currentStep: row.current_step,
    confirmationRequired: row.confirmation_required,
    inputRequestId: row.input_request_id,
    inputRequestExpiresAt: nullableTimestamp(row.input_request_expires_at),
    confirmationChoice: parseConfirmationChoice(row.confirmation_choice),
    confirmationAnsweredBy: row.confirmation_answered_by,
    confirmationAnsweredAt: nullableTimestamp(row.confirmation_answered_at),
    estimatedOrderCount: row.estimated_order_count === null ? null : Number(row.estimated_order_count),
    pagesRead: Number(row.pages_read),
    ordersRead: Number(row.orders_read),
    summary: parsedSummary.success ? parsedSummary.data : null,
    monthlyTotals: monthlyTotalSchema.array().parse(parseJsonValue(row.monthly_totals) ?? []),
    productTotals: productTotalSchema.array().parse(parseJsonValue(row.product_totals) ?? []),
    customerTotals: customerTotalSchema.array().parse(parseJsonValue(row.customer_totals) ?? []),
    refusalReason: row.refusal_reason,
    failureReason: row.failure_reason,
    cancelReason: row.cancel_reason,
    cancelledAt: nullableTimestamp(row.cancelled_at),
    approvedBy: row.approved_by,
    approvedAt: nullableTimestamp(row.approved_at),
    publishedAt: nullableTimestamp(row.published_at),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

export type CreateReportResult = {
  createdAt: string;
  updatedAt: string;
};

export async function createReportRecord(
  client: Client,
  orgId: string,
  input: {
    reportId: string;
    requestedBy: string;
    year: number;
    periodStart: string;
    periodEnd: string;
  },
): Promise<CreateReportResult> {
  const result = await client.query<{ created_at: Date | string; updated_at: Date | string }>(
    `INSERT INTO public.sales_reports
       (org_id, report_id, requested_by, year, period_start, period_end, status, current_step)
     VALUES ($1, $2::uuid, $3, $4, $5::date, $6::date, 'queued', 'queued')
     RETURNING created_at, updated_at`,
    [orgId, input.reportId, input.requestedBy, input.year, input.periodStart, input.periodEnd],
  );
  const row = result.rows[0];
  const now = new Date().toISOString();
  return {
    createdAt: row ? isoTimestamp(row.created_at) : now,
    updatedAt: row ? isoTimestamp(row.updated_at) : now,
  };
}

export async function getReportRecord(
  client: Client,
  orgId: string,
  reportId: string,
  lock = false,
): Promise<ReportRecord | null> {
  const result = await client.query<ReportRow>(
    `SELECT ${REPORT_COLUMNS}
       FROM public.sales_reports
      WHERE org_id = $1 AND report_id = $2::uuid
      ${lock ? "FOR UPDATE" : ""}`,
    [orgId, reportId],
  );
  const row = result.rows[0];
  return row ? parseReportRow(row) : null;
}

export type PrepareReportResult =
  | { outcome: "ready"; year: number; fromDate: string; toDate: string; monthCount: number }
  | { outcome: "finished"; status: ReportStatus; summary: SalesReportSummary | null; refusalReason: string | null }
  | { outcome: "missing" };

/** Prepare a report run: verify its row, clear old staging rows, and mark it running. */
export async function prepareReport(
  client: Client,
  orgId: string,
  reportId: string,
  starterId: string,
): Promise<PrepareReportResult> {
  const record = await getReportRecord(client, orgId, reportId, true);
  if (!record || record.requestedBy !== starterId) return { outcome: "missing" };
  if (record.status !== "queued" && record.status !== "running") {
    return {
      outcome: "finished",
      status: record.status,
      summary: record.summary,
      refusalReason: record.refusalReason ?? record.cancelReason ?? record.failureReason,
    };
  }

  await client.query(
    "DELETE FROM public.sales_report_lines WHERE org_id = $1 AND report_id = $2::uuid",
    [orgId, reportId],
  );
  await client.query(
    `UPDATE public.sales_reports
        SET status = 'running', current_step = 'reading orders',
            failure_reason = NULL, refusal_reason = NULL,
            pages_read = 0, orders_read = 0, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status IN ('queued', 'running')`,
    [orgId, reportId],
  );
  return {
    outcome: "ready",
    year: record.year,
    fromDate: record.periodStart,
    toDate: record.periodEnd,
    monthCount: record.monthCount,
  };
}

export async function markReportFailed(
  client: Client,
  orgId: string,
  reportId: string,
  failedStep: string,
  reason: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.sales_reports
        SET status = 'failed', current_step = $3, failure_reason = $4, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid
        AND status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')
      RETURNING report_id::text`,
    [orgId, reportId, failedStep.slice(0, 200), normalizeReason(reason)],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export type RefuseReportResult = {
  status: ReportStatus;
  reason: string | null;
};

export async function refuseReport(
  client: Client,
  orgId: string,
  reportId: string,
  refusalReason: string,
): Promise<RefuseReportResult | null> {
  const record = await getReportRecord(client, orgId, reportId, true);
  if (!record) return null;
  if (record.status === "refused") {
    return { status: "refused", reason: record.refusalReason };
  }
  if (
    record.status !== "queued" &&
    record.status !== "running" &&
    record.status !== "awaiting_confirmation" &&
    record.status !== "awaiting_approval"
  ) {
    return { status: record.status, reason: record.refusalReason ?? record.failureReason };
  }
  const reason = normalizeReason(refusalReason);
  await client.query(
    `UPDATE public.sales_reports
        SET status = 'refused', current_step = 'refused',
            refusal_reason = $3, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid
        AND status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`,
    [orgId, reportId, reason],
  );
  return { status: "refused", reason };
}

export type ExpireReportResult = {
  status: ReportStatus;
  reason: string | null;
};

export async function expireReport(
  client: Client,
  orgId: string,
  reportId: string,
  reasonText: string,
): Promise<ExpireReportResult | null> {
  const record = await getReportRecord(client, orgId, reportId, true);
  if (!record) return null;
  if (record.status === "expired") {
    return { status: "expired", reason: record.refusalReason };
  }
  if (record.status !== "awaiting_approval" && record.status !== "awaiting_confirmation") {
    return { status: record.status, reason: record.refusalReason ?? record.failureReason };
  }
  const reason = normalizeReason(reasonText);
  const step = record.status === "awaiting_confirmation" ? "confirmation window expired" : "approval window expired";
  await client.query(
    `UPDATE public.sales_reports
        SET status = 'expired', current_step = $4,
            refusal_reason = $3, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status IN ('awaiting_approval', 'awaiting_confirmation')`,
    [orgId, reportId, reason, step],
  );
  return { status: "expired", reason };
}

export type PublishReportResult =
  | {
    status: "published";
    summary: SalesReportSummary | null;
    approvedBy: string;
    approvedAt: string;
    publishedAt: string;
  }
  | {
    status: Exclude<ReportStatus, "published">;
    summary: SalesReportSummary | null;
    reason: string | null;
  }
  | { status: "missing" };

export async function publishReport(
  client: Client,
  orgId: string,
  reportId: string,
  approverId: string,
): Promise<PublishReportResult> {
  const record = await getReportRecord(client, orgId, reportId, true);
  if (!record) return { status: "missing" };
  if (record.status === "published") {
    return {
      status: "published",
      summary: record.summary,
      approvedBy: record.approvedBy ?? approverId,
      approvedAt: record.approvedAt ?? record.publishedAt ?? record.updatedAt,
      publishedAt: record.publishedAt ?? record.updatedAt,
    };
  }
  if (record.status !== "awaiting_approval") {
    return {
      status: record.status,
      summary: record.summary,
      reason: record.refusalReason ?? record.failureReason,
    };
  }
  const updated = await client.query<{ approved_at: Date | string; published_at: Date | string }>(
    `UPDATE public.sales_reports
        SET status = 'published', current_step = 'published', approved_by = $3,
            approved_at = now(), published_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status = 'awaiting_approval'
      RETURNING approved_at, published_at`,
    [orgId, reportId, approverId],
  );
  const row = updated.rows[0];
  if (!row) throw new Error("The sales report could not be published.");
  return {
    status: "published",
    summary: record.summary,
    approvedBy: approverId,
    approvedAt: isoTimestamp(row.approved_at),
    publishedAt: isoTimestamp(row.published_at),
  };
}

type OrderPageRow = {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
};

type OrderLineRow = {
  order_id: string;
  line_number: number;
  product_id: string;
  product_sku: string;
  product_name: string;
  quantity: number;
  unit_price: string;
};

/** Read one keyset page of the report period's orders into temporary report staging rows. */
export async function readOrdersPage(
  client: Client,
  orgId: string,
  input: {
    reportId: string;
    year: number;
    pageNumber: number;
    cursor?: ReportCursor;
    fromDate?: string;
    toDate?: string;
  },
): Promise<OrderPageResult> {
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) {
    throw new RangeError("The report year must be between 2000 and 2100.");
  }
  if (!Number.isInteger(input.pageNumber) || input.pageNumber < 1 || input.pageNumber > MAX_REPORT_PAGES) {
    throw new RangeError("The report page number is outside the supported range.");
  }
  const fromDate = input.fromDate ?? `${input.year}-01-01`;
  const toDate = input.toDate ?? `${input.year + 1}-01-01`;
  const values: unknown[] = [orgId, fromDate, toDate];
  let cursorClause = "";
  if (input.cursor) {
    const cursor = reportCursorSchema.parse(input.cursor);
    values.push(cursor.orderDate, cursor.orderId);
    cursorClause = `AND (o.order_date, o.order_id) > ($${values.length - 1}::date, $${values.length}::integer)`;
  }
  values.push(REPORT_PAGE_SIZE + 1);
  const limitParam = values.length;

  const orderRows = await client.query<OrderPageRow>(
    `SELECT o.order_id::text AS order_id, o.order_date::text AS order_date,
            o.customer_id::text AS customer_id, c.customer_name
       FROM public.orders o
       JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
        ${cursorClause}
      ORDER BY o.order_date, o.order_id
      LIMIT $${limitParam}`,
    values,
  );
  const hasMore = orderRows.rows.length > REPORT_PAGE_SIZE;
  const pageOrders = orderRows.rows.slice(0, REPORT_PAGE_SIZE);
  const last = pageOrders.at(-1);
  const nextCursor = hasMore && last
    ? { orderDate: last.order_date, orderId: Number(last.order_id) }
    : null;

  await client.query(
    `DELETE FROM public.sales_report_lines
      WHERE org_id = $1 AND report_id = $2::uuid AND page_number = $3`,
    [orgId, input.reportId, input.pageNumber],
  );

  let lineCount = 0;
  if (pageOrders.length > 0) {
    const orderIds = pageOrders.map((order) => Number(order.order_id));
    const lineRows = await client.query<OrderLineRow>(
      `SELECT i.order_id::text AS order_id, i.line_number,
              i.product_id::text AS product_id, p.product_sku, p.product_name,
              i.quantity, i.unit_price::text AS unit_price
         FROM public.order_items i
         JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE i.org_id = $1 AND i.order_id = ANY($2::integer[])
        ORDER BY i.order_id, i.line_number`,
      [orgId, orderIds],
    );
    const ordersById = new Map(pageOrders.map((order) => [order.order_id, order]));
    for (const line of lineRows.rows) {
      const order = ordersById.get(String(line.order_id));
      if (!order) continue;
      await client.query(
        `INSERT INTO public.sales_report_lines
           (org_id, report_id, page_number, order_id, line_number, order_date,
            customer_id, customer_name, product_id, product_sku, product_name, quantity, unit_price)
         VALUES ($1, $2::uuid, $3, $4, $5, $6::date, $7::bigint, $8, $9::bigint, $10, $11, $12, $13::numeric)`,
        [
          orgId,
          input.reportId,
          input.pageNumber,
          Number(line.order_id),
          Number(line.line_number),
          order.order_date,
          order.customer_id,
          order.customer_name,
          String(line.product_id),
          line.product_sku,
          line.product_name,
          Number(line.quantity),
          String(line.unit_price),
        ],
      );
      lineCount += 1;
    }
  }

  await client.query(
    `UPDATE public.sales_reports
        SET current_step = $3, pages_read = $4, orders_read = orders_read + $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status = 'running'`,
    [orgId, input.reportId, `reading orders page ${input.pageNumber}`, input.pageNumber, pageOrders.length],
  );

  return {
    pageNumber: input.pageNumber,
    orderCount: pageOrders.length,
    lineCount,
    hasMore,
    nextCursor,
  };
}

export async function computeMonthlyTotals(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<number> {
  const result = await client.query<{
    period: string;
    orders: number | string;
    units: number | string;
    revenue: string | number;
  }>(
    `SELECT date_trunc('month', order_date)::date::text AS period,
            count(DISTINCT order_id)::int AS orders,
            coalesce(sum(quantity), 0) AS units,
            coalesce(sum(quantity * unit_price), 0)::numeric(12,2) AS revenue
       FROM public.sales_report_lines
      WHERE org_id = $1 AND report_id = $2::uuid
      GROUP BY 1
      ORDER BY 1`,
    [orgId, reportId],
  );
  const rows = result.rows.map((row) => monthlyTotalSchema.parse({
    period: String(row.period),
    orders: Number(row.orders),
    units: Number(row.units),
    revenue: String(row.revenue),
  }));
  await client.query(
    `UPDATE public.sales_reports
        SET monthly_totals = $3::jsonb, current_step = 'computing monthly totals', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid`,
    [orgId, reportId, JSON.stringify(rows)],
  );
  return rows.length;
}

export async function computeProductTotals(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<number> {
  const result = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    orders: number | string;
    units: number | string;
    revenue: string | number;
  }>(
    `SELECT product_id::text AS product_id, product_sku AS sku, product_name AS name,
            count(DISTINCT order_id)::int AS orders,
            coalesce(sum(quantity), 0) AS units,
            coalesce(sum(quantity * unit_price), 0)::numeric(12,2) AS revenue
       FROM public.sales_report_lines
      WHERE org_id = $1 AND report_id = $2::uuid
      GROUP BY product_id, product_sku, product_name
      ORDER BY revenue DESC, name, product_id
      LIMIT 100`,
    [orgId, reportId],
  );
  const rows = result.rows.map((row) => productTotalSchema.parse({
    productId: String(row.product_id),
    sku: String(row.sku),
    name: String(row.name),
    orders: Number(row.orders),
    units: Number(row.units),
    revenue: String(row.revenue),
  }));
  await client.query(
    `UPDATE public.sales_reports
        SET product_totals = $3::jsonb, current_step = 'computing product totals', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid`,
    [orgId, reportId, JSON.stringify(rows)],
  );
  return rows.length;
}

export async function computeCustomerTotals(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<number> {
  const result = await client.query<{
    customer_id: string;
    name: string;
    orders: number | string;
    units: number | string;
    revenue: string | number;
  }>(
    `SELECT customer_id::text AS customer_id, customer_name AS name,
            count(DISTINCT order_id)::int AS orders,
            coalesce(sum(quantity), 0) AS units,
            coalesce(sum(quantity * unit_price), 0)::numeric(12,2) AS revenue
       FROM public.sales_report_lines
      WHERE org_id = $1 AND report_id = $2::uuid
      GROUP BY customer_id, customer_name
      ORDER BY revenue DESC, name, customer_id
      LIMIT 100`,
    [orgId, reportId],
  );
  const rows = result.rows.map((row) => customerTotalSchema.parse({
    customerId: String(row.customer_id),
    name: String(row.name),
    orders: Number(row.orders),
    units: Number(row.units),
    revenue: String(row.revenue),
  }));
  await client.query(
    `UPDATE public.sales_reports
        SET customer_totals = $3::jsonb, current_step = 'computing customer totals', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid`,
    [orgId, reportId, JSON.stringify(rows)],
  );
  return rows.length;
}

function moneyToCents(value: string): bigint {
  const [wholePart = "0", fractionPart = ""] = value.split(".");
  const whole = wholePart || "0";
  const fraction = fractionPart.padEnd(2, "0").slice(0, 2) || "00";
  return BigInt(whole) * 100n + BigInt(fraction);
}

function centsToMoney(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction}`;
}

export function buildReportSummary(
  year: number,
  monthly: MonthlyTotal[],
  products: ProductTotal[],
  customers: CustomerTotal[],
): SalesReportSummary {
  let revenueCents = 0n;
  let orderCount = 0;
  let unitCount = 0;
  let topMonth: SalesReportSummary["topMonth"] = null;
  let topMonthCents = -1n;
  for (const month of monthly) {
    const monthCents = moneyToCents(month.revenue);
    revenueCents += monthCents;
    orderCount += month.orders;
    unitCount += month.units;
    if (monthCents > topMonthCents) {
      topMonthCents = monthCents;
      topMonth = { period: month.period, revenue: month.revenue };
    }
  }
  const topProduct = products[0]
    ? {
      productId: products[0].productId,
      sku: products[0].sku,
      name: products[0].name,
      revenue: products[0].revenue,
    }
    : null;
  const topCustomer = customers[0]
    ? {
      customerId: customers[0].customerId,
      name: customers[0].name,
      revenue: customers[0].revenue,
    }
    : null;
  return {
    year,
    totalRevenue: centsToMoney(revenueCents),
    orderCount,
    unitCount,
    topMonth,
    topProduct,
    topCustomer,
  };
}

/** Save the short summary, move the report to awaiting approval, and clear staging rows. */
export async function saveReportSummary(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<SalesReportSummary | null> {
  const record = await getReportRecord(client, orgId, reportId, true);
  if (!record) return null;
  if (record.status !== "running" && record.status !== "awaiting_approval") {
    return record.summary;
  }
  const summary = buildReportSummary(record.year, record.monthlyTotals, record.productTotals, record.customerTotals);
  await client.query(
    `UPDATE public.sales_reports
        SET summary = $3::jsonb, status = 'awaiting_approval',
            current_step = 'waiting for manager approval', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status IN ('running', 'awaiting_approval')`,
    [orgId, reportId, JSON.stringify(summary)],
  );
  await client.query(
    "DELETE FROM public.sales_report_lines WHERE org_id = $1 AND report_id = $2::uuid",
    [orgId, reportId],
  );
  return summary;
}

export type ReportWorkflowInstance = {
  sendEvent(options: { type: string; payload: unknown }): Promise<void>;
  status(): Promise<{ status: string; error?: { name: string; message: string } }>;
};

export type ReportWorkflowBinding = {
  create(options: { id?: string; params?: SalesReportWorkflowParams }): Promise<unknown>;
  get(id: string): Promise<ReportWorkflowInstance>;
};

export type ReportBindings = {
  AUTH_DB: D1Database;
  HYPERDRIVE: { connectionString: string };
  HYPERDRIVE_ENTERPRISE_STOCKROOM?: { connectionString: string };
  SALES_REPORT_WORKFLOW: ReportWorkflowBinding;
};

export type ReportToolDeps = {
  lookupRole: (database: D1Database, userId: string, orgId: string) => Promise<string | null>;
  withDatabase: <T>(
    tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBindingName">,
    bindings: ReportBindings,
    work: (client: Client) => Promise<T>,
  ) => Promise<T>;
};

export const defaultReportToolDeps: ReportToolDeps = {
  lookupRole: lookupMemberRole,
  withDatabase: (tenant, bindings, work) => withTenantDatabase(tenant, bindings, work),
};

export type StartReportOutcome =
  | { ok: true; runId: string; status: "queued"; year: number; periodStart: string; periodEnd: string; monthCount: number }
  | { ok: false; message: string };

/** Create the report row, then start its Workflow instance under the same ID. */
export async function startReportForTenant(
  tenant: TenantContext,
  year: number,
  bindings: ReportBindings,
  deps: ReportToolDeps = defaultReportToolDeps,
): Promise<StartReportOutcome> {
  const parsedYear = startSalesReportInputSchema.parse({ year });
  const period = resolveReportPeriod({ year: parsedYear.year });
  const reportId = crypto.randomUUID();
  const envelope = createTenantEnvelope(tenant, crypto.randomUUID());
  await deps.withDatabase(tenant, bindings, (client) =>
    createReportRecord(client, tenant.orgId, {
      reportId,
      requestedBy: tenant.userId,
      year: period.year,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
    }));

  try {
    await bindings.SALES_REPORT_WORKFLOW.create({
      id: reportId,
      params: {
        tenant: envelope,
        reportId,
        year: period.year,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
      },
    });
  } catch (error) {
    safeLogError("Sales report workflow could not be started.", error);
    await deps.withDatabase(tenant, bindings, (client) =>
      markReportFailed(
        client,
        tenant.orgId,
        reportId,
        "start_sales_report",
        "The report could not be queued. Start a new sales report.",
      )).catch(() => undefined);
    return { ok: false, message: "The sales report could not be started. Try again shortly." };
  }

  return {
    ok: true,
    runId: reportId,
    status: "queued",
    year: period.year,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    monthCount: period.monthCount,
  };
}

export type ApproveReportOutcome =
  | { ok: true; runId: string; message: string }
  | {
    ok: false;
    kind: "forbidden" | "not_found" | "invalid_state" | "send_failed";
    message: string;
  };

const notAwaitingMessages: Record<Exclude<ReportStatus, "awaiting_approval">, string> = {
  queued: "is still queued and is not ready for approval",
  running: "is still running and is not ready for approval",
  awaiting_confirmation: "is waiting for confirmation and is not ready for manager approval",
  published: "is already published",
  refused: "was refused and cannot be approved",
  expired: "expired and cannot be approved",
  failed: "failed and cannot be approved",
  cancelled: "was cancelled and cannot be approved",
};

export async function approveReportForTenant(
  tenant: TenantContext,
  runId: string,
  bindings: ReportBindings,
  deps: ReportToolDeps = defaultReportToolDeps,
): Promise<ApproveReportOutcome> {
  const role = await deps.lookupRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
  if (role !== "admin") {
    return {
      ok: false,
      kind: "forbidden",
      message: "Forbidden (403): only a company admin may approve a sales report.",
    };
  }

  const record = await deps.withDatabase(tenant, bindings, (client) =>
    getReportRecord(client, tenant.orgId, runId));
  if (!record) {
    return { ok: false, kind: "not_found", message: `Report ${runId} was not found for this company.` };
  }
  if (record.status !== "awaiting_approval") {
    return {
      ok: false,
      kind: "invalid_state",
      message: `Report ${runId} ${notAwaitingMessages[record.status]}.`,
    };
  }

  // Re-check admin membership immediately before the consequential send: the
  // user may have been removed or demoted since this call started.
  const currentRole = await deps.lookupRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
  if (currentRole !== "admin") {
    return {
      ok: false,
      kind: "forbidden",
      message: "Forbidden (403): only a company admin may approve a sales report.",
    };
  }

  try {
    const instance = await bindings.SALES_REPORT_WORKFLOW.get(runId);
    await instance.sendEvent({
      type: SALES_REPORT_APPROVAL_EVENT,
      payload: { approverId: tenant.userId } satisfies ApprovalEventPayload,
    });
  } catch (error) {
    safeLogError("Sales report approval event could not be sent.", error);
    return {
      ok: false,
      kind: "send_failed",
      message: "The approval could not be sent to the report workflow. Try again shortly.",
    };
  }

  return {
    ok: true,
    runId,
    message: `Approval sent for report ${runId}. The workflow will re-check authority and publish or refuse the report; call get_report_status to see the result.`,
  };
}

export function buildReportStatusView(record: ReportRecord, workflowStatus: string): ReportStatusView {
  let error: ReportStatusView["error"] = null;
  if (record.status === "failed") {
    error = {
      step: record.currentStep,
      reason: record.failureReason ?? "The report could not be completed.",
      nextAction: REPORT_FAILURE_NEXT_ACTION,
    };
  } else if (workflowStatus === "errored") {
    error = {
      step: record.currentStep,
      reason: "The report workflow stopped before finishing.",
      nextAction: REPORT_FAILURE_NEXT_ACTION,
    };
  } else if (workflowStatus === "terminated" && record.status !== "cancelled") {
    error = {
      step: record.currentStep,
      reason: "The report workflow was stopped before it finished.",
      nextAction: REPORT_FAILURE_NEXT_ACTION,
    };
  }
  return {
    runId: record.reportId,
    status: record.status,
    workflowStatus,
    currentStep: record.currentStep,
    year: record.year,
    periodStart: record.periodStart,
    periodEnd: record.periodEnd,
    monthCount: record.monthCount,
    progress: { pagesRead: record.pagesRead, ordersRead: record.ordersRead },
    confirmation: {
      required: record.confirmationRequired,
      inputRequestId: record.inputRequestId,
      expiresAt: record.inputRequestExpiresAt,
      choice: record.confirmationChoice,
      estimatedOrderCount: record.estimatedOrderCount,
    },
    summary: record.summary,
    refusalReason: record.refusalReason,
    cancelReason: record.cancelReason,
    cancelledAt: record.cancelledAt,
    error,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    approvedAt: record.approvedAt,
    publishedAt: record.publishedAt,
  };
}

export async function getReportStatusForTenant(
  tenant: TenantContext,
  runId: string,
  bindings: ReportBindings,
  deps: ReportToolDeps = defaultReportToolDeps,
): Promise<ReportStatusView | null> {
  const record = await deps.withDatabase(tenant, bindings, (client) =>
    getReportRecord(client, tenant.orgId, runId));
  if (!record) return null;

  let workflowStatus = "unknown";
  try {
    const instance = await bindings.SALES_REPORT_WORKFLOW.get(runId);
    const live = await instance.status();
    workflowStatus = live.status;
  } catch {
    // If the Workflow instance has expired or cannot be read, the Neon row
    // still holds the report's own status and timestamps.
    workflowStatus = "unknown";
  }
  return buildReportStatusView(record, workflowStatus);
}

export function formatReportStatusText(view: ReportStatusView): string {
  const period = view.monthCount === 12 && view.periodStart.endsWith("-01-01")
    ? `${view.year}`
    : `${view.periodStart} to ${view.periodEnd} (${view.monthCount} months)`;
  const lines = [
    `Sales report ${view.runId} for ${period}: ${view.status} (current step: ${view.currentStep}; workflow: ${view.workflowStatus}).`,
  ];
  if (view.progress.pagesRead > 0 || view.progress.ordersRead > 0) {
    lines.push(`Progress: ${view.progress.pagesRead} page(s) read, ${view.progress.ordersRead} order(s) read.`);
  }
  if (view.status === "awaiting_confirmation") {
    const estimate = view.confirmation.estimatedOrderCount === null ? "" : ` Estimated orders: ${view.confirmation.estimatedOrderCount}.`;
    lines.push(`The report is waiting for confirmation before reading orders.${estimate}`);
  }
  if (view.status === "awaiting_approval") {
    lines.push("The report is waiting for a company admin to approve it with approve_report.");
  }
  if (view.status === "published" && view.summary) {
    const summary = view.summary;
    lines.push(`Total revenue ${summary.totalRevenue} from ${summary.orderCount} order(s) and ${summary.unitCount} unit(s).`);
    lines.push(
      `Top month: ${summary.topMonth ? `${summary.topMonth.period} (${summary.topMonth.revenue})` : "none"}; `
      + `top product: ${summary.topProduct ? `${summary.topProduct.name} (${summary.topProduct.revenue})` : "none"}; `
      + `top customer: ${summary.topCustomer ? `${summary.topCustomer.name} (${summary.topCustomer.revenue})` : "none"}.`,
    );
  }
  if (view.cancelReason) lines.push(`Cancelled: ${view.cancelReason}`);
  if (view.refusalReason) lines.push(`Reason: ${view.refusalReason}`);
  if (view.error) {
    lines.push(`Error at ${view.error.step}: ${view.error.reason} Next action: ${view.error.nextAction}`);
  }
  if (view.status === "refused" || view.status === "expired") {
    lines.push(`Next action: ${REPORT_FAILURE_NEXT_ACTION}`);
  }
  if (view.status === "queued" || view.status === "running") {
    lines.push("The report is still in progress; call get_report_status again shortly.");
  }
  return lines.join("\n");
}

export function isTerminalReportStatus(status: ReportStatus): boolean {
  return terminalStatuses.has(status);
}

export type ReportTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export function mapReportToTaskStatus(record: ReportRecord, workflowStatus: string): { status: ReportTaskStatus; message: string } {
  if (record.status === "cancelled") return { status: "cancelled", message: record.cancelReason ?? "The report was cancelled." };
  if (record.status === "failed") return { status: "failed", message: record.failureReason ?? "The report could not be completed." };
  if (record.status === "awaiting_confirmation") {
    return { status: "input_required", message: "Confirmation is needed before reading orders." };
  }
  if (record.status === "published" || record.status === "refused" || record.status === "expired") {
    return { status: "completed", message: record.refusalReason ?? "The report is complete." };
  }
  if (workflowStatus === "errored" || workflowStatus === "terminated") {
    return { status: "failed", message: "The report workflow stopped before finishing." };
  }
  return { status: "working", message: `Current step: ${record.currentStep}.` };
}

export type StartGeneratedReportOutcome =
  | { ok: true; runId: string; status: "queued"; year: number; periodStart: string; periodEnd: string; monthCount: number }
  | { ok: false; message: string };

/** Create a task-backed report row, then start its Workflow instance under the same ID. */
export async function startGeneratedReportForTenant(
  tenant: TenantContext,
  input: GenerateSalesReportInput,
  bindings: ReportBindings,
  deps: ReportToolDeps = defaultReportToolDeps,
): Promise<StartGeneratedReportOutcome> {
  const parsed = generateSalesReportInputSchema.parse(input);
  const period = resolveReportPeriod(parsed);
  const reportId = crypto.randomUUID();
  const envelope = createTenantEnvelope(tenant, crypto.randomUUID());
  await deps.withDatabase(tenant, bindings, (client) =>
    createReportRecord(client, tenant.orgId, {
      reportId,
      requestedBy: tenant.userId,
      year: period.year,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
    }));

  try {
    await bindings.SALES_REPORT_WORKFLOW.create({
      id: reportId,
      params: {
        tenant: envelope,
        reportId,
        year: period.year,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
      },
    });
  } catch (error) {
    safeLogError("Sales report workflow could not be started.", error);
    await deps.withDatabase(tenant, bindings, (client) =>
      markReportFailed(
        client,
        tenant.orgId,
        reportId,
        "generate_sales_report",
        "The report could not be queued. Start a new sales report.",
      )).catch(() => undefined);
    return { ok: false, message: "The sales report could not be started. Try again shortly." };
  }

  return {
    ok: true,
    runId: reportId,
    status: "queued",
    year: period.year,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    monthCount: period.monthCount,
  };
}

export async function cancelReportForTenant(
  tenant: TenantContext,
  runId: string,
  bindings: ReportBindings,
  deps: ReportToolDeps = defaultReportToolDeps,
  reason = "Cancelled by the user.",
): Promise<{ ok: true; runId: string; status: "cancelled" } | { ok: false; message: string; notFound?: boolean; terminalStatus?: ReportStatus }> {
  const role = await deps.lookupRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
  if (role === null) return { ok: false, message: `Report ${runId} was not found for this company.`, notFound: true };
  const record = await deps.withDatabase(tenant, bindings, (client) => getReportRecord(client, tenant.orgId, runId));
  if (!record) return { ok: false, message: `Report ${runId} was not found for this company.`, notFound: true };
  const isOwner = record.requestedBy === tenant.userId;
  const isAdmin = role === "admin";
  if (!isOwner && !isAdmin) return { ok: false, message: `Report ${runId} was not found for this company.`, notFound: true };
  if (terminalStatuses.has(record.status)) {
    return { ok: false, message: `Report ${runId} is already ${record.status}.`, terminalStatus: record.status };
  }

  try {
    const instance = await bindings.SALES_REPORT_WORKFLOW.get(runId);
    const maybeTerminate = (instance as unknown as { terminate?: () => Promise<void> }).terminate;
    if (typeof maybeTerminate === "function") await maybeTerminate.call(instance);
  } catch (error) {
    safeLogError("Sales report workflow could not be terminated.", error);
  }

  await deps.withDatabase(tenant, bindings, async (client) => {
    await client.query(
      `UPDATE public.sales_reports
          SET status = 'cancelled', current_step = 'cancelled',
              cancel_reason = $3, cancelled_at = now(), updated_at = now()
        WHERE org_id = $1 AND report_id = $2::uuid
          AND status NOT IN ('published','refused','expired','failed','cancelled')`,
      [tenant.orgId, runId, normalizeReason(reason)],
    );
  });
  return { ok: true, runId, status: "cancelled" };
}

export async function requestReportConfirmation(
  client: Client,
  orgId: string,
  reportId: string,
  input: { inputRequestId: string; expiresAt: string; estimatedOrderCount: number | null },
): Promise<void> {
  await client.query(
    `UPDATE public.sales_reports
        SET status = 'awaiting_confirmation', current_step = 'waiting for confirmation',
            confirmation_required = true, input_request_id = $3,
            input_request_expires_at = $4::timestamptz, estimated_order_count = $5,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status IN ('queued','running')`,
    [orgId, reportId, input.inputRequestId, input.expiresAt, input.estimatedOrderCount],
  );
}

export async function recordReportConfirmationAnswer(
  client: Client,
  orgId: string,
  reportId: string,
  input: { choice: "accepted" | "declined"; answeredBy: string; inputRequestId: string },
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.sales_reports
        SET confirmation_choice = $3, confirmation_answered_by = $4,
            confirmation_answered_at = now(), current_step = 'confirmation received', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid
        AND status = 'awaiting_confirmation'
        AND input_request_id = $5
      RETURNING report_id::text`,
    [orgId, reportId, input.choice, input.answeredBy, input.inputRequestId],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export async function markReportCancelled(
  client: Client,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.sales_reports
        SET status = 'cancelled', current_step = 'cancelled',
            cancel_reason = $3, cancelled_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid
        AND status NOT IN ('published','refused','expired','failed','cancelled')
      RETURNING report_id::text`,
    [orgId, reportId, normalizeReason(reason)],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}
