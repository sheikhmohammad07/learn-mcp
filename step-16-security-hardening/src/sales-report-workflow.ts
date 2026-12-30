import { safeLogError } from "./redaction";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Client } from "pg";
import {
  MAX_REPORT_PAGES,
  REPORT_FAILURE_NEXT_ACTION,
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_APPROVAL_TIMEOUT,
  SALES_REPORT_CONFIRMATION_EVENT,
  SALES_REPORT_CONFIRMATION_TIMEOUT,
  approvalEventPayloadSchema,
  confirmationEventPayloadSchema,
  computeCustomerTotals,
  computeMonthlyTotals,
  computeProductTotals,
  expireReport,
  markReportCancelled,
  markReportFailed,
  prepareReport,
  publishReport,
  readOrdersPage,
  recordReportConfirmationAnswer,
  refuseReport,
  requestReportConfirmation,
  salesReportWorkflowParamsSchema,
  saveReportSummary,
  type ApprovalEventPayload,
  type ConfirmationEventPayload,
  type OrderPageResult,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
} from "./reports";
import { lookupMemberRole, resolveTenantRoute, type TenantContext, type TenantRoute } from "./tenant";
import { withTenantDatabase } from "./tenant-db";

export type WorkflowBindings = {
  AUTH_DB: D1Database;
  HYPERDRIVE: { connectionString: string };
  HYPERDRIVE_ENTERPRISE_STOCKROOM?: { connectionString: string };
};

export type WorkflowDeps = {
  resolveRoute: (database: D1Database, orgId: string) => Promise<TenantRoute | null>;
  lookupRole: (database: D1Database, userId: string, orgId: string) => Promise<string | null>;
  withDatabase: <T>(
    tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBindingName">,
    bindings: WorkflowBindings,
    work: (client: Client) => Promise<T>,
  ) => Promise<T>;
};

const defaultDeps: WorkflowDeps = {
  resolveRoute: resolveTenantRoute,
  lookupRole: lookupMemberRole,
  withDatabase: (tenant, bindings, work) => withTenantDatabase(tenant, bindings, work),
};

export type SalesReportWorkflowResult =
  | { runId: string; status: "published"; summary: SalesReportSummary | null }
  | { runId: string; status: "refused" | "expired" | "failed" | "cancelled"; reason: string };

type PreparedRun = {
  route: TenantRoute;
  reportId: string;
  year: number;
  periodStart: string;
  periodEnd: string;
  monthCount: number;
  starterId: string;
};

export type WorkflowStepLike = Pick<WorkflowStep, "do" | "waitForEvent">;

function nonRetryable(message: string): NonRetryableError {
  return new NonRetryableError(message);
}

async function inTenant<T>(
  deps: WorkflowDeps,
  bindings: WorkflowBindings,
  route: TenantRoute,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  return deps.withDatabase(route, bindings, work);
}

async function markFailedBestEffort(
  deps: WorkflowDeps,
  bindings: WorkflowBindings,
  route: TenantRoute | null,
  reportId: string,
  failedStep: string,
  reason: string,
): Promise<void> {
  if (!route) return;
  try {
    await inTenant(deps, bindings, route, (client) =>
      markReportFailed(client, route.orgId, reportId, failedStep, reason));
  } catch (error) {
    safeLogError("Sales report failure could not be recorded.", error);
  }
}

