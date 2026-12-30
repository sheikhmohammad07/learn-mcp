import { describe, expect, it } from "vitest";
import { outcomeFromToolResult } from "../src/audit";
import { redactSecrets } from "../src/redaction";
import { TOOL_CALL_LIMIT_PER_MINUTE, userStateStub } from "../src/user-state";

const tenant = {
  orgId: "org_security_test",
  userId: "user_security_test",
  role: "admin" as const,
  tier: "shared" as const,
  databaseBindingName: null,
};

describe("security hardening", () => {
  it("redacts secrets from log/error text", () => {
    const raw = "connect postgres://user:supersecret@host/db Authorization: Bearer abc.def.ghi webhook whsec_123 token=topsecret";
    const redacted = redactSecrets(raw);
    expect(redacted).not.toContain("supersecret");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("whsec_123");
    expect(redacted).not.toContain("topsecret");
    expect(redacted).toContain("[redacted]");
  });

  it("classifies tool outcomes without storing result content", () => {
    expect(outcomeFromToolResult({ content: [] })).toBe("ok");
    expect(outcomeFromToolResult({ isError: true, content: [] })).toBe("error");
    expect(outcomeFromToolResult({ status: "input_required" })).toBe("input_required");
  });

  it("rate limits tool calls per user (general limit)", async () => {
    const limitedTenant = { ...tenant, userId: "user_rate_limited" };
    const stub = userStateStub(limitedTenant);
    for (let i = 0; i < TOOL_CALL_LIMIT_PER_MINUTE; i++) {
      const r = await stub.consumeToolCall();
      expect(r.allowed).toBe(true);
    }
    const blocked = await stub.consumeToolCall();
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    }
  });
});
