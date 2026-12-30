import { DurableObject, env } from "cloudflare:workers";
import { z } from "zod";
import { deliveryModes, eventTypeNames, type DeliveryMode, type EventTypeName } from "./events";
import { orderItemsSchema, postgresBigintId } from "./sales";
import { businessDateSchema } from "./input-primitives";
import { tenantObjectName, type TenantContext } from "./tenant";

/** How many write-tool calls one user may make in a rolling minute. */
export const WRITE_LIMIT_PER_MINUTE = 20;
export const WRITE_WINDOW_MS = 60_000;
/** General per-user MCP tool-call budget (reads + writes + task calls). */
export const TOOL_CALL_LIMIT_PER_MINUTE = 120;
export const TOOL_CALL_WINDOW_MS = 60_000;
/** A draft left untouched for a day is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit claim older than this is treated as abandoned, for example after a crash. */
export const SUBMIT_CLAIM_MS = 2 * 60 * 1000;

const draftStorageKey = "draft";
const writeTimestampsStorageKey = "writeTimestamps";
const toolCallTimestampsStorageKey = "toolCallTimestamps";
const eventSubscriptionsStorageKey = "eventSubscriptions";
const eventCursorsStorageKey = "eventCursors";

/** One subscription as this user's object stores it (the row in Neon is the index). */
const storedSubscriptionSchema = z.object({
  subscriptionId: z.string().uuid(),
  eventType: z.enum(eventTypeNames),
  deliveryMode: z.enum(deliveryModes),
  webhookUrl: z.string().nullable(),
  createdAt: z.string(),
});

export type StoredEventSubscription = z.infer<typeof storedSubscriptionSchema>;

export type UpsertEventSubscriptionInput = {
  subscriptionId: string;
  eventType: EventTypeName;
  deliveryMode: DeliveryMode;
  webhookUrl: string | null;
  /** ISO timestamp supplied by the Worker so a read never guesses at time. */
  createdAt: string;
};

export const addToDraftInputSchema = z.object({
  customerId: postgresBigintId.describe("The signed-in company's customer ID for the draft order"),
  orderDate: businessDateSchema.optional().describe("Order date in YYYY-MM-DD format; defaults to today when submitted"),
  items: orderItemsSchema,
}).strict();

export type AddToDraftInput = z.infer<typeof addToDraftInputSchema>;

export const draftViewSchema = z.object({
  customerId: z.string(),
  orderDate: z.iso.date().optional(),
  items: z.array(z.object({
    productId: z.string(),
    quantity: z.number().int(),
  })),
  updatedAt: z.iso.datetime(),
});

export type DraftView = z.infer<typeof draftViewSchema>;

type StoredDraft = {
  customerId: string;
  orderDate?: string;
  items: Array<{ productId: string; quantity: number }>;
  updatedAt: number;
  /** Present only while a submit is in progress. */
  submittingSince?: number;
  submitClaimId?: string;
};

export type ConsumeWriteResult =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export type ConsumeToolCallResult =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export type AddToDraftResult =
  | { ok: true; draft: DraftView }
  | { ok: false; message: string };

export type ClearDraftResult =
  | { ok: true; cleared: boolean }
  | { ok: false; message: string };

export type BeginSubmitResult =
  | { ok: true; draft: DraftView; claimId: string }
  | { ok: false; reason: "empty" | "in_progress" };

function draftView(draft: StoredDraft): DraftView {
  return {
    customerId: draft.customerId,
    ...(draft.orderDate !== undefined ? { orderDate: draft.orderDate } : {}),
    items: draft.items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
    updatedAt: new Date(draft.updatedAt).toISOString(),
  };
}

function claimIsActive(draft: StoredDraft, now: number): boolean {
  return draft.submitClaimId !== undefined
    && draft.submittingSince !== undefined
    && now < draft.submittingSince + SUBMIT_CLAIM_MS;
}

/**
 * One object per signed-in user in one company. It holds the user's draft order
 * and the exact write-tool counter for the rate limit.
 *
 * Every method here touches only this object's storage. Because the platform
 * delivers one event at a time to a single object and holds incoming events
 * while storage work is pending, each read-modify-write below is atomic even
 * for genuinely simultaneous calls. Do not await Neon or other network I/O
 * inside these methods; keep database work in the Worker's tool handlers.
 */
