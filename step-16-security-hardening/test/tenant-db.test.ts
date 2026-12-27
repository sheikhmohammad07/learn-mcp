import { describe, expect, it } from "vitest";
import { tenantHyperdriveBinding } from "../src/tenant-db";

const shared = { connectionString: "postgres://shared" };
const enterprise = { connectionString: "postgres://enterprise" };
const bindings = { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE_STOCKROOM: enterprise };

describe("tenant database routing", () => {
  it("routes shared tenants to the shared Hyperdrive binding", () => {
    expect(tenantHyperdriveBinding({ tier: "shared", databaseBindingName: null }, bindings)).toBe(shared);
  });

  it("routes enterprise tenants by their D1 binding name", () => {
    expect(tenantHyperdriveBinding({ tier: "enterprise", databaseBindingName: "HYPERDRIVE_ENTERPRISE_STOCKROOM" }, bindings)).toBe(enterprise);
  });

  it("fails closed for missing, invalid, or unknown dedicated bindings", () => {
    expect(tenantHyperdriveBinding({ tier: "enterprise", databaseBindingName: null }, bindings)).toBeUndefined();
    expect(tenantHyperdriveBinding({ tier: "enterprise", databaseBindingName: "HYPERDRIVE;DROP" }, bindings)).toBeUndefined();
    expect(tenantHyperdriveBinding({ tier: "enterprise", databaseBindingName: "HYPERDRIVE_UNKNOWN" }, bindings)).toBeUndefined();
  });
});
