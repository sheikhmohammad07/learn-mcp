import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { lookupMemberRole, type TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-db";
import {
  cancelReportForTenant,
  getReportStatusForTenant,
  isTerminalReportStatus,
  mapReportToTaskStatus,
  recordReportConfirmationAnswer,
  type ReportBindings,
  type ReportRecord,
} from "./reports";

export const TASKS_CAPABILITY = {
  extensions: { "io.modelcontextprotocol/tasks": {} },
  tasks: { cancel: {}, requests: { tools: { call: {} } } },
} as const;

const taskIdSchema = z.string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "taskId must be a report UUID.");
export const taskIdParams = z.object({ taskId: taskIdSchema }).passthrough();
export const taskUpdateParams = z.object({
  taskId: taskIdSchema,
  inputResponses: z.record(z.string().min(1).max(100), z.unknown())
    .refine((entries) => Object.keys(entries).length <= 20, "Send at most 20 input response fields.")
    .optional(),
}).passthrough();

function toIso(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

async function getRecord(tenant: TenantContext, taskId: string, bindings: ReportBindings): Promise<ReportRecord | null> {
  return withTenantDatabase(tenant, bindings, async (client) => {
    const r = await client.query(
      `SELECT report_id::text, requested_by, year::int, period_start::text, period_end::text,
              status, current_step, confirmation_required, input_request_id, input_request_expires_at::text,
              confirmation_choice, confirmation_answered_by, confirmation_answered_at::text,
              estimated_order_count, pages_read::int, orders_read::int,
              summary, monthly_totals, product_totals, customer_totals,
              refusal_reason, failure_reason, cancel_reason, cancelled_at::text,
              approved_by, approved_at::text, published_at::text, created_at::text, updated_at::text
         FROM public.sales_reports WHERE org_id=$1 AND report_id=$2::uuid`,
      [tenant.orgId, taskId],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const periodStart = String(row.period_start).slice(0, 10);
    const periodEnd = String(row.period_end).slice(0, 10);
    const start = new Date(`${periodStart}T00:00:00Z`);
    const end = new Date(`${periodEnd}T00:00:00Z`);
    const monthCount = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth());
    return {
      reportId: String(row.report_id),
      requestedBy: String(row.requested_by),
      year: Number(row.year),
      periodStart,
      periodEnd,
      monthCount: Math.max(0, monthCount),
      status: row.status as ReportRecord["status"],
      currentStep: String(row.current_step),
      confirmationRequired: Boolean(row.confirmation_required),
      inputRequestId: (row.input_request_id as string | null) ?? null,
      inputRequestExpiresAt: (row.input_request_expires_at as string | null) ?? null,
      confirmationChoice: (row.confirmation_choice as "accepted" | "declined" | null) ?? null,
      confirmationAnsweredBy: (row.confirmation_answered_by as string | null) ?? null,
      confirmationAnsweredAt: (row.confirmation_answered_at as string | null) ?? null,
      estimatedOrderCount: row.estimated_order_count == null ? null : Number(row.estimated_order_count),
      pagesRead: Number(row.pages_read ?? 0),
      ordersRead: Number(row.orders_read ?? 0),
      summary: (row.summary as ReportRecord["summary"]) ?? null,
      monthlyTotals: (row.monthly_totals as ReportRecord["monthlyTotals"]) ?? [],
      productTotals: (row.product_totals as ReportRecord["productTotals"]) ?? [],
      customerTotals: (row.customer_totals as ReportRecord["customerTotals"]) ?? [],
      refusalReason: (row.refusal_reason as string | null) ?? null,
      failureReason: (row.failure_reason as string | null) ?? null,
      cancelReason: (row.cancel_reason as string | null) ?? null,
      cancelledAt: (row.cancelled_at as string | null) ?? null,
      approvedBy: (row.approved_by as string | null) ?? null,
      approvedAt: (row.approved_at as string | null) ?? null,
      publishedAt: (row.published_at as string | null) ?? null,
      createdAt: String(row.created_at ?? new Date().toISOString()),
      updatedAt: String(row.updated_at ?? new Date().toISOString()),
    } satisfies ReportRecord;
  });
}

function taskResult(record: ReportRecord, workflowStatus: string) {
  const mapped = mapReportToTaskStatus(record, workflowStatus);
  const inputRequests =
    mapped.status === "input_required" && record.inputRequestId
      ? [
          {
            id: record.inputRequestId,
            kind: "elicitation",
            mode: "form",
            message:
              `This sales report covers ${record.monthCount} month(s) (${record.periodStart} to ${record.periodEnd}).` +
              (record.estimatedOrderCount === null ? "" : ` Estimated orders: ${record.estimatedOrderCount}.`) +
              " Confirm to continue or decline to cancel.",
            requestedSchema: {
              type: "object",
              properties: {
                inputRequestId: { type: "string", const: record.inputRequestId },
                choice: { type: "string", enum: ["confirm", "decline"], description: "confirm to continue, decline to cancel" },
              },
              required: ["inputRequestId", "choice"],
              additionalProperties: false,
            },
          },
        ]
      : undefined;

  return {
    taskId: record.reportId,
    status: mapped.status,
    ttl: null,
    createdAt: toIso(record.createdAt),
    lastUpdatedAt: toIso(record.updatedAt),
    ...(isTerminalReportStatus(record.status) ? {} : { pollInterval: 2000 }),
    statusMessage:
      mapped.message +
      (record.pagesRead > 0 || record.ordersRead > 0 ? ` Progress: ${record.pagesRead} page(s), ${record.ordersRead} order(s) read.` : ""),
    ...(inputRequests ? { inputRequests } : {}),
  };
}

async function assertVisible(tenant: TenantContext, bindings: ReportBindings, taskId: string) {
  const record = await getRecord(tenant, taskId, bindings);
  if (!record) throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
  const role = await lookupMemberRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
  const isOwner = record.requestedBy === tenant.userId;
  const isAdmin = role === "admin";
  if (role === null || (!isOwner && !isAdmin)) {
    throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
  }
  return { record };
}

export function registerTaskHandlers(server: McpServer, tenant: TenantContext, bindings: ReportBindings): void {
  const low = server.server as unknown as {
    registerCapabilities: (caps: unknown) => void;
    // `tasks/update` has no wire schema in the SDK's registries, so the SDK
    // only accepts it with an explicit params schema (the three-argument form);
    // registering it as a bare handler throws and breaks every request on the
    // server, which is why the overloads are spelled out here.
    setRequestHandler: {
      (method: string, handler: (request: any) => Promise<any>): void;
      (method: string, schemas: { params: unknown }, handler: (params: any) => Promise<any>): void;
    };
  };

  low.registerCapabilities(TASKS_CAPABILITY);

  low.setRequestHandler("tasks/get", async (request: any) => {
    const { taskId } = taskIdParams.parse(request.params ?? {});
    const { record } = await assertVisible(tenant, bindings, taskId);
    const view = await getReportStatusForTenant(tenant, taskId, bindings);
    const workflowStatus = view?.workflowStatus ?? "unknown";
    return taskResult(record, workflowStatus);
  });

  low.setRequestHandler("tasks/result", async (request: any) => {
    const { taskId } = taskIdParams.parse(request.params ?? {});
    const { record } = await assertVisible(tenant, bindings, taskId);
    const view = await getReportStatusForTenant(tenant, taskId, bindings);
    const workflowStatus = view?.workflowStatus ?? "unknown";
    const task = taskResult(record, workflowStatus);
    return {
      ...task,
      result: view
        ? { content: [{ type: "text", text: `Report ${view.runId} is ${view.status}.` }], structuredContent: view }
        : undefined,
    };
  });

  low.setRequestHandler("tasks/cancel", async (request: any) => {
    const { taskId } = taskIdParams.parse(request.params ?? {});
    await assertVisible(tenant, bindings, taskId);
    await cancelReportForTenant(tenant, taskId, bindings);
    const view = await getReportStatusForTenant(tenant, taskId, bindings);
    const record = await getRecord(tenant, taskId, bindings);
    if (!record) throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
    return taskResult(record, view?.workflowStatus ?? "unknown");
  });

  low.setRequestHandler("tasks/update", { params: taskUpdateParams }, async (params: any) => {
    const { taskId, inputResponses } = taskUpdateParams.parse(params ?? {});
    const record = await getRecord(tenant, taskId, bindings);
    if (!record) throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
    const role = await lookupMemberRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
    const isOwner = record.requestedBy === tenant.userId;
    if (role === null || !isOwner) {
      // If the starter was removed while waiting, cancel with a clear reason.
      if (record.status === "awaiting_confirmation" && isOwner) {
        await cancelReportForTenant(tenant, taskId, bindings, undefined, "The user who started this report was removed while it waited for confirmation.");
        const view = await getReportStatusForTenant(tenant, taskId, bindings);
        const updated = await getRecord(tenant, taskId, bindings);
        if (updated) return taskResult(updated, view?.workflowStatus ?? "unknown");
      }
      throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
    }
    if (record.status !== "awaiting_confirmation" || !record.inputRequestId) {
      const view = await getReportStatusForTenant(tenant, taskId, bindings);
      return taskResult(record, view?.workflowStatus ?? "unknown");
    }
    const response = (inputResponses ?? {}) as Record<string, unknown>;
    const inputRequestId = typeof response.inputRequestId === "string" ? response.inputRequestId : record.inputRequestId;
    const choice = response.choice === "confirm" || response.choice === "accepted" ? "accepted" : response.choice === "decline" || response.choice === "declined" ? "declined" : null;
    if (!choice || inputRequestId !== record.inputRequestId) {
      const view = await getReportStatusForTenant(tenant, taskId, bindings);
      return taskResult(record, view?.workflowStatus ?? "unknown");
    }
    const recorded = await withTenantDatabase(tenant, bindings, (client) =>
      recordReportConfirmationAnswer(client, tenant.orgId, taskId, { inputRequestId, choice, answeredBy: tenant.userId }),
    );
    if (!recorded) {
      const view = await getReportStatusForTenant(tenant, taskId, bindings);
      const updated = await getRecord(tenant, taskId, bindings);
      return taskResult(updated ?? record, view?.workflowStatus ?? "unknown");
    }
    // Re-check membership right before the consequential event send: the user
    // may have been removed since the request began.
    const currentRole = await lookupMemberRole(bindings.AUTH_DB, tenant.userId, tenant.orgId);
    if (currentRole === null) {
      throw Object.assign(new Error(`Task ${taskId} was not found for this company.`), { code: -32602 });
    }
    const instance = await bindings.SALES_REPORT_WORKFLOW.get(taskId);
    await instance.sendEvent({
      type: "sales-report-confirmed",
      payload: { inputRequestId, choice, confirmedBy: tenant.userId },
    });
    const view = await getReportStatusForTenant(tenant, taskId, bindings);
    const updated = await getRecord(tenant, taskId, bindings);
    return taskResult(updated ?? record, view?.workflowStatus ?? "unknown");
  });
}