export class UserState extends DurableObject<Env> {
  /**
   * Record a write-tool call and allow it if fewer than 20 were recorded in the
   * last rolling minute. `now` is for tests; MCP tool inputs never carry time.
   */
  async consumeWrite(now: number = Date.now()): Promise<ConsumeWriteResult> {
    const cutoff = now - WRITE_WINDOW_MS;
    const stored = (await this.ctx.storage.get<number[]>(writeTimestampsStorageKey)) ?? [];
    const recent = stored.filter((timestamp) => timestamp > cutoff && timestamp <= now);
    if (recent.length >= WRITE_LIMIT_PER_MINUTE) {
      if (recent.length !== stored.length) {
        await this.ctx.storage.put(writeTimestampsStorageKey, recent);
      }
      const oldest = Math.min(...recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_WINDOW_MS - now) / 1000)),
      };
    }
    recent.push(now);
    await this.ctx.storage.put(writeTimestampsStorageKey, recent);
    return { allowed: true };
  }

  /**
   * Record one MCP tool/task call for this user. This is the general per-user
   * limit: it covers read tools and task handlers that do not consume the
   * stricter write budget.
   */
  async consumeToolCall(now: number = Date.now()): Promise<ConsumeToolCallResult> {
    const cutoff = now - TOOL_CALL_WINDOW_MS;
    const stored = (await this.ctx.storage.get<number[]>(toolCallTimestampsStorageKey)) ?? [];
    const recent = stored.filter((timestamp) => timestamp > cutoff && timestamp <= now);
    if (recent.length >= TOOL_CALL_LIMIT_PER_MINUTE) {
      if (recent.length !== stored.length) {
        await this.ctx.storage.put(toolCallTimestampsStorageKey, recent);
      }
      const oldest = Math.min(...recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + TOOL_CALL_WINDOW_MS - now) / 1000)),
      };
    }
    recent.push(now);
    await this.ctx.storage.put(toolCallTimestampsStorageKey, recent);
    return { allowed: true };
  }

  async getDraft(): Promise<DraftView | null> {
    const draft = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    return draft ? draftView(draft) : null;
  }

  async addDraftItems(input: AddToDraftInput, now: number = Date.now()): Promise<AddToDraftResult> {
    const validated = addToDraftInputSchema.parse(input);
    const existing = await this.ctx.storage.get<StoredDraft>(draftStorageKey);

    if (existing && claimIsActive(existing, now)) {
      return {
        ok: false,
        message: "An order is already being submitted from this draft. Wait for it to finish before changing the draft.",
      };
    }
    if (existing && existing.customerId !== validated.customerId) {
      return {
        ok: false,
        message: `This draft is for customer ${existing.customerId}. Clear the draft before starting an order for customer ${validated.customerId}.`,
      };
    }

    const items = existing ? existing.items.map((item) => ({ ...item })) : [];
    for (const item of validated.items) {
      const current = items.find((line) => line.productId === item.productId);
      if (!current) {
        if (items.length >= 50) {
          return { ok: false, message: "A draft can hold at most 50 distinct products." };
        }
        items.push({ productId: item.productId, quantity: item.quantity });
        continue;
      }
      const quantity = current.quantity + item.quantity;
      if (quantity > 10_000) {
        return {
          ok: false,
          message: `Product ${item.productId} would have ${quantity} units in the draft; the limit is 10,000 per product.`,
        };
      }
      current.quantity = quantity;
    }

    const orderDate = validated.orderDate ?? existing?.orderDate;
    const draft: StoredDraft = {
      customerId: validated.customerId,
      ...(orderDate !== undefined ? { orderDate } : {}),
      items,
      updatedAt: now,
    };
    await this.ctx.storage.put(draftStorageKey, draft);
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    return { ok: true, draft: draftView(draft) };
  }

  async clearDraft(now: number = Date.now()): Promise<ClearDraftResult> {
    const existing = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    if (existing && claimIsActive(existing, now)) {
      return {
        ok: false,
        message: "An order is being submitted from this draft. Wait for it to finish before clearing the draft.",
      };
    }
    await this.ctx.storage.delete(draftStorageKey);
    await this.ctx.storage.deleteAlarm();
    return { ok: true, cleared: existing !== undefined };
  }

  /**
   * Claim the draft for one submit. A second simultaneous submit gets
   * `in_progress`, and a claim older than SUBMIT_CLAIM_MS can be taken over.
   */
  async beginSubmit(now: number = Date.now()): Promise<BeginSubmitResult> {
    const existing = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    if (!existing) return { ok: false, reason: "empty" };
    if (claimIsActive(existing, now)) return { ok: false, reason: "in_progress" };

    const claimId = crypto.randomUUID();
    const draft: StoredDraft = { ...existing, submittingSince: now, submitClaimId: claimId };
    await this.ctx.storage.put(draftStorageKey, draft);
    return { ok: true, draft: draftView(draft), claimId };
  }

  /** Clear the draft only when the submit that saved the order still owns the claim. */
  async finishSubmit(claimId: string): Promise<{ cleared: boolean }> {
    const existing = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    if (!existing || existing.submitClaimId !== claimId) return { cleared: false };
    await this.ctx.storage.delete(draftStorageKey);
    await this.ctx.storage.deleteAlarm();
    return { cleared: true };
  }

  /** Release a failed submit's claim without changing the draft or its expiry. */
  async cancelSubmit(claimId: string): Promise<{ released: boolean }> {
    const existing = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    if (!existing || existing.submitClaimId !== claimId) return { released: false };
    const draft: StoredDraft = {
      customerId: existing.customerId,
      ...(existing.orderDate !== undefined ? { orderDate: existing.orderDate } : {}),
      items: existing.items,
      updatedAt: existing.updatedAt,
    };
    await this.ctx.storage.put(draftStorageKey, draft);
    return { released: true };
  }

  /**
   * The subscriptions this user owns in this company. The copy exists so a
   * tool can show a user their own subscriptions without reading the shared
   * fanout index, and so the cursor this user acked stays private to them.
   */
  async listEventSubscriptions(): Promise<StoredEventSubscription[]> {
    const stored = await this.ctx.storage.get<unknown>(eventSubscriptionsStorageKey);
    if (!Array.isArray(stored)) return [];
    // Parse on read: a malformed or older value must not crash a tool call.
    return stored
      .map((value) => storedSubscriptionSchema.safeParse(value))
      .filter((result): result is { success: true; data: StoredEventSubscription } => result.success)
      .map((result) => result.data);
  }

  /**
   * Remember one subscription after the Worker has written the fanout row in
   * Neon. `subscriptionId` comes from that insert, never from tool input, so a
   * user cannot point their copy at somebody else's subscription.
   */
  async upsertEventSubscription(input: UpsertEventSubscriptionInput): Promise<StoredEventSubscription> {
    const validated = storedSubscriptionSchema.parse(input);
    const existing = await this.listEventSubscriptions();
    const kept = existing.filter((entry) => entry.subscriptionId !== validated.subscriptionId);
    await this.ctx.storage.put(eventSubscriptionsStorageKey, [...kept, validated]);
    return validated;
  }

  /** Drop one of this user's subscriptions from the copy kept here. */
  async removeEventSubscription(subscriptionId: string): Promise<{ removed: boolean }> {
    const existing = await this.listEventSubscriptions();
    const kept = existing.filter((entry) => entry.subscriptionId !== subscriptionId);
    if (kept.length === existing.length) return { removed: false };
    await this.ctx.storage.put(eventSubscriptionsStorageKey, kept);
    return { removed: true };
  }

  /**
   * Record the newest event this user has been handed for one subscription, so
   * the next `list_recent_events` call can start from there. Acks are stamped
   * with the time they arrive, so an out-of-order ack can never rewind a newer
   * cursor (event IDs are random UUIDs, so they cannot be compared).
   */
  async ackEventCursor(
    subscriptionId: string,
    eventId: string,
    now: number = Date.now(),
  ): Promise<{ cursor: string }> {
    const stored = (await this.ctx.storage.get<Record<string, { eventId: string; at: number }>>(
      eventCursorsStorageKey,
    )) ?? {};
    const current = stored[subscriptionId];
    if (current && current.at > now) return { cursor: current.eventId };
    stored[subscriptionId] = { eventId, at: now };
    await this.ctx.storage.put(eventCursorsStorageKey, stored);
    return { cursor: eventId };
  }

  /** The cursor this user last acked for one subscription, if any. */
  async getEventCursor(subscriptionId: string): Promise<string | null> {
    const stored = (await this.ctx.storage.get<Record<string, { eventId: string; at: number }>>(
      eventCursorsStorageKey,
    )) ?? {};
    return stored[subscriptionId]?.eventId ?? null;
  }

  /** Delete a draft left untouched for 24 hours; reschedule if a later touch moved its expiry. */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<StoredDraft>(draftStorageKey);
    if (!draft) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const expiresAt = draft.updatedAt + DRAFT_TTL_MS;
    if (expiresAt > Date.now()) {
      await this.ctx.storage.setAlarm(expiresAt);
      return;
    }
    await this.ctx.storage.delete(draftStorageKey);
    await this.ctx.storage.deleteAlarm();
  }
}

