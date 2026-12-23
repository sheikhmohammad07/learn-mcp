import { describe, expect, it, vi } from "vitest";
import type { Client } from "pg";
import {
  approveReportForTenant,
  buildReportStatusView,
  cancelReportForTenant,
  formatReportStatusText,
  getReportStatusForTenant,
  publishReport,
  startReportForTenant,
  type ReportBindings,
  type ReportRecord,
  type ReportToolDeps,
} from "../src/reports";
import { runSalesReportWorkflow, type WorkflowBindings, type WorkflowDeps } from "../src/sales-report-workflow";

const tenantA = { orgId: "company-a", userId: "user-a", role: "admin", tier: "shared" as const, databaseBindingName: null };
const tenantB = { orgId: "company-b", userId: "user-b", role: "admin", tier: "shared" as const, databaseBindingName: null };
const runId = "11111111-1111-4111-8111-111111111111";

function baseRecord(overrides: Partial<ReportRecord> = {}): ReportRecord {
  return {
    reportId: runId,
    requestedBy: "user-a",
    year: 2025,
    periodStart: "2025-01-01",
    periodEnd: "2026-01-01",
    monthCount: 12,
    status: "awaiting_approval",
    currentStep: "waiting for manager approval",
    confirmationRequired: false,
    inputRequestId: null,
    inputRequestExpiresAt: null,
    confirmationChoice: null,
    confirmationAnsweredBy: null,
    confirmationAnsweredAt: null,
    estimatedOrderCount: null,
    pagesRead: 0,
    ordersRead: 0,
    summary: { year: 2025, totalRevenue: "10.00", orderCount: 1, unitCount: 2, topMonth: null, topProduct: null, topCustomer: null },
    monthlyTotals: [],
    productTotals: [],
    customerTotals: [],
    refusalReason: null,
    failureReason: null,
    cancelReason: null,
    cancelledAt: null,
    approvedBy: null,
    approvedAt: null,
    publishedAt: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function recordRow(record: ReportRecord) {
  return {
    report_id: record.reportId,
    requested_by: record.requestedBy,
    year: record.year,
    period_start: record.periodStart,
    period_end: record.periodEnd,
    status: record.status,
    current_step: record.currentStep,
    confirmation_required: record.confirmationRequired,
    input_request_id: record.inputRequestId,
    input_request_expires_at: record.inputRequestExpiresAt,
    confirmation_choice: record.confirmationChoice,
    confirmation_answered_by: record.confirmationAnsweredBy,
    confirmation_answered_at: record.confirmationAnsweredAt,
    estimated_order_count: record.estimatedOrderCount,
    pages_read: record.pagesRead,
    orders_read: record.ordersRead,
    summary: record.summary,
    monthly_totals: record.monthlyTotals,
    product_totals: record.productTotals,
    customer_totals: record.customerTotals,
    refusal_reason: record.refusalReason,
    failure_reason: record.failureReason,
    cancel_reason: record.cancelReason,
    cancelled_at: record.cancelledAt,
    approved_by: record.approvedBy,
    approved_at: record.approvedAt,
    published_at: record.publishedAt,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function fakeClient(record: ReportRecord | null, calls: string[] = []): Client {
  return {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes("INSERT INTO public.sales_reports")) return { rows: [], rowCount: 1 };
      if (sql.includes("FROM public.sales_reports")) {
        return { rows: record ? [recordRow(record)] : [], rowCount: record ? 1 : 0 };
      }
      if (sql.includes("UPDATE public.sales_reports") && sql.includes("status = 'published'")) {
        return { rows: [{ approved_at: new Date("2026-12-21T00:05:00Z"), published_at: new Date("2026-12-21T00:05:00Z") }], rowCount: 1 };
      }
      if (sql.includes("UPDATE public.sales_reports") || sql.includes("DELETE FROM public.sales_report_lines")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Client;
}

describe("sales report tools", () => {
  it("returns not found for another company's report and never sends an approval event", async () => {
    const sendEvent = vi.fn();
    const deps: ReportToolDeps = {
      lookupRole: async () => "admin",
      withDatabase: async (_tenant, _bindings, work) => work(fakeClient(null)),
    };
    const bindings = {
      AUTH_DB: {} as D1Database,
      HYPERDRIVE: { connectionString: "postgres://unused" },
      SALES_REPORT_WORKFLOW: { create: vi.fn(), get: vi.fn(async () => ({ sendEvent, status: async () => ({ status: "running" }) })) },
    } as unknown as ReportBindings;

    const status = await getReportStatusForTenant(tenantB, runId, bindings, deps);
    expect(status).toBeNull();

    const approved = await approveReportForTenant(tenantB, runId, bindings, deps);
    expect(approved.ok).toBe(false);
    if (!approved.ok) expect(approved.message).toMatch(/not found/);
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("rejects approval from a non-admin", async () => {
    const deps: ReportToolDeps = {
      lookupRole: async () => "member",
      withDatabase: async (_tenant, _bindings, work) => work(fakeClient(baseRecord())),
    };
    const sendEvent = vi.fn();
    const bindings = {
      AUTH_DB: {} as D1Database,
      HYPERDRIVE: { connectionString: "postgres://unused" },
      SALES_REPORT_WORKFLOW: { create: vi.fn(), get: vi.fn(async () => ({ sendEvent, status: async () => ({ status: "waiting" }) })) },
    } as unknown as ReportBindings;

    const result = await approveReportForTenant({ ...tenantA, role: "member" }, runId, bindings, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("forbidden");
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("refuses a task/report ID from another company and never reads workflow state", async () => {
    const get = vi.fn();
    const deps: ReportToolDeps = {
      lookupRole: async () => "admin",
      withDatabase: async (_tenant, _bindings, work) => work(fakeClient(null)),
    };
    const bindings = {
      AUTH_DB: {} as D1Database,
      HYPERDRIVE: { connectionString: "postgres://unused" },
      SALES_REPORT_WORKFLOW: { create: vi.fn(), get },
    } as unknown as ReportBindings;

    const status = await getReportStatusForTenant(tenantB, runId, bindings, deps);
    expect(status).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("cancels a task and terminates its Workflow run", async () => {
    const terminate = vi.fn(async () => undefined);
    const calls: string[] = [];
    const deps: ReportToolDeps = {
      lookupRole: async () => "admin",
      withDatabase: async (_tenant, _bindings, work) => work(fakeClient(baseRecord({ status: "running" }), calls)),
    };
    const bindings = {
      AUTH_DB: {} as D1Database,
      HYPERDRIVE: { connectionString: "postgres://unused" },
      SALES_REPORT_WORKFLOW: { create: vi.fn(), get: vi.fn(async () => ({ terminate, status: async () => ({ status: "running" }) })) },
    } as unknown as ReportBindings;

    const result = await cancelReportForTenant(tenantA, runId, bindings, deps, "Cancelled by the user.");
    expect(result.ok).toBe(true);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(calls.some((sql) => sql.includes("status = 'cancelled'"))).toBe(true);
  });

  it("starts a report by creating the row then the workflow with the same run ID", async () => {
    const calls: string[] = [];
    const create = vi.fn(async () => undefined);
    const deps: ReportToolDeps = {
      lookupRole: async () => "admin",
      withDatabase: async (_tenant, _bindings, work) => work(fakeClient(null, calls)),
    };
    const bindings = {
      AUTH_DB: {} as D1Database,
      HYPERDRIVE: { connectionString: "postgres://unused" },
      SALES_REPORT_WORKFLOW: { create, get: vi.fn() },
    } as unknown as ReportBindings;

    const result = await startReportForTenant(tenantA, 2025, bindings, deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({
        id: result.runId,
        params: expect.objectContaining({ reportId: result.runId, year: 2025 }),
      }));
    }
    expect(calls.some((sql) => sql.includes("INSERT INTO public.sales_reports"))).toBe(true);
  });

  it("formats a published status with the short summary", () => {
    const view = buildReportStatusView(baseRecord({ status: "published", currentStep: "published" }), "complete");
    const text = formatReportStatusText(view);
    expect(text).toMatch(/published/);
    expect(text).toMatch(/Total revenue 10.00/);
  });

  it("publish is idempotent when the report is already published", async () => {
    const record = baseRecord({ status: "published", approvedBy: "user-admin", approvedAt: "2026-12-21T00:05:00.000Z", publishedAt: "2026-12-21T00:05:00.000Z" });
    const calls: string[] = [];
    const result = await publishReport(fakeClient(record, calls), "company-a", runId, "user-admin");
    expect(result.status).toBe("published");
    expect(calls.some((sql) => sql.includes("SET status = 'published'"))).toBe(false);
  });
});

describe("sales report workflow", () => {
  function makeStep() {
    return {
      async do<T>(_name: string, fn: () => Promise<T>): Promise<T> { return fn(); },
      async waitForEvent<T>() {
        return { payload: { approverId: "user-admin" } as T, type: "sales-report-approved", timestamp: new Date() };
      },
    };
  }

  function makeWorkflowDb(record: ReportRecord, calls: string[] = []) {
    return {
      async query(sql: string) {
        calls.push(sql);
        if (sql.includes("FROM public.sales_reports")) return { rows: [recordRow(record)], rowCount: 1 };
        if (sql.includes("DELETE FROM public.sales_report_lines")) return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE public.sales_reports") && sql.includes("status = 'published'")) {
          return { rows: [{ approved_at: new Date("2026-12-21T00:05:00Z"), published_at: new Date("2026-12-21T00:05:00Z") }], rowCount: 1 };
        }
        if (sql.includes("UPDATE public.sales_reports")) return { rows: [], rowCount: 1 };
        if (sql.includes("SELECT o.order_id")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM public.sales_report_lines")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Client;
  }

  it("refuses publication when the approver is no longer an admin", async () => {
    const calls: string[] = [];
    const db = makeWorkflowDb(baseRecord({ status: "running" }), calls);
    const deps: WorkflowDeps = {
      resolveRoute: async () => ({ orgId: "company-a", tier: "shared", databaseBindingName: null }),
      lookupRole: async (_db, userId) => (userId === "user-admin" ? "member" : "admin"),
      withDatabase: async (_tenant, _bindings, work) => work(db),
    };
    const bindings = { AUTH_DB: {} as D1Database, HYPERDRIVE: { connectionString: "postgres://unused" } } as unknown as WorkflowBindings;

    const result = await runSalesReportWorkflow(
      { tenant: { orgId: "company-a", userId: "user-a", requestId: "req-1" }, reportId: runId, year: 2025 },
      makeStep(),
      bindings,
      deps,
    );
    expect(result.status).toBe("refused");
    if (result.status === "refused") expect(result.reason).toMatch(/no longer a company admin/);
    expect(calls.some((sql) => sql.includes("status = 'published'"))).toBe(false);
    expect(calls.some((sql) => sql.includes("status = 'refused'"))).toBe(true);
  });

  it("refuses publication when the starter is no longer a member", async () => {
    const calls: string[] = [];
    const db = makeWorkflowDb(baseRecord({ status: "running" }), calls);
    const deps: WorkflowDeps = {
      resolveRoute: async () => ({ orgId: "company-a", tier: "shared", databaseBindingName: null }),
      lookupRole: async (_db, userId) => (userId === "user-a" ? null : "admin"),
      withDatabase: async (_tenant, _bindings, work) => work(db),
    };
    const bindings = { AUTH_DB: {} as D1Database, HYPERDRIVE: { connectionString: "postgres://unused" } } as unknown as WorkflowBindings;

    const result = await runSalesReportWorkflow(
      { tenant: { orgId: "company-a", userId: "user-a", requestId: "req-1" }, reportId: runId, year: 2025 },
      makeStep(),
      bindings,
      deps,
    );
    expect(result.status).toBe("refused");
    if (result.status === "refused") expect(result.reason).toMatch(/no longer a member/);
    expect(calls.some((sql) => sql.includes("status = 'published'"))).toBe(false);
  });

  it("marks the report expired when approval times out", async () => {
    const calls: string[] = [];
    const record = baseRecord({ status: "running", currentStep: "queued" });
    const db = {
      async query(sql: string, values: unknown[] = []) {
        calls.push(sql);
        if (sql.includes("FROM public.sales_reports")) return { rows: [recordRow(record)], rowCount: 1 };
        if (sql.includes("DELETE FROM public.sales_report_lines")) return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE public.sales_reports") && sql.includes("SET status = 'expired'")) {
          record.status = "expired";
          record.currentStep = "approval window expired";
          record.refusalReason = String(values[2] ?? "");
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("UPDATE public.sales_reports") && sql.includes("SET summary =")) {
          record.status = "awaiting_approval";
          record.currentStep = "waiting for manager approval";
          record.summary = JSON.parse(String(values[2] ?? "null"));
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("UPDATE public.sales_reports")) return { rows: [], rowCount: 1 };
        if (sql.includes("SELECT o.order_id")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM public.sales_report_lines")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Client;
    const deps: WorkflowDeps = {
      resolveRoute: async () => ({ orgId: "company-a", tier: "shared", databaseBindingName: null }),
      lookupRole: async () => "admin",
      withDatabase: async (_tenant, _bindings, work) => work(db),
    };
    const bindings = { AUTH_DB: {} as D1Database, HYPERDRIVE: { connectionString: "postgres://unused" } } as unknown as WorkflowBindings;
    const step = {
      async do<T>(_name: string, fn: () => Promise<T>): Promise<T> { return fn(); },
      async waitForEvent<T>() { throw new Error("timeout"); return { payload: {} as T, type: "x", timestamp: new Date() }; },
    };

    const result = await runSalesReportWorkflow(
      { tenant: { orgId: "company-a", userId: "user-a", requestId: "req-1" }, reportId: runId, year: 2025 },
      step,
      bindings,
      deps,
    );
    expect(result.status).toBe("expired");
    if (result.status === "expired") expect(result.reason).toMatch(/approval window expired/i);
    expect(calls.some((sql) => sql.includes("status = 'expired'"))).toBe(true);
  });
});
