import type { Client } from "pg";
import { z } from "zod";
import {
  deactivateEventSubscription,
  deliverWebhookEvent,
  loadPublishPlan,
  markEventsPublishFailed,
  markEventsPublished,
  recordEventDelivery,
  validateWebhookUrl,
} from "./events";
import { lookupMemberRole, resolveTenantRoute, type TenantRoute } from "./tenant";
import { withTenantDatabase } from "./tenant-db";

export const EVENTS_QUEUE_NAME = "learn-mcp-step-15-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-15-events-dlq";

/**
 * One publish pass for events that are already committed. The tenant envelope
 * is required: background work runs long after the request that started it,
 * and the route is resolved from D1 rather than trusted from the message.
 */
export const eventPublishMessageSchema = z.object({
  tenant: z.object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  }).strict(),
  eventIds: z.array(z.string().uuid()).min(1).max(100),
}).strict();

export type EventPublishMessage = z.infer<typeof eventPublishMessageSchema>;

export type EventQueueBindings = {
  AUTH_DB: D1Database;
  HYPERDRIVE: { connectionString: string };
  HYPERDRIVE_ENTERPRISE_STOCKROOM?: { connectionString: string };
};

export type EventDeliveryInput = {
  url: string;
  secret: string;
  orgId: string;
  event: import("./events").StoredEventRow;
};

export type EventQueueDeps = {
  resolveRoute: (database: D1Database, orgId: string) => Promise<TenantRoute | null>;
  /** Live membership check, re-run at delivery time, never trusted from when the work began. */
  lookupRole: (database: D1Database, userId: string, orgId: string) => Promise<string | null>;
  withDatabase: <T>(
    route: TenantRoute,
    bindings: EventQueueBindings,
    work: (client: Client) => Promise<T>,
  ) => Promise<T>;
  deliver: (input: EventDeliveryInput) => Promise<void>;
};

const defaultDeps: EventQueueDeps = {
  resolveRoute: resolveTenantRoute,
  lookupRole: lookupMemberRole,
  withDatabase: <T>(route: TenantRoute, bindings: EventQueueBindings, work: (client: Client) => Promise<T>) =>
    withTenantDatabase(route, bindings, work),
  deliver: (input) => deliverWebhookEvent(input),
};

export type EventMessageOutcome = "processed" | "skipped";

