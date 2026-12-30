import type { TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-db";
import { safeLogError } from "./redaction";

type AuditBindings = { HYPERDRIVE: { connectionString: string } };

export type AuditOutcome = "ok" | "error" | "input_required" | "rate_limited";

export type ToolAuditEvent = {
  requestId: string;
  toolName: string;
  outcome: AuditOutcome;
};

/**
 * Append one tool-call audit row for the current tenant. The row contains only
 * identity, tool name, time and outcome - never secrets, arguments, or result
 * bodies. Audit is best-effort: a logging failure must not break the tool call.
 */
export async function recordToolAudit(
  tenant: TenantContext,
  bindings: AuditBindings,
  event: ToolAuditEvent,
): Promise<void> {
  try {
    await withTenantDatabase(tenant, bindings, async (client) => {
      await client.query(
        `INSERT INTO public.tool_audit_events (org_id, user_id, request_id, tool_name, outcome)
         VALUES ($1, $2, $3, $4, $5)`,
        [tenant.orgId, tenant.userId, event.requestId, event.toolName, event.outcome],
      );
    });
  } catch (error) {
    safeLogError("Tool audit event could not be recorded", error);
  }
}

/** Make a request id for one MCP tool/task call. */
export function newRequestId(): string {
  return crypto.randomUUID();
}

/** Classify a tool result for the audit log without storing its content. */
export function outcomeFromToolResult(result: unknown): AuditOutcome {
  if (!result || typeof result !== "object") return "ok";
  const record = result as { isError?: unknown; status?: unknown };
  if (record.status === "input_required") return "input_required";
  if (record.isError === true) return "error";
  return "ok";
}
