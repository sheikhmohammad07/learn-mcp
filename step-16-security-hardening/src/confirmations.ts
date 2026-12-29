import { createHash, timingSafeEqual } from "node:crypto";
import { acceptedContent, createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

export const CONFIRMATION_TTL_SECONDS = 10 * 60; // 10 minutes (short expiry)

export type ConfirmationPayload = {
  v: 1;
  tool: string;
  orgId: string;
  userId: string;
  argsHash: string;
  summary: string;
  confirmWord: string;
  issuedAt: string;
};

export type PendingConfirmation = {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  /** The exact value the user must type to confirm. */
  confirmWord: string;
  /** Human label shown to the user (e.g. "the word DELETE"). */
  confirmLabel: string;
};

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableJson(obj[k])).join(",") + "}";
}

export function hashArgs(args: Record<string, unknown>): string {
  return createHash("sha256").update(stableJson(args)).digest("hex");
}

function bindString(payload: Pick<ConfirmationPayload, "tool" | "orgId" | "userId" | "argsHash">): string {
  // Exactly what our bind function puts in:
  // The codec stores a keyed HMAC tag of this string (not the raw string).
  // We bind the confirmation to: tool name + company (org) + user + canonical hash of the tool arguments.
  // Expiry is enforced separately by the codec's ttlSeconds option.
  return "v1|tool=" + payload.tool + "|org=" + payload.orgId + "|user=" + payload.userId + "|args=" + payload.argsHash;
}

export function makeConfirmationCodec(tenant: TenantContext, toolName: string, argsHash: string, key: string, ttlSeconds = CONFIRMATION_TTL_SECONDS) {
  return createRequestStateCodec<ConfirmationPayload>({
    key,
    ttlSeconds,
    bind: () => bindString({ tool: toolName, orgId: tenant.orgId, userId: tenant.userId, argsHash }),
  });
}

export async function mintConfirmation(
  tenant: TenantContext,
  pending: PendingConfirmation,
  key: string,
  ttlSeconds = CONFIRMATION_TTL_SECONDS,
): Promise<string> {
  const argsHash = hashArgs(pending.args);
  const codec = makeConfirmationCodec(tenant, pending.tool, argsHash, key, ttlSeconds);
  const payload: ConfirmationPayload = {
    v: 1,
    tool: pending.tool,
    orgId: tenant.orgId,
    userId: tenant.userId,
    argsHash,
    summary: pending.summary,
    confirmWord: pending.confirmWord,
    issuedAt: new Date().toISOString(),
  };
  // bind is configured, so mint() requires a ctx arg; our bind ignores ctx and uses
  // the captured tenant/tool/argsHash, so a minimal placeholder is safe.
  return await codec.mint(payload, {} as never);
}

export async function verifyConfirmationToken(
  tenant: TenantContext,
  toolName: string,
  args: Record<string, unknown>,
  token: string,
  key: string,
): Promise<{ ok: true; payload: ConfirmationPayload } | { ok: false; message: string }> {
  const argsHash = hashArgs(args);
  const codec = makeConfirmationCodec(tenant, toolName, argsHash, key);
  let payload: ConfirmationPayload;
  try {
    payload = await codec.verify(token, {} as never);
  } catch {
    return {
      ok: false,
      message:
        "Confirmation is missing, invalid, expired, or does not match this user, company, tool, or arguments. Request the action again to get a new confirmation.",
    };
  }
  // Defense in depth: verify payload fields match the current tenant/tool/args.
  if (
    payload.v !== 1 ||
    payload.tool !== toolName ||
    payload.orgId !== tenant.orgId ||
    payload.userId !== tenant.userId ||
    payload.argsHash !== argsHash
  ) {
    return {
      ok: false,
      message: "Confirmation does not match this user, company, tool, or arguments. Request the action again.",
    };
  }
  return { ok: true, payload };
}

const confirmationSchema = z.object({
  confirm: z.string().trim().min(1).max(200),
}).strict();

