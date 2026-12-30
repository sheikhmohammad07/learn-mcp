import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONFIRMATION_TTL_SECONDS,
  buildConfirmationInputRequired,
  hashArgs,
  mintConfirmation,
  readConfirmationResponse,
  supportsFormElicitation,
  verifyConfirmationToken,
} from "../src/confirmations";
import type { CompanyPlaybookLoader } from "../src/skills";
import { makeMcpHandler } from "../src/index";
import type { TenantContext } from "../src/tenant";
import { userStateStub } from "../src/user-state";

const SECRET = "test-confirmation-secret-at-least-32-characters-long";
const OTHER_SECRET = "another-test-secret-that-is-also-long-enough-32";

const FORM_CAPS = { elicitation: { form: {} } };

function tenant(userId: string, orgId = "company-a", role: "owner" | "admin" | "member" = "admin"): TenantContext {
  return { orgId, userId, role, tier: "shared", databaseBindingName: null };
}

const playbookLoader: CompanyPlaybookLoader = async () => ({
  playbook: { monthlySalesTarget: 0, productTerms: "", signOffSteps: [] },
  currency: "USD",
});

type InputRequestEntry = {
  method?: string;
  params?: { message?: string; mode?: string; requestedSchema?: { properties?: Record<string, unknown> } };
};

type McpResult = {
  resultType?: string;
  inputRequests?: Record<string, InputRequestEntry>;
  requestState?: string;
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

/** Call one MCP method on a fresh stateless handler, as the Worker does per request. */
async function rpc(
  tenantContext: TenantContext,
  method: string,
  params: Record<string, unknown> = {},
  options: { clientCapabilities?: Record<string, unknown>; topLevelParams?: Record<string, unknown> } = {},
) {
  const handler = makeMcpHandler(tenantContext, playbookLoader, async () => {});
  const response = await handler.fetch(new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "localhost",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        ...options.topLevelParams,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": options.clientCapabilities ?? {},
        },
      },
    }),
  }), {
    authInfo: {
      token: "confirmation-test-token",
      clientId: "confirmation-test",
      scopes: ["mcp:tools", "stockroom:read", "stockroom:write", "stockroom:admin"],
      resource: new URL("http://localhost/mcp"),
      extra: { props: tenantContext },
    },
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text) as {
    result?: McpResult;
    error?: { code?: number; message?: string; data?: unknown };
  };
  return { response, text, payload };
}

async function callTool(
  tenantContext: TenantContext,
  name: string,
  args: Record<string, unknown> = {},
  options: { clientCapabilities?: Record<string, unknown>; topLevelParams?: Record<string, unknown> } = {},
) {
  return rpc(tenantContext, "tools/call", { name, arguments: args }, options);
}

function acceptForm(typed: string) {
  return { confirm: { action: "accept", content: { confirm: typed } } };
}

function tamper(token: string): string {
  // Flip a middle character, never the last one: the final base64url character
  // carries unused padding bits, so changing it can decode to the same MAC bytes.
  const index = Math.floor(token.length / 2);
  const current = token[index];
  return token.slice(0, index) + (current === "A" ? "B" : "A") + token.slice(index + 1);
}

