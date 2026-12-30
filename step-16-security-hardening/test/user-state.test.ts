import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CompanyPlaybookLoader } from "../src/skills";
import { makeMcpHandler } from "../src/index";
import type { TenantContext } from "../src/tenant";
import {
  DRAFT_TTL_MS,
  WRITE_LIMIT_PER_MINUTE,
  submitDraft,
  userStateStub,
} from "../src/user-state";

function tenant(userId: string, orgId = "company-a"): TenantContext {
  return { orgId, userId, role: "admin", tier: "shared", databaseBindingName: null };
}

const playbookLoader: CompanyPlaybookLoader = async () => ({
  playbook: { monthlySalesTarget: 0, productTerms: "", signOffSteps: [] },
  currency: "USD",
});

type ToolResult = {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  tools?: Array<{ name: string; annotations?: Record<string, boolean> }>;
};

/** Call one MCP method on a freshly built handler, as the Worker does per request. */
async function rpc(tenantContext: TenantContext, method: string, params: Record<string, unknown> = {}) {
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
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }), {
    authInfo: {
      token: "user-state-test-token",
      clientId: "user-state-test",
      scopes: ["mcp:tools", "stockroom:read", "stockroom:write", "stockroom:admin"],
      resource: new URL("http://localhost/mcp"),
      extra: { props: tenantContext },
    },
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : text) as {
    result?: ToolResult;
    error?: { code?: number; message?: string };
  };
  return { response, text, payload };
}

async function callTool(tenantContext: TenantContext, name: string, args: Record<string, unknown> = {}) {
  return rpc(tenantContext, "tools/call", { name, arguments: args });
}

describe("UserState naming and isolation", () => {
  it("keeps the same user ID in two companies on separate objects", async () => {
    const sameUserInA = tenant("shared-user-id", "company-a");
    const sameUserInB = tenant("shared-user-id", "company-b");
    const otherUserInA = tenant("another-user-id", "company-a");

    await userStateStub(sameUserInA).addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 2 }] });
    await userStateStub(sameUserInB).addDraftItems({ customerId: "99", items: [{ productId: "77", quantity: 5 }] });

    expect(await userStateStub(sameUserInA).getDraft()).toMatchObject({
      customerId: "10",
      items: [{ productId: "30", quantity: 2 }],
    });
    expect(await userStateStub(sameUserInB).getDraft()).toMatchObject({
      customerId: "99",
      items: [{ productId: "77", quantity: 5 }],
    });
    expect(await userStateStub(otherUserInA).getDraft()).toBeNull();
  });
});

describe("UserState draft order", () => {
  it("builds a draft over several calls, merges products, and rejects a different customer", async () => {
    const stub = userStateStub(tenant("draft-builder"));

    const first = await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 2 }] });
    expect(first.ok).toBe(true);

    const second = await stub.addDraftItems({
      customerId: "10",
      orderDate: "2026-02-01",
      items: [{ productId: "30", quantity: 3 }, { productId: "31", quantity: 1 }],
    });
    expect(second).toMatchObject({
      ok: true,
      draft: {
        customerId: "10",
        orderDate: "2026-02-01",
        items: [{ productId: "30", quantity: 5 }, { productId: "31", quantity: 1 }],
      },
    });

    const mismatch = await stub.addDraftItems({ customerId: "11", items: [{ productId: "32", quantity: 1 }] });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.message).toMatch(/customer 10.*Clear the draft/);

    const tooMany = await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 10_000 }] });
    expect(tooMany.ok).toBe(false);
    expect(await stub.getDraft()).toMatchObject({
      customerId: "10",
      items: [{ productId: "30", quantity: 5 }, { productId: "31", quantity: 1 }],
    });
  });

  it("clears a draft and cancels its alarm", async () => {
    const stub = userStateStub(tenant("draft-clear"));
    await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 1 }] });
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).not.toBeNull();

    expect(await stub.clearDraft()).toEqual({ ok: true, cleared: true });
    expect(await stub.getDraft()).toBeNull();
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
    expect(await stub.clearDraft()).toEqual({ ok: true, cleared: false });
  });

  it("reschedules an early alarm and deletes a draft untouched for 24 hours", async () => {
    const stub = userStateStub(tenant("draft-expiry"));
    await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 1 }] });

    // Running it while the draft is fresh must reschedule, not delete.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).not.toBeNull();

    // Age the draft past 24 hours, then let the alarm run.
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = await state.storage.get<Record<string, unknown>>("draft");
      if (!draft) throw new Error("Expected a stored draft");
      await state.storage.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 1_000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  });
});

describe("UserState rate limit", () => {
  it("allows 20 writes in a rolling minute, refuses the 21st with a retry delay, and refills", async () => {
    const stub = userStateStub(tenant("rate-window"));
    const start = 1_000_000;
    for (let index = 0; index < WRITE_LIMIT_PER_MINUTE; index++) {
      expect(await stub.consumeWrite(start + index)).toEqual({ allowed: true });
    }
    expect(await stub.consumeWrite(start + WRITE_LIMIT_PER_MINUTE)).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(await stub.consumeWrite(start + 59_999)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(await stub.consumeWrite(start + 60_000)).toEqual({ allowed: true });
  });

  it("allows exactly 20 of 25 truly simultaneous writes", async () => {
    const stub = userStateStub(tenant("rate-concurrent"));
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.consumeWrite()));
    expect(results.filter((result) => result.allowed)).toHaveLength(WRITE_LIMIT_PER_MINUTE);
    expect(results.filter((result) => !result.allowed)).toHaveLength(5);
  });
});

