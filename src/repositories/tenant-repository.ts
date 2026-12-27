import type { Tenant } from "../domain/tenant.ts";

/**
 * Port for tenant storage. Read only: the admin system is the only writer (D56, tenants.md §2).
 * Every lookup is by `tenantId`. No method returns tenants that are not `active` with a queue,
 * except `findById`, which is used to check status on each message.
 */
export interface TenantRepository {
  /** The tenant with this id, or null when it does not exist. */
  findById(tenantId: string): Promise<Tenant | null>;
  /**
   * Tenants with status `active` and a provisioned `queueUrl`. Used at startup.
   * A tenant whose stored data is invalid is left out, and does not fail the listing.
   */
  listActiveWithQueue(): Promise<readonly Tenant[]>;
}