async function seedDraft(t: TenantContext) {
  const added = await userStateStub(t).addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 2 }] });
  expect(added.ok).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Sealed confirmation state (codec + bind)", () => {
  const pending = {
    tool: "remove_member",
    args: { email: "member@example.com" },
    summary: "Remove member@example.com from the company.",
    confirmWord: "REMOVE",
    confirmLabel: 'the word "REMOVE"',
  };

  it("round-trips a valid token and ignores argument key order", async () => {
    const t = tenant("user-1", "company-a");
    const token = await mintConfirmation(t, pending, SECRET);
    expect(typeof token).toBe("string");

    const ok = await verifyConfirmationToken(t, "remove_member", { email: "member@example.com" }, token, SECRET);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.payload.orgId).toBe("company-a");
      expect(ok.payload.userId).toBe("user-1");
      expect(ok.payload.tool).toBe("remove_member");
    }

    const reordered = await verifyConfirmationToken(
      t,
      "add_policy_document",
      { title: "B", documentId: "d" },
      await mintConfirmation(t, { ...pending, tool: "add_policy_document", args: { documentId: "d", title: "B" } }, SECRET),
      SECRET,
    );
    expect(reordered.ok).toBe(true);
    expect(hashArgs({ b: 1, a: 2 })).toBe(hashArgs({ a: 2, b: 1 }));
  });

  it("refuses missing, malformed, tampered, and wrong-secret tokens", async () => {
    const t = tenant("user-1");
    const token = await mintConfirmation(t, pending, SECRET);
    for (const bad of ["", "not-a-token", "mcp.rs." + token.slice(7, -4) + "AAAA", tamper(token)]) {
      const result = await verifyConfirmationToken(t, "remove_member", pending.args, bad, SECRET);
      expect(result.ok).toBe(false);
    }
    expect((await verifyConfirmationToken(t, "remove_member", pending.args, token, OTHER_SECRET)).ok).toBe(false);
  });

  it("refuses an expired token after its TTL passes", async () => {
    const t = tenant("user-1");
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const token = await mintConfirmation(t, pending, SECRET, 60);

    clock.mockReturnValue(start + 59_000);
    expect((await verifyConfirmationToken(t, "remove_member", pending.args, token, SECRET)).ok).toBe(true);

    clock.mockReturnValue(start + 61_000);
    expect((await verifyConfirmationToken(t, "remove_member", pending.args, token, SECRET)).ok).toBe(false);
    expect(CONFIRMATION_TTL_SECONDS).toBeLessThanOrEqual(15 * 60);
  });

  it("refuses changed arguments, wrong tool name, another company, and another user", async () => {
    const owner = tenant("user-1", "company-a");
    const token = await mintConfirmation(owner, pending, SECRET);

    expect((await verifyConfirmationToken(owner, "remove_member", { email: "other@example.com" }, token, SECRET)).ok).toBe(false);
    expect((await verifyConfirmationToken(owner, "clear_draft", pending.args, token, SECRET)).ok).toBe(false);
    // Same user ID, different company: company comes from verified tenant, not token payload alone.
    expect((await verifyConfirmationToken(tenant("user-1", "company-b"), "remove_member", pending.args, token, SECRET)).ok).toBe(false);
    // Same company, different user (even another admin).
    expect((await verifyConfirmationToken(tenant("user-2", "company-a"), "remove_member", pending.args, token, SECRET)).ok).toBe(false);
  });

  it("builds a form elicitation that names the action and never asks for secrets", () => {
    const built = buildConfirmationInputRequired(pending, "sealed.state.value") as unknown as {
      resultType: string;
      requestState: string;
      inputRequests: Record<string, InputRequestEntry>;
    };
    expect(built.resultType).toBe("input_required");
    expect(built.requestState).toBe("sealed.state.value");
    const confirm = built.inputRequests.confirm;
    expect(confirm?.method).toBe("elicitation/create");
    expect(confirm?.params?.mode).toBe("form");
    expect(confirm?.params?.message).toContain(pending.summary);
    expect(confirm?.params?.message).toContain("REMOVE");
    expect(confirm?.params?.message).toContain("Never enter passwords, tokens, or payment details");
    expect(Object.keys(confirm?.params?.requestedSchema?.properties ?? {})).toEqual(["confirm"]);
  });

  it("reads only accepted form responses with the exact confirmation word", () => {
    expect(readConfirmationResponse(acceptForm("CLEAR"), "CLEAR").confirmed).toBe(true);
    expect(readConfirmationResponse(acceptForm("  CLEAR  "), "CLEAR").confirmed).toBe(true);
    expect(readConfirmationResponse(acceptForm("clear"), "CLEAR").confirmed).toBe(false);
    expect(readConfirmationResponse(acceptForm("yes"), "CLEAR").confirmed).toBe(false);
    expect(readConfirmationResponse({ confirm: { action: "decline" } }, "CLEAR").confirmed).toBe(false);
    expect(readConfirmationResponse({ confirm: { action: "cancel" } }, "CLEAR").confirmed).toBe(false);
    expect(readConfirmationResponse({}, "CLEAR").confirmed).toBe(false);
  });

  it("detects form elicitation support from per-request client capabilities", () => {
    const ctx = (caps: Record<string, unknown>) => ({ mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": caps } } });
    expect(supportsFormElicitation(ctx({}))).toBe(false);
    expect(supportsFormElicitation(ctx({ elicitation: {} }))).toBe(true);
    expect(supportsFormElicitation(ctx({ elicitation: { form: {} } }))).toBe(true);
    expect(supportsFormElicitation(ctx({ elicitation: { form: {}, url: {} } }))).toBe(true);
    expect(supportsFormElicitation(ctx({ elicitation: { url: {} } }))).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
  });
});