export function confirmationMatches(typed: string, expected: string): boolean {
  const a = Buffer.from(typed.trim());
  const b = Buffer.from(expected.trim());
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function supportsFormElicitation(ctx: unknown): boolean {
  // On protocol 2026-07-28 the client declares capabilities per request in the
  // _meta envelope, which SDK v2 lifts to ctx.mcpReq.envelope. Fall back to
  // getClientCapabilities for 2025-era connections and unit tests.
  const anyCtx = ctx as {
    mcpReq?: { envelope?: Record<string, unknown>; _meta?: Record<string, unknown> };
    server?: { getClientCapabilities?: () => unknown };
    getClientCapabilities?: () => unknown;
  } | undefined;
  const envelopeCaps = anyCtx?.mcpReq?.envelope?.["io.modelcontextprotocol/clientCapabilities"]
    ?? anyCtx?.mcpReq?._meta?.["io.modelcontextprotocol/clientCapabilities"];
  const server = anyCtx?.server ?? anyCtx;
  const caps = (envelopeCaps ?? server?.getClientCapabilities?.() ?? anyCtx?.getClientCapabilities?.()) as
    | { elicitation?: unknown }
    | undefined;
  const elicitation = caps?.elicitation;
  if (!elicitation || typeof elicitation !== "object" || Array.isArray(elicitation)) return false;
  // Same rule the SDK uses to allow form elicitation: an explicit `form` key, or
  // a bare `elicitation: {}` (no mode sub-capabilities declared).
  return "form" in elicitation || !("url" in elicitation);
}

export function buildConfirmationInputRequired(pending: PendingConfirmation, requestState: string) {
  return inputRequired({
    inputRequests: {
      confirm: inputRequired.elicit({
        message:
          pending.summary + "\n\n" +
          "This action is irreversible. To confirm, type " + pending.confirmLabel + " exactly. " +
          "If you do not want to continue, cancel/decline this form. Never enter passwords, tokens, or payment details.",
        // Elicitation forms only allow flat primitive JSON Schema without
        // extra object keywords such as additionalProperties (no .strict()).
        requestedSchema: z.object({
          confirm: z.string().min(1).max(200).describe("Type " + pending.confirmLabel + " exactly to confirm."),
        }),
      }),
    },
    requestState,
  });
}

export function readConfirmationResponse(
  inputResponses: unknown,
  expectedWord: string,
): { confirmed: true } | { confirmed: false; message: string } {
  const parsed = acceptedContent(inputResponses as Record<string, unknown> | undefined, "confirm", confirmationSchema);
  if (!parsed) {
    return { confirmed: false, message: "Action cancelled. No changes were made because confirmation was not provided." };
  }
  if (!confirmationMatches(parsed.confirm, expectedWord)) {
    return { confirmed: false, message: "Action cancelled. The confirmation value did not match, so no changes were made." };
  }
  return { confirmed: true };
}

export function pendingConfirmationError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function confirmationTokenResult(summary: string, token: string, confirmLabel: string) {
  const text =
    summary + "\n\n" +
    "Confirmation required before taking this action. No changes have been made yet. " +
    "Ask the user to approve, then call this same tool again with confirmationToken set to the sealed token below. " +
    "Sealed confirmationToken: " + token + "\n" +
    "The token is bound to this company, this user, this tool, and these exact arguments, and it expires in " + Math.floor(CONFIRMATION_TTL_SECONDS / 60) + " minutes. " +
    "The confirmation word for this action is " + confirmLabel + ". Never share passwords, tokens, or payment details.";
  return {
    // isError: true means "not executed" here (confirmationRequired distinguishes
    // it from a failure) and keeps tools with a strict outputSchema from
    // rejecting the confirmation payload as invalid tool output.
    isError: true,
    content: [{ type: "text" as const, text }],
    structuredContent: {
      confirmationRequired: true as const,
      confirmationToken: token,
      confirmLabel,
      summary,
      expiresInSeconds: CONFIRMATION_TTL_SECONDS,
    },
  };
}
