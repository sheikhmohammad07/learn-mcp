import { safeLogError, safeLogWarn } from "./redaction";
import type { Client } from "pg";
import {
  IMPORT_ALLOWED_ROLES,
  applyImportBatch,
  failDeadLetterBatch,
  importBatchMessageSchema,
  refuseImportRecord,
} from "./imports";
import { lookupMemberRole, resolveTenantRoute, type TenantRoute } from "./tenant";
import { withTenantDatabase } from "./tenant-db";
import { enqueueBusinessEvents, type EventQueueSender } from "./events";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-16-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-16-order-imports-dlq";

export type ImportQueueBindings = {
  AUTH_DB: D1Database;
  HYPERDRIVE: { connectionString: string };
  HYPERDRIVE_ENTERPRISE_STOCKROOM?: { connectionString: string };
  /** Optional so tests can run a batch without a queue; publishing is best effort. */
  EVENTS_QUEUE?: EventQueueSender;
};

export type ImportQueueDeps = {
  resolveRoute: (database: D1Database, orgId: string) => Promise<TenantRoute | null>;
  lookupRole: (database: D1Database, userId: string, orgId: string) => Promise<string | null>;
  withDatabase: <T>(
    route: TenantRoute,
    bindings: ImportQueueBindings,
    work: (client: Client) => Promise<T>,
  ) => Promise<T>;
};

const defaultDeps: ImportQueueDeps = {
  resolveRoute: resolveTenantRoute,
  lookupRole: lookupMemberRole,
  withDatabase: <T>(route: TenantRoute, bindings: ImportQueueBindings, work: (client: Client) => Promise<T>) =>
    withTenantDatabase(route, bindings, work),
};

export type ImportMessageOutcome = "processed" | "refused" | "skipped";

export type QueueMessageLike = {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

/** Explain why the user who started an import may no longer import, or null if they still may. */
export function importRefusalReason(role: string | null): string | null {
  if (role === null) {
    return "The user who started this import is no longer a member of this company.";
  }
  if (!IMPORT_ALLOWED_ROLES.has(role)) {
    return `The user's current role (${role.slice(0, 100)}) is not allowed to import orders.`;
  }
  return null;
}

/**
 * Handle one message from the order-imports queue. Transient database or D1
 * errors are thrown so the caller retries the message; malformed messages,
 * missing imports and lost authority are acknowledged (after recording a
 * refusal when the import exists).
 */
export async function processImportMessage(
  rawBody: unknown,
  bindings: ImportQueueBindings,
  deps: ImportQueueDeps = defaultDeps,
): Promise<{ outcome: ImportMessageOutcome; reason?: string }> {
  const parsed = importBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    safeLogError("Discarding an order-import message that failed schema validation.");
    return { outcome: "skipped" };
  }
  const message = parsed.data;

  const route = await deps.resolveRoute(bindings.AUTH_DB, message.tenant.orgId);
  if (!route) {
    safeLogError("Discarding an order-import message with no valid tenant route.");
    return { outcome: "skipped" };
  }

  // Re-check authority at run time: the user may have been removed or demoted
  // since the import was queued.
  const role = await deps.lookupRole(bindings.AUTH_DB, message.tenant.userId, message.tenant.orgId);
  const refusalReason = importRefusalReason(role);
  if (refusalReason) {
    const refused = await deps.withDatabase(route, bindings, (client) =>
      refuseImportRecord(client, route.orgId, message.importId, message.tenant.userId, refusalReason));
    return refused ? { outcome: "refused", reason: refusalReason } : { outcome: "skipped" };
  }

  const result = await deps.withDatabase(route, bindings, (client) =>
    applyImportBatch(client, route.orgId, message));
  if (result.outcome !== "processed") {
    safeLogWarn(`Order-import batch was not applied. outcome=${result.outcome} importId=${message.importId} batchNumber=${message.batchNumber}`);
    return { outcome: "skipped" };
  }
  // The orders and their outbox rows are committed, so publishing may start.
  // A failed send is logged, not faked: the events stay in the outbox where
  // list_recent_events can still show them.
  await enqueueBusinessEvents(bindings, message.tenant, result.eventIds);
  return { outcome: "processed" };
}

/** Handle one message from the dead-letter queue by marking its rows failed. */
export async function processDeadLetterMessage(
  rawBody: unknown,
  bindings: ImportQueueBindings,
  deps: ImportQueueDeps = defaultDeps,
): Promise<{ outcome: ImportMessageOutcome; reason?: string }> {
  const parsed = importBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    safeLogError("Discarding a dead-letter message that failed schema validation.");
    return { outcome: "skipped" };
  }
  const message = parsed.data;

  const route = await deps.resolveRoute(bindings.AUTH_DB, message.tenant.orgId);
  if (!route) {
    safeLogError("Discarding a dead-letter message with no valid tenant route.");
    return { outcome: "skipped" };
  }

  const role = await deps.lookupRole(bindings.AUTH_DB, message.tenant.userId, message.tenant.orgId);
  const refusalReason = importRefusalReason(role);
  if (refusalReason) {
    const refused = await deps.withDatabase(route, bindings, (client) =>
      refuseImportRecord(client, route.orgId, message.importId, message.tenant.userId, refusalReason));
    return refused ? { outcome: "refused", reason: refusalReason } : { outcome: "skipped" };
  }

  const result = await deps.withDatabase(route, bindings, (client) =>
    failDeadLetterBatch(client, route.orgId, message));
  if (result.outcome !== "processed") {
    safeLogWarn(`Dead-letter order-import batch was not applied. outcome=${result.outcome} importId=${message.importId} batchNumber=${message.batchNumber}`);
    return { outcome: "skipped" };
  }
  return { outcome: "processed" };
}

/**
 * Process a queue batch. Each message is acknowledged or retried on its own,
 * so one failing message never forces good messages in the batch to repeat.
 */
export async function handleImportQueueBatch(
  batch: { queue: string; messages: readonly QueueMessageLike[] },
  bindings: ImportQueueBindings,
  deps: ImportQueueDeps = defaultDeps,
): Promise<void> {
  if (batch.queue === ORDER_IMPORTS_DLQ_NAME) {
    for (const message of batch.messages) {
      try {
        await processDeadLetterMessage(message.body, bindings, deps);
        message.ack();
      } catch (error) {
        safeLogError("Dead-letter order-import processing failed; retrying the message.", error);
        message.retry();
      }
    }
    return;
  }

  if (batch.queue !== ORDER_IMPORTS_QUEUE_NAME) {
    console.error("Unexpected queue in the order-import queue handler.");
    for (const message of batch.messages) message.ack();
    return;
  }

  for (const message of batch.messages) {
    try {
      await processImportMessage(message.body, bindings, deps);
      message.ack();
    } catch (error) {
      safeLogError("Order-import batch failed; retrying the message.", error);
      message.retry();
    }
  }
}