describe("Destructive tool confirmations over MCP", () => {
  const tools: Array<{ name: string; args: Record<string, unknown>; word: string; role?: "owner" | "admin" | "member" }> = [
    { name: "add_policy_document", args: { documentId: "discounts", title: "Discounts", content: "# Discounts\n\n1. Max 10%.\n" }, word: "REPLACE" },
    { name: "clear_draft", args: {}, word: "CLEAR" },
    { name: "remove_member", args: { email: "member@example.com" }, word: "REMOVE" },
    {
      name: "bulk_import_orders",
      args: { csv: "order_date,customer_email,product_sku,quantity\n2026-12-01,buyer@example.com,SKU-1,2\n" },
      word: "IMPORT",
    },
    { name: "unsubscribe_from_events", args: { subscriptionId: "11111111-1111-4111-8111-111111111111" }, word: "UNSUBSCRIBE" },
  ];

  for (const item of tools) {
    it(`${item.name}: asks first (form elicitation or token fallback) and refuses bad tokens without acting`, async () => {
      const t = tenant("gate-" + item.name, "company-gate", "admin");

      // 1. Client with form elicitation gets input_required + form + sealed requestState.
      const elicited = await callTool(t, item.name, item.args, { clientCapabilities: FORM_CAPS });
      const elicitedResult = elicited.payload.result;
      expect(elicitedResult?.resultType).toBe("input_required");
      expect(elicitedResult?.requestState).toEqual(expect.any(String));
      const confirmReq = elicitedResult?.inputRequests?.confirm;
      expect(confirmReq?.method).toBe("elicitation/create");
      expect(confirmReq?.params?.mode).toBe("form");
      expect(confirmReq?.params?.message).toContain(item.word);
      expect(Object.keys(confirmReq?.params?.requestedSchema?.properties ?? {})).toEqual(["confirm"]);

      // 2. Client without elicitation gets the two-call summary + sealed confirmationToken.
      const fallback = await callTool(t, item.name, item.args);
      expect(fallback.payload.result?.structuredContent?.confirmationRequired).toBe(true);
      const token = fallback.payload.result?.structuredContent?.confirmationToken;
      expect(typeof token).toBe("string");

      // 3. Bogus or tampered tokens are refused before touching databases, queues, or auth.
      for (const badToken of [tamper(token as string), "garbage-token"]) {
        const refused = await callTool(t, item.name, { ...item.args, confirmationToken: badToken });
        expect(refused.payload.result?.isError).toBe(true);
        expect(refused.payload.result?.structuredContent?.confirmationRequired).not.toBe(true);
        expect(refused.payload.result?.content?.[0]?.text).toMatch(/Confirmation is missing, invalid, expired, or does not match/);
      }
    });
  }

  it("clear_draft: two-call fallback clears only after sending the sealed token back", async () => {
    const t = tenant("fallback-clear", "company-a");
    await seedDraft(t);

    const first = await callTool(t, "clear_draft");
    const token = first.payload.result?.structuredContent?.confirmationToken as string;
    expect(first.payload.result?.content?.[0]?.text).toContain(token);
    expect(await userStateStub(t).getDraft()).not.toBeNull();

    const second = await callTool(t, "clear_draft", { confirmationToken: token });
    expect(second.payload.result?.isError).not.toBe(true);
    expect(second.payload.result?.structuredContent).toEqual({ cleared: true });
    expect(await userStateStub(t).getDraft()).toBeNull();
  });

  it("clear_draft: form elicitation clears only after accept with the exact word and valid requestState", async () => {
    const t = tenant("elicit-clear", "company-a");
    await seedDraft(t);

    const first = await callTool(t, "clear_draft", {}, { clientCapabilities: FORM_CAPS });
    const requestState = first.payload.result?.requestState as string;
    expect(requestState).toEqual(expect.any(String));
    expect(await userStateStub(t).getDraft()).not.toBeNull();

    const retry = await callTool(t, "clear_draft", {}, {
      clientCapabilities: FORM_CAPS,
      topLevelParams: { requestState, inputResponses: acceptForm("CLEAR") },
    });
    expect(retry.payload.result?.isError).not.toBe(true);
    expect(retry.payload.result?.structuredContent).toEqual({ cleared: true });
    expect(await userStateStub(t).getDraft()).toBeNull();
  });

  it("clear_draft: refuses missing state, wrong word, decline, cancel, and tampered state without clearing", async () => {
    const t = tenant("refusals-clear", "company-a");
    await seedDraft(t);
    const first = await callTool(t, "clear_draft", {}, { clientCapabilities: FORM_CAPS });
    const requestState = first.payload.result?.requestState as string;

    const attempts: Array<{ topLevelParams: Record<string, unknown> }> = [
      // Missing requestState entirely.
      { topLevelParams: { inputResponses: acceptForm("CLEAR") } },
      // Changed requestState.
      { topLevelParams: { requestState: tamper(requestState), inputResponses: acceptForm("CLEAR") } },
      // Wrong confirmation word.
      { topLevelParams: { requestState, inputResponses: acceptForm("yes") } },
      { topLevelParams: { requestState, inputResponses: acceptForm("clear") } },
      // Declined / cancelled / missing form response.
      { topLevelParams: { requestState, inputResponses: { confirm: { action: "decline" } } } },
      { topLevelParams: { requestState, inputResponses: { confirm: { action: "cancel" } } } },
      { topLevelParams: { requestState, inputResponses: {} } },
    ];

    for (const attempt of attempts) {
      const res = await callTool(t, "clear_draft", {}, { clientCapabilities: FORM_CAPS, ...attempt });
      expect(res.payload.result?.isError).toBe(true);
      expect(res.payload.result?.structuredContent?.cleared).not.toBe(true);
      expect(await userStateStub(t).getDraft()).not.toBeNull();
    }
  });

  it("refuses an expired requestState on the elicitation retry", async () => {
    const t = tenant("expired-elicit", "company-a");
    await seedDraft(t);
    const base = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(base);

    const first = await callTool(t, "clear_draft", {}, { clientCapabilities: FORM_CAPS });
    const requestState = first.payload.result?.requestState as string;
    clock.mockReturnValue(base + (CONFIRMATION_TTL_SECONDS + 5) * 1000);

    const expiredRetry = await callTool(t, "clear_draft", {}, {
      clientCapabilities: FORM_CAPS,
      topLevelParams: { requestState, inputResponses: acceptForm("CLEAR") },
    });
    expect(expiredRetry.payload.result?.isError).toBe(true);
    expect(await userStateStub(t).getDraft()).not.toBeNull();
  });

  it("refuses replay by another user in the same company and by a user from another company", async () => {
    const userA = tenant("shared-name-user", "company-a");
    const otherUserSameCompany = tenant("different-user", "company-a");
    const sameUserIdOtherCompany = tenant("shared-name-user", "company-b");
    const otherUserOtherCompany = tenant("other-org-user", "company-b");

    for (const victim of [userA, otherUserSameCompany]) await seedDraft(victim);
    const victimDraftBefore = await userStateStub(userA).getDraft();
    const neighborDraftBefore = await userStateStub(otherUserSameCompany).getDraft();

    // Victim starts both a fallback flow and a form elicitation flow.
    const fallback = await callTool(userA, "clear_draft");
    const stolenToken = fallback.payload.result?.structuredContent?.confirmationToken as string;
    const elicited = await callTool(userA, "clear_draft", {}, { clientCapabilities: FORM_CAPS });
    const stolenState = elicited.payload.result?.requestState as string;

    // 1. Two-call token replayed by another user in the same company, and by users in another company.
    for (const attacker of [otherUserSameCompany, sameUserIdOtherCompany, otherUserOtherCompany]) {
      const replayToken = await callTool(attacker, "clear_draft", { confirmationToken: stolenToken });
      expect(replayToken.payload.result?.isError).toBe(true);
      expect(replayToken.payload.result?.content?.[0]?.text).toMatch(/Confirmation is missing, invalid, expired, or does not match/);

      // 2. Form retry replayed with someone else's sealed requestState.
      const replayForm = await callTool(attacker, "clear_draft", {}, {
        clientCapabilities: FORM_CAPS,
        topLevelParams: { requestState: stolenState, inputResponses: acceptForm("CLEAR") },
      });
      expect(replayForm.payload.result?.isError).toBe(true);
    }

    // Nobody's draft was cleared by the replays.
    expect(await userStateStub(userA).getDraft()).toEqual(victimDraftBefore);
    expect(await userStateStub(otherUserSameCompany).getDraft()).toEqual(neighborDraftBefore);
  });

  it("refuses cross-company replay and changed arguments on remove_member before any member change", async () => {
    const adminA = tenant("admin-a", "company-a");
    const adminB = tenant("admin-b", "company-b");
    const args = { email: "target@example.com" };

    const first = await callTool(adminA, "remove_member", args);
    const token = first.payload.result?.structuredContent?.confirmationToken as string;
    expect(typeof token).toBe("string");

    // Another company's admin replays the exact token and arguments.
    const crossCompany = await callTool(adminB, "remove_member", { ...args, confirmationToken: token });
    expect(crossCompany.payload.result?.isError).toBe(true);
    expect(crossCompany.payload.result?.content?.[0]?.text).toMatch(/Confirmation is missing, invalid, expired, or does not match/);

    // Same admin changes the target email after getting confirmation.
    const changedArgs = await callTool(adminA, "remove_member", { email: "someone-else@example.com", confirmationToken: token });
    expect(changedArgs.payload.result?.isError).toBe(true);
    expect(changedArgs.payload.result?.content?.[0]?.text).toMatch(/Confirmation is missing, invalid, expired, or does not match/);

    // Replaying a clear_draft token on another tool is refused as well.
    const draftTokenResult = await callTool(adminA, "clear_draft");
    const draftToken = draftTokenResult.payload.result?.structuredContent?.confirmationToken as string;
    const wrongTool = await callTool(adminA, "remove_member", { ...args, confirmationToken: draftToken });
    expect(wrongTool.payload.result?.isError).toBe(true);
    expect(wrongTool.payload.result?.content?.[0]?.text).toMatch(/Confirmation is missing, invalid, expired, or does not match/);
  });

  it("runs the role check before asking for confirmation on admin-only destructive tools", async () => {
    const member = tenant("plain-member", "company-a", "member");
    const res = await callTool(member, "add_policy_document", tools[0]?.args ?? {});
    expect(res.payload.result?.isError).toBe(true);
    expect(res.payload.result?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
    expect(res.payload.result?.resultType).not.toBe("input_required");
  });
});
