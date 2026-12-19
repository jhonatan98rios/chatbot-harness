import type { Tenant } from "../../src/domain/tenant.ts";
import type { TenantRepository } from "../../src/repositories/tenant-repository.ts";

/** Test double of TenantRepository, seeded with fixed tenants. */
export class InMemoryTenantRepository implements TenantRepository {
  constructor(private readonly tenants: readonly Tenant[] = []) {}

  findById(tenantId: string): Promise<Tenant | null> {
    return Promise.resolve(this.tenants.find((tenant) => tenant.tenantId === tenantId) ?? null);
  }

  listActiveWithQueue(): Promise<readonly Tenant[]> {
    return Promise.resolve(
      this.tenants.filter((tenant) => tenant.status === "active" && tenant.queueUrl !== undefined),
    );
  }
}
