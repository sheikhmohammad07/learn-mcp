import { describe, expect, it } from "vitest";
import { getCompanySettings, saveCompanySettings, type CompanySettings } from "../src/company-settings";
import type { TenantContext } from "../src/tenant";

const tenant: TenantContext = { orgId: "company-a", userId: "user-a", role: "admin", tier: "shared", databaseBindingName: null };

function memoryKv() {
  const values = new Map<string, string>();
  const calls: string[] = [];
  const kv = {
    get: async (key: string) => { calls.push(`get:${key}`); return values.get(key) ?? null; },
    put: async (key: string, value: string) => { calls.push(`put:${key}`); values.set(key, value); },
    delete: async (key: string) => { calls.push(`delete:${key}`); values.delete(key); },
  } as unknown as KVNamespace;
  return { kv, calls, values };
}

describe("company settings cache", () => {
  it("loads from Neon once and caches under the verified tenant key", async () => {
    const { kv, calls } = memoryKv();
    const settings: CompanySettings = { currency: "CAD", fiscalYearStartMonth: 4, salesThreshold: 2500 };
    let loads = 0;
    await expect(getCompanySettings(tenant, kv, async () => { loads++; return settings; })).resolves.toEqual(settings);
    await expect(getCompanySettings(tenant, kv, async () => { loads++; return settings; })).resolves.toEqual(settings);
    expect(loads).toBe(1);
    expect(calls).toContain("put:org:company-a:settings");
  });

  it("persists first, clears only this company's cache key, then reloads fresh settings", async () => {
    const { kv, calls, values } = memoryKv();
    values.set("org:company-a:settings", JSON.stringify({ currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 0 }));
    const updated: CompanySettings = { currency: "EUR", fiscalYearStartMonth: 7, salesThreshold: 900 };
    const saved = await saveCompanySettings(tenant, kv, updated, async (settings) => settings);
    expect(saved).toEqual(updated);
    expect(calls.at(-1)).toBe("delete:org:company-a:settings");
    let loads = 0;
    await expect(getCompanySettings(tenant, kv, async () => { loads++; return updated; })).resolves.toEqual(updated);
    expect(loads).toBe(1);
  });
});
