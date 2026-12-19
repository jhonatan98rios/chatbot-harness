import { describe, expect, it } from "bun:test";
import type { Tenant } from "../../src/domain/tenant.ts";
import { InMemoryTenantRepository } from "../support/in-memory-tenant-repository.ts";

const base: Tenant = {
  tenantId: "tenant-a",
  slug: "client-a",
  status: "active",
  billingStatus: "active",
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  queueUrl: "https://localstack.example.test/000000000000/harness-client-a.fifo",
  updatedAt: 1,
};

const tenantA = base;
const tenantB: Tenant = {
  ...base,
  tenantId: "tenant-b",
  slug: "client-b",
  queueUrl: "https://localstack.example.test/000000000000/harness-client-b.fifo",
};
const inactive: Tenant = { ...base, tenantId: "tenant-c", slug: "client-c", status: "suspended" };
const noQueue: Tenant = { ...base, tenantId: "tenant-d", slug: "client-d", queueUrl: undefined };

describe("TenantRepository (in-memory double)", () => {
  it("returns only the requested tenant, never another one", async () => {
    const repository = new InMemoryTenantRepository([tenantA, tenantB]);
    expect(await repository.findById("tenant-a")).toEqual(tenantA);
    expect(await repository.findById("tenant-b")).toEqual(tenantB);
    expect(await repository.findById("tenant-z")).toBeNull();
  });

  it("lists only active tenants that have a queue", async () => {
    const repository = new InMemoryTenantRepository([tenantA, tenantB, inactive, noQueue]);
    const listed = await repository.listActiveWithQueue();
    expect(listed.map((tenant) => tenant.tenantId)).toEqual(["tenant-a", "tenant-b"]);
  });

  it("still finds inactive tenants by id, so the gateway can discard their messages", async () => {
    const repository = new InMemoryTenantRepository([inactive]);
    expect(await repository.findById("tenant-c")).toEqual(inactive);
  });
});
