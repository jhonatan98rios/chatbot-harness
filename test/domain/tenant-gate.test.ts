import { describe, expect, it } from "bun:test";
import { gateFor } from "../../src/domain/tenant-gate.ts";
import type { Tenant } from "../../src/domain/tenant.ts";

const tenant: Tenant = {
  tenantId: "tenant-a",
  slug: "client-a",
  status: "active",
  billingStatus: "active",
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  updatedAt: 1,
};

describe("gateFor", () => {
  it("processes an active tenant with active billing", () => {
    expect(gateFor(tenant)).toBe("process");
  });

  it("discards a missing tenant", () => {
    expect(gateFor(null)).toBe("discard");
  });

  it("discards a tenant that is not active, whatever its billing state", () => {
    expect(gateFor({ ...tenant, status: "suspended" })).toBe("discard");
    expect(gateFor({ ...tenant, status: "provisioning", billingStatus: "past_due" })).toBe(
      "discard",
    );
  });

  it("stores only, without replying, when billing is not active", () => {
    expect(gateFor({ ...tenant, billingStatus: "past_due" })).toBe("store-only");
  });
});