export type QueueMessageLike = {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

/**
 * Publish one batch of events.
 *
 * Poll subscriptions need no outbound push: the event is already readable
 * with `list_recent_events`, and a push subscription only has somewhere to go
 * while a client holds a live connection. Webhook subscriptions are POSTed to,
 * and each one is re-checked before it is used — a member removed since the
 * event was written must not receive anything more.
 *
 * Transient failures (a timeout, a 5xx) are thrown so the queue retries the
 * message; a delivery that already succeeded is recorded and skipped next
 * time, so retries never duplicate a delivery.
 */
export async function processEventMessage(
  rawBody: unknown,
  bindings: EventQueueBindings,
  deps: EventQueueDeps = defaultDeps,
): Promise<{ outcome: EventMessageOutcome; reason?: string }> {
  const parsed = eventPublishMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    console.error("Discarding an event message that failed schema validation.");
    return { outcome: "skipped" };
  }
  const message = parsed.data;

  const route = await deps.resolveRoute(bindings.AUTH_DB, message.tenant.orgId);
  if (!route) {
    console.error("Discarding an event message with no valid tenant route.");
    return { outcome: "skipped" };
  }

  const plan = await deps.withDatabase(route, bindings, (client) =>
    loadPublishPlan(client, route.orgId, message.eventIds));
  if (plan.events.length === 0) {
    console.warn("Event message matched no outbox rows; nothing to publish.", { orgId: route.orgId });
    return { outcome: "skipped" };
  }

  for (const subscription of plan.subscriptions) {
    if (subscription.deliveryMode !== "webhook") continue;
    if (!subscription.webhookUrl || !subscription.webhookSecret) continue;

    const role = await deps.lookupRole(bindings.AUTH_DB, subscription.userId, route.orgId);
    if (role === null) {
      await deps.withDatabase(route, bindings, (client) =>
        deactivateEventSubscription(client, route.orgId, subscription.subscriptionId));
      console.warn("Skipped delivery to a user who is no longer a member.", {
        orgId: route.orgId,
        subscriptionId: subscription.subscriptionId,
      });
      continue;
    }

    // Validate at send time as well as at subscribe time: the row could have
    // been written before a rule tightened, and the URL is untrusted data.
    const rejection = validateWebhookUrl(subscription.webhookUrl);
    if (rejection) {
      const targets = plan.events.filter((event) => event.eventType === subscription.eventType);
      await deps.withDatabase(route, bindings, async (client) => {
        for (const event of targets) {
          await recordEventDelivery(client, {
            orgId: route.orgId,
            subscriptionId: subscription.subscriptionId,
            eventId: event.eventId,
            status: "failed",
            lastError: rejection,
          });
        }
        await deactivateEventSubscription(client, route.orgId, subscription.subscriptionId);
      });
      console.warn("Deactivated a webhook subscription with an unusable endpoint.", {
        orgId: route.orgId,
        subscriptionId: subscription.subscriptionId,
        rejection,
      });
      continue;
    }

    const alreadyRecorded = plan.alreadyRecorded.get(subscription.subscriptionId) ?? new Set<string>();
    for (const event of plan.events) {
      if (event.eventType !== subscription.eventType) continue;
      if (alreadyRecorded.has(event.eventId)) continue;

      await deps.deliver({
        url: subscription.webhookUrl,
        secret: subscription.webhookSecret,
        orgId: route.orgId,
        event,
      });
      await deps.withDatabase(route, bindings, (client) =>
        recordEventDelivery(client, {
          orgId: route.orgId,
          subscriptionId: subscription.subscriptionId,
          eventId: event.eventId,
          status: "delivered",
        }));
    }
  }

  await deps.withDatabase(route, bindings, (client) =>
    markEventsPublished(client, route.orgId, message.eventIds));
  return { outcome: "processed" };
}

export const DEAD_LETTER_PUBLISH_REASON =
  "Publishing this event failed after several attempts and was moved to the dead-letter queue. The event is still in the outbox and readable with list_recent_events.";

/** Record why publishing gave up. The outbox row itself is never dropped. */
export async function processEventDeadLetterMessage(
  rawBody: unknown,
  bindings: EventQueueBindings,
  deps: EventQueueDeps = defaultDeps,
): Promise<{ outcome: EventMessageOutcome; reason?: string }> {
  const parsed = eventPublishMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    console.error("Discarding a dead-letter event message that failed schema validation.");
    return { outcome: "skipped" };
  }
  const message = parsed.data;

  const route = await deps.resolveRoute(bindings.AUTH_DB, message.tenant.orgId);
  if (!route) {
    console.error("Discarding a dead-letter event message with no valid tenant route.");
    return { outcome: "skipped" };
  }

  await deps.withDatabase(route, bindings, (client) =>
    markEventsPublishFailed(client, route.orgId, message.eventIds, DEAD_LETTER_PUBLISH_REASON));
  return { outcome: "processed" };
}

/**
 * Process a queue batch. Each message is acknowledged or retried on its own,
 * so one failing endpoint never forces good messages in the batch to repeat.
 */
export async function handleEventQueueBatch(
  batch: { queue: string; messages: readonly QueueMessageLike[] },
  bindings: EventQueueBindings,
  deps: EventQueueDeps = defaultDeps,
): Promise<void> {
  if (batch.queue === EVENTS_DLQ_NAME) {
    for (const message of batch.messages) {
      try {
        await processEventDeadLetterMessage(message.body, bindings, deps);
        message.ack();
      } catch (error) {
        console.error("Dead-letter event processing failed; retrying the message.", error);
        message.retry();
      }
    }
    return;
  }

  if (batch.queue !== EVENTS_QUEUE_NAME) {
    console.error("Unexpected queue in the event queue handler.");
    for (const message of batch.messages) message.ack();
    return;
  }

  for (const message of batch.messages) {
    try {
      await processEventMessage(message.body, bindings, deps);
      message.ack();
    } catch (error) {
      console.error("Event publishing failed; retrying the message.", error);
      message.retry();
    }
  }
}
