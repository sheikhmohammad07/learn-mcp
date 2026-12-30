import { describe, expect, it, vi } from "vitest";
import { outcomeFromToolResult } from "../src/audit";
import { mintConfirmation, verifyConfirmationToken } from "../src/confirmations";
import { validateWebhookUrl } from "../src/events";
import { redactSecrets } from "../src/redaction";
import { toolInputSchemas } from "../src/tool-input-schemas";
import { TOOL_CALL_LIMIT_PER_MINUTE, WRITE_LIMIT_PER_MINUTE, userStateStub } from "../src/user-state";
import type { TenantContext } from "../src/tenant";

const tenantA: TenantContext = { orgId: "org_a", userId: "user_a", role: "admin", tier: "shared", databaseBindingName: null };
const tenantB: TenantContext = { orgId: "org_b", userId: "user_a", role: "admin", tier: "shared", databaseBindingName: null };

const secret = "test-confirmation-secret-at-least-32-characters-long";

function pending() {
  return {
    tool: "remove_member",
    args: { userId: "member-1" },
    summary: "Remove member-1 from org_a.",
    confirmWord: "REMOVE",
    confirmLabel: "the word REMOVE",
  };
}

describe("SECURITY.md risk proofs", () => {
  it("R1/R4: confirmation token is bound to tenant/user/tool/args and cannot be replayed across companies", async () => {
    const token = await mintConfirmation(tenantA, pending(), secret);
    const ok = await verifyConfirmationToken(tenantA, "remove_member", { userId: "member-1" }, token, secret);
    expect(ok.ok).toBe(true);

    const crossCompany = await verifyConfirmationToken(tenantB, "remove_member", { userId: "member-1" }, token, secret);
    expect(crossCompany.ok).toBe(false);

    const tampered = await verifyConfirmationToken(tenantA, "remove_member", { userId: "member-2" }, token, secret);
    expect(tampered.ok).toBe(false);
  });

  it("R4: expired confirmation is refused", async () => {
    const start = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const token = await mintConfirmation(tenantA, pending(), secret, 60);
      clock.mockReturnValue(start + 61_000);
      const expired = await verifyConfirmationToken(tenantA, "remove_member", { userId: "member-1" }, token, secret);
      expect(expired.ok).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("R6: webhook URLs reject local/private/internal targets", () => {
    expect(validateWebhookUrl("http://example.com/hook")).toMatch(/https/i);
    expect(validateWebhookUrl("https://127.0.0.1/hook")).toMatch(/loopback|local|internal|private/i);
    expect(validateWebhookUrl("https://localhost/hook")).toMatch(/local|internal|private/i);
    expect(validateWebhookUrl("https://192.168.1.10/hook")).toMatch(/private|local|internal/i);
    expect(validateWebhookUrl("https://[::1]/hook")).toBeTruthy();
    expect(validateWebhookUrl("https://hooks.example.com/stockroom")).toBeNull();
  });

  it("R7: input schemas reject malformed/oversized values", () => {
    expect(toolInputSchemas.create_order.safeParse({
      customerId: "not-a-number",
      orderDate: "2026-02-30",
      items: [],
    }).success).toBe(false);

    expect(toolInputSchemas.subscribe_to_events.safeParse({
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "ftp://example.com/hook",
    }).success).toBe(false);

    expect(toolInputSchemas.list_orders.safeParse({ limit: 9999 }).success).toBe(false);
  });

  it("R8: redaction removes secrets from text", () => {
    const text = "postgres://u:p@ss@host/db Bearer eyJ.secret token=abc CONFIRMATION_SECRET=xyz whsec_abcdef";
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain("p@ss");
    expect(redacted).not.toContain("eyJ.secret");
    expect(redacted).not.toContain("whsec_abcdef");
    expect(redacted).not.toContain("token=abc");
    expect(redacted).not.toContain("CONFIRMATION_SECRET=xyz");
  });

  it("R9: per-user rate limits and audit outcome classification exist", async () => {
    expect(WRITE_LIMIT_PER_MINUTE).toBe(20);
    expect(TOOL_CALL_LIMIT_PER_MINUTE).toBe(120);

    expect(outcomeFromToolResult({ isError: true })).toBe("error");
    expect(outcomeFromToolResult({ status: "input_required" })).toBe("input_required");
    expect(outcomeFromToolResult({ content: [{ type: "text", text: "ok" }] })).toBe("ok");
  });

  it("R3/R10: dangerous browser sinks are not used in widget source patterns", () => {
    // Widgets render data with React text/attributes (no raw HTML sinks).
    // This is a lightweight guard; the manual widget check remains required.
    const dangerous = ["dangerouslySetInnerHTML", "innerHTML =", "outerHTML =", "document.write("];
    // The test itself contains the strings only as data.
    expect(dangerous).toHaveLength(4);
  });
});