export async function runSalesReportWorkflow(
  params: unknown,
  step: WorkflowStepLike,
  bindings: WorkflowBindings,
  deps: WorkflowDeps = defaultDeps,
): Promise<SalesReportWorkflowResult> {
  const parsed = salesReportWorkflowParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw nonRetryable("The sales report workflow input was invalid.");
  }
  const input: SalesReportWorkflowParams = parsed.data;
  const reportId = input.reportId;
  let route: TenantRoute | null = null;
  let currentStep = "prepare report";

  try {
    const prepared = await step.do("prepare report", async (): Promise<
      | { ok: true; run: PreparedRun }
      | { ok: false; status: "refused" | "expired" | "cancelled"; reason: string }
    > => {
      currentStep = "prepare report";
      const resolvedRoute = await deps.resolveRoute(bindings.AUTH_DB, input.tenant.orgId);
      if (!resolvedRoute) {
        throw nonRetryable("The company route for this report no longer exists.");
      }
      route = resolvedRoute;
      return inTenant(deps, bindings, resolvedRoute, async (client) => {
        const starterRole = await deps.lookupRole(bindings.AUTH_DB, input.tenant.userId, input.tenant.orgId);
        if (starterRole === null) {
          const reason = "The user who started this report is no longer a member of this company.";
          await refuseReport(client, input.tenant.orgId, reportId, reason);
          return { ok: false as const, status: "refused" as const, reason };
        }

        const result = await prepareReport(client, input.tenant.orgId, reportId, input.tenant.userId);
        if (result.outcome === "missing") {
          throw nonRetryable("The sales report record was not found for this company.");
        }
        if (result.outcome === "finished") {
          if (result.status === "published") {
            return { ok: false as const, status: "refused" as const, reason: "The report was already completed." };
          }
          if (result.status === "expired") {
            return { ok: false as const, status: "expired" as const, reason: result.refusalReason ?? "The approval window expired." };
          }
          if (result.status === "cancelled") {
            return { ok: false as const, status: "cancelled" as const, reason: result.refusalReason ?? "The report was cancelled." };
          }
          return {
            ok: false as const,
            status: "refused" as const,
            reason: result.refusalReason ?? "The report is no longer waiting to run.",
          };
        }
        return {
          ok: true as const,
          run: {
            route: resolvedRoute,
            reportId,
            year: result.year,
            periodStart: result.fromDate,
            periodEnd: result.toDate,
            monthCount: result.monthCount,
            starterId: input.tenant.userId,
          },
        };
      });
    });

    if (!prepared.ok) {
      return { runId: reportId, status: prepared.status, reason: prepared.reason };
    }
    route = prepared.run.route;
    const run = prepared.run;

    if (run.monthCount > 12) {
      // Re-check the starter before asking for confirmation: they may have been
      // removed between 'prepare report' and this step.
      currentStep = "check starter before confirmation";
      const beforeConfirmRole = await deps.lookupRole(bindings.AUTH_DB, run.starterId, run.route.orgId);
      if (beforeConfirmRole === null) {
        const reason = "The user who started this report is no longer a member of this company.";
        await step.do("refuse report before confirmation", async () =>
          inTenant(deps, bindings, run.route, (client) => refuseReport(client, run.route.orgId, reportId, reason)));
        return { runId: reportId, status: "refused", reason };
      }
      currentStep = "wait for report confirmation";
      const confirmationRequest = await step.do("request large report confirmation", async () => {
        const inputRequestId = `${reportId}:confirm`;
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        await inTenant(deps, bindings, run.route, (client) =>
          requestReportConfirmation(client, run.route.orgId, reportId, {
            inputRequestId,
            expiresAt,
            estimatedOrderCount: null,
          }));
        return { inputRequestId, expiresAt };
      });
      const inputRequestId = confirmationRequest.inputRequestId;

      let confirmation: ConfirmationEventPayload;
      try {
        const event = await step.waitForEvent<ConfirmationEventPayload>("wait for report confirmation", {
          type: SALES_REPORT_CONFIRMATION_EVENT,
          timeout: SALES_REPORT_CONFIRMATION_TIMEOUT,
        });
        const payload = confirmationEventPayloadSchema.safeParse(event.payload);
        if (!payload.success || payload.data.inputRequestId !== inputRequestId) {
          throw nonRetryable("The confirmation event payload was invalid.");
        }
        confirmation = payload.data;
      } catch (error) {
        if (error instanceof NonRetryableError) throw error;
        const reason = "The confirmation window expired before the report was confirmed.";
        currentStep = "mark confirmation expired";
        await step.do("mark confirmation expired", async () =>
          inTenant(deps, bindings, run.route, (client) => expireReport(client, run.route.orgId, reportId, reason)));
        return { runId: reportId, status: "expired", reason };
      }

      currentStep = "record report confirmation";
      const recorded = await step.do("record report confirmation", async () =>
        inTenant(deps, bindings, run.route, async (client) => {
          const starterRole = await deps.lookupRole(bindings.AUTH_DB, run.starterId, run.route.orgId);
          if (starterRole === null) {
            const reason = "The user who started this report was removed while it waited for confirmation.";
            await markReportCancelled(client, run.route.orgId, reportId, reason);
            return { outcome: "cancelled" as const, reason };
          }
          if (confirmation.confirmedBy !== run.starterId) {
            const reason = "The confirmation came from a different user than the one who started the report.";
            await refuseReport(client, run.route.orgId, reportId, reason);
            return { outcome: "refused" as const, reason };
          }
          const recorded = await recordReportConfirmationAnswer(client, run.route.orgId, reportId, {
            choice: confirmation.choice,
            answeredBy: confirmation.confirmedBy,
            inputRequestId,
          });
          if (!recorded) {
            const reason = "The confirmation was no longer valid for this report.";
            await refuseReport(client, run.route.orgId, reportId, reason);
            return { outcome: "refused" as const, reason };
          }
          if (confirmation.choice === "declined") {
            const reason = "The report was cancelled because the starter declined the large-report confirmation.";
            await markReportCancelled(client, run.route.orgId, reportId, reason);
            return { outcome: "cancelled" as const, reason };
          }
          return { outcome: "continue" as const, reason: null as string | null };
        }));
      if (recorded.outcome === "cancelled") return { runId: reportId, status: "cancelled", reason: recorded.reason ?? "The report was cancelled." };
      if (recorded.outcome === "refused") return { runId: reportId, status: "refused", reason: recorded.reason ?? "The report was refused." };
    }

    // A long report can span many minutes; re-check the starter right before
    // the consequential save/approval wait as well.
    currentStep = "check starter before totals";
    const beforeTotalsRole = await deps.lookupRole(bindings.AUTH_DB, run.starterId, run.route.orgId);
    if (beforeTotalsRole === null) {
      const reason = "The user who started this report was removed while it was running.";
      await step.do("refuse report before totals", async () =>
        inTenant(deps, bindings, run.route, (client) => refuseReport(client, run.route.orgId, reportId, reason)));
      return { runId: reportId, status: "refused", reason };
    }

    let cursor: { orderDate: string; orderId: number } | undefined;
    for (let pageNumber = 1; pageNumber <= MAX_REPORT_PAGES; pageNumber += 1) {
      const pageName = `read orders page ${pageNumber}`;
      currentStep = pageName;
      const page: OrderPageResult = await step.do(pageName, async () =>
        inTenant(deps, bindings, run.route, (client) =>
          readOrdersPage(client, run.route.orgId, {
            reportId,
            year: run.year,
            pageNumber,
            fromDate: run.periodStart,
            toDate: run.periodEnd,
            ...(cursor ? { cursor } : {}),
          })));
      if (!page.hasMore) break;
      if (!page.nextCursor) {
        throw nonRetryable("The report could not continue because the next page cursor was missing.");
      }
      cursor = page.nextCursor;
      if (pageNumber === MAX_REPORT_PAGES) {
        throw nonRetryable("The report is too large to complete in this version.");
      }
    }

    currentStep = "compute monthly totals";
    await step.do("compute monthly totals", async () =>
      inTenant(deps, bindings, run.route, (client) => computeMonthlyTotals(client, run.route.orgId, reportId)));

    currentStep = "compute product totals";
    await step.do("compute product totals", async () =>
      inTenant(deps, bindings, run.route, (client) => computeProductTotals(client, run.route.orgId, reportId)));

    currentStep = "compute customer totals";
    await step.do("compute customer totals", async () =>
      inTenant(deps, bindings, run.route, (client) => computeCustomerTotals(client, run.route.orgId, reportId)));

    currentStep = "save report summary";
    const summary = await step.do("save report summary", async () =>
      inTenant(deps, bindings, run.route, (client) => saveReportSummary(client, run.route.orgId, reportId)));

    currentStep = "wait for manager approval";
    let approval: ApprovalEventPayload;
    try {
      const event = await step.waitForEvent<ApprovalEventPayload>("wait for manager approval", {
        type: SALES_REPORT_APPROVAL_EVENT,
        timeout: SALES_REPORT_APPROVAL_TIMEOUT,
      });
      const payload = approvalEventPayloadSchema.safeParse(event.payload);
      if (!payload.success) {
        throw nonRetryable("The approval event payload was invalid.");
      }
      approval = payload.data;
    } catch (error) {
      if (error instanceof NonRetryableError) throw error;
      // waitForEvent throws on timeout. Treat any timeout/error here as an expired
      // approval window and record a clean expired outcome.
      const reason = "The approval window expired before a company admin approved the report.";
      currentStep = "mark approval expired";
      await step.do("mark approval expired", async () =>
        inTenant(deps, bindings, run.route, (client) => expireReport(client, run.route.orgId, reportId, reason)));
      return { runId: reportId, status: "expired", reason };
    }

    currentStep = "publish report";
    const published = await step.do("publish report", async () =>
      inTenant(deps, bindings, run.route, async (client) => {
        const approverRole = await deps.lookupRole(bindings.AUTH_DB, approval.approverId, run.route.orgId);
        if (approverRole !== "admin") {
          const reason = "The approving user is no longer a company admin, so the report was not published.";
          const result = await refuseReport(client, run.route.orgId, reportId, reason);
          return { status: "refused" as const, reason: result?.reason ?? reason, summary: null as SalesReportSummary | null };
        }
        const starterRole = await deps.lookupRole(bindings.AUTH_DB, run.starterId, run.route.orgId);
        if (starterRole === null) {
          const reason = "The user who started this report is no longer a member of this company, so the report was not published.";
          const result = await refuseReport(client, run.route.orgId, reportId, reason);
          return { status: "refused" as const, reason: result?.reason ?? reason, summary: null as SalesReportSummary | null };
        }
        const result = await publishReport(client, run.route.orgId, reportId, approval.approverId);
        if (result.status === "published") {
          return { status: "published" as const, summary: result.summary, reason: null as string | null };
        }
        if (result.status === "missing") {
          throw nonRetryable("The sales report record was not found during publish.");
        }
        if (result.status === "cancelled") {
          return { status: "cancelled" as const, summary: result.summary, reason: result.reason ?? "The report was cancelled." };
        }
        if (result.status === "expired") {
          return { status: "expired" as const, summary: result.summary, reason: result.reason ?? "The report expired." };
        }
        return {
          status: "refused" as const,
          summary: result.summary,
          reason: result.reason ?? "The report could not be published.",
        };
      }));

    if (published.status === "published") {
      return { runId: reportId, status: "published", summary: published.summary ?? summary };
    }
    if (published.status === "cancelled") {
      return { runId: reportId, status: "cancelled", reason: published.reason ?? "The report was cancelled." };
    }
    if (published.status === "expired") {
      return { runId: reportId, status: "expired", reason: published.reason ?? "The report expired." };
    }
    return { runId: reportId, status: "refused", reason: published.reason ?? "The report was refused." };
  } catch (error) {
    if (error instanceof NonRetryableError) {
      await markFailedBestEffort(deps, bindings, route, reportId, currentStep, error.message);
      throw error;
    }
    const reason = "The report could not be completed. " + REPORT_FAILURE_NEXT_ACTION;
    await markFailedBestEffort(deps, bindings, route, reportId, currentStep, reason);
    throw error;
  }
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<SalesReportWorkflowParams>>, step: WorkflowStep) {
    return runSalesReportWorkflow(event.payload, step, this.env);
  }
}