describe("UserState draft tools through MCP", () => {
  it("lists the draft tools with read-only and destructive annotations set correctly", async () => {
    const listed = await rpc(tenant("tools-list"), "tools/list");
    const tools = listed.payload.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("view_draft")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("add_to_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("clear_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get("submit_draft")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
  });

  it("builds, views, and clears a draft through tools, and read-only views use no write slots", async () => {
    const tenantContext = tenant("mcp-draft");
    const empty = await callTool(tenantContext, "view_draft");
    expect(empty.payload.result?.isError).not.toBe(true);
    expect(empty.payload.result?.structuredContent).toEqual({ draft: null });

    const added = await callTool(tenantContext, "add_to_draft", {
      customerId: "10",
      items: [{ productId: "30", quantity: 2 }],
    });
    expect(added.payload.result?.isError).not.toBe(true);
    expect(added.payload.result?.content?.[0]?.text).toContain("customer 10");

    for (let index = 0; index < 25; index++) {
      const viewed = await callTool(tenantContext, "view_draft");
      expect(viewed.payload.result?.isError).not.toBe(true);
    }

    // clear_draft is destructive: first call returns a confirmation challenge,
    // and only a second call carrying the sealed token clears the draft.
    const challenge = await callTool(tenantContext, "clear_draft");
    expect(challenge.payload.result?.structuredContent?.confirmationRequired).toBe(true);
    const confirmationToken = challenge.payload.result?.structuredContent?.confirmationToken as string;
    expect(typeof confirmationToken).toBe("string");

    const cleared = await callTool(tenantContext, "clear_draft", { confirmationToken });
    expect(cleared.payload.result?.structuredContent).toEqual({ cleared: true });
    const after = await callTool(tenantContext, "view_draft");
    expect(after.payload.result?.structuredContent).toEqual({ draft: null });
  });

  it("counts existing write tools and rejects the 21st write before it changes the draft", async () => {
    const member: TenantContext = { ...tenant("mcp-limit"), role: "member" };
    for (let index = 0; index < WRITE_LIMIT_PER_MINUTE; index++) {
      const attempt = await callTool(member, "add_policy_document", {
        documentId: "discounts",
        title: "Discounts",
        content: "# Discounts\n\n1. Rule one.\n",
      });
      expect(attempt.payload.result?.isError).toBe(true);
      expect(attempt.payload.result?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
    }

    const rejected = await callTool(member, "add_to_draft", {
      customerId: "10",
      items: [{ productId: "30", quantity: 2 }],
    });
    expect(rejected.payload.result?.isError).toBe(true);
    expect(rejected.payload.result?.content?.[0]?.text).toMatch(/Rate limit reached.*Try again in \d+ seconds?/);
    expect(await userStateStub(member).getDraft()).toBeNull();

    const viewed = await callTool(member, "view_draft");
    expect(viewed.payload.result?.isError).not.toBe(true);
  });
});

describe("UserState submit flow", () => {
  it("keeps the draft on a failed save and clears it only after a successful save", async () => {
    const stub = userStateStub(tenant("submit-flow"));
    expect(await submitDraft(stub, async () => ({ orderId: "1" }))).toEqual({ status: "empty" });

    await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 2 }] });

    await expect(submitDraft(stub, async () => {
      throw new Error("database down");
    })).rejects.toThrow("database down");
    expect(await stub.getDraft()).toMatchObject({
      customerId: "10",
      items: [{ productId: "30", quantity: 2 }],
    });

    const seenCustomers: string[] = [];
    const result = await submitDraft(stub, async (draft) => {
      seenCustomers.push(draft.customerId);
      return { orderId: "501", orderDate: "2026-12-20", lineCount: draft.items.length, total: "25.00" };
    });
    expect(result).toEqual({
      status: "submitted",
      order: { orderId: "501", orderDate: "2026-12-20", lineCount: 1, total: "25.00" },
    });
    expect(seenCustomers).toEqual(["10"]);
    expect(await stub.getDraft()).toBeNull();
  });

  it("lets only one of two simultaneous submits create an order", async () => {
    const stub = userStateStub(tenant("submit-concurrent"));
    await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 1 }] });

    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => { saveStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let saves = 0;

    const first = submitDraft(stub, async () => {
      saves++;
      saveStarted();
      await gate;
      return { orderId: "601" };
    });
    await started;

    const second = await submitDraft(stub, async () => {
      saves++;
      return { orderId: "602" };
    });
    expect(second).toEqual({ status: "in_progress" });

    release();
    expect(await first).toEqual({ status: "submitted", order: { orderId: "601" } });
    expect(saves).toBe(1);
    expect(await stub.getDraft()).toBeNull();
  });

  it("refuses to clear or change a draft while its submit claim is active", async () => {
    const stub = userStateStub(tenant("submit-lock"));
    await stub.addDraftItems({ customerId: "10", items: [{ productId: "30", quantity: 1 }] });
    await stub.beginSubmit();

    const changed = await stub.addDraftItems({ customerId: "10", items: [{ productId: "31", quantity: 1 }] });
    expect(changed.ok).toBe(false);
    const cleared = await stub.clearDraft();
    expect(cleared.ok).toBe(false);
    expect((await stub.getDraft())?.items).toEqual([{ productId: "30", quantity: 1 }]);
  });
});

// The binding comes from cloudflare.config.ts, so its presence proves the config wires it up.
it("exposes the USER_STATE Durable Object binding in the test runtime", () => {
  expect(typeof env.USER_STATE.getByName).toBe("function");
});