/**
 * The binding names this Worker as a string, so generated types leave its
 * namespace untyped; this alias restores the RPC methods of UserState.
 */
export type UserStateStub = DurableObjectStub<UserState>;

/**
 * Get the signed-in user's object. The name comes only from the verified
 * company and user IDs resolved from the token and live membership records,
 * never from tool input, so one user cannot address another user's state.
 */
export function userStateStub(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  bindings: Pick<Env, "USER_STATE"> = env,
): UserStateStub {
  return bindings.USER_STATE.getByName(tenantObjectName(tenant)) as UserStateStub;
}

export type WriteLimitResult =
  | { allowed: true }
  | { allowed: false; message: string };

/** Check and count one write-tool call for this user in their object. */
export async function checkWriteRateLimit(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  bindings: Pick<Env, "USER_STATE"> = env,
): Promise<WriteLimitResult> {
  const result = await userStateStub(tenant, bindings).consumeWrite();
  if (result.allowed) return { allowed: true };
  const seconds = result.retryAfterSeconds;
  return {
    allowed: false,
    message: `Rate limit reached: at most ${WRITE_LIMIT_PER_MINUTE} write calls per user per minute. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
  };
}

export type DraftSubmission<T> =
  | { status: "submitted"; order: T }
  | { status: "empty" }
  | { status: "in_progress" };

/**
 * Claim the draft, save the order, and clear the draft only after the save
 * succeeds. If saving fails, release the claim and keep the draft so the user
 * can correct it. `saveOrder` is supplied by the tool handler, which keeps all
 * database access in the Worker and makes this flow testable without Neon.
 */
export async function submitDraft<T>(
  stub: UserStateStub,
  saveOrder: (draft: DraftView) => Promise<T>,
): Promise<DraftSubmission<T>> {
  const begun = await stub.beginSubmit();
  if (!begun.ok) return { status: begun.reason };
  try {
    const order = await saveOrder(begun.draft);
    await stub.finishSubmit(begun.claimId);
    return { status: "submitted", order };
  } catch (error) {
    await stub.cancelSubmit(begun.claimId).catch(() => undefined);
    throw error;
  }
}

export type ToolLimitResult =
  | { allowed: true }
  | { allowed: false; message: string; retryAfterSeconds: number };

/** Check and count one MCP tool/task call for this user. */
export async function checkToolRateLimit(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  bindings: Pick<Env, "USER_STATE"> = env,
): Promise<ToolLimitResult> {
  const result = await userStateStub(tenant, bindings).consumeToolCall();
  if (result.allowed) return { allowed: true };
  const seconds = result.retryAfterSeconds;
  return {
    allowed: false,
    retryAfterSeconds: seconds,
    message: `Rate limit reached: at most ${TOOL_CALL_LIMIT_PER_MINUTE} tool calls per user per minute. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
  };
}
