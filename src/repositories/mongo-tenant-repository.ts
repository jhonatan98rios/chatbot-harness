import type { Collection, Document } from "mongodb";
import type { Tenant } from "../domain/tenant.ts";
import type { TenantRepository } from "./tenant-repository.ts";

/** Outcome of validating a raw tenant document. Provided by the caller (dtos/ is not importable here). */
export type TenantParser = (
  raw: unknown,
) =>
  | { readonly ok: true; readonly value: Tenant }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * MongoDB adapter of TenantRepository, read only (D56).
 *
 * Documents are validated by the injected `parse` function. A document that fails validation
 * throws: it means the admin system wrote something the harness does not understand.
 */
export class MongoTenantRepository implements TenantRepository {
  constructor(
    private readonly tenants: Collection,
    private readonly parse: TenantParser,
  ) {}

  async findById(tenantId: string): Promise<Tenant | null> {
    const doc = await this.tenants.findOne({ tenantId }, { projection: { _id: 0 } });
    return doc === null ? null : this.toTenant(doc);
  }

  async listActiveWithQueue(): Promise<readonly Tenant[]> {
    const docs = await this.tenants
      .find({ status: "active", queueUrl: { $exists: true } }, { projection: { _id: 0 } })
      .toArray();
    return docs.map((doc) => this.toTenant(doc));
  }

  private toTenant(doc: Document): Tenant {
    const result = this.parse(doc);
    if (!result.ok) {
      throw new Error(`invalid tenant document: ${result.issues.join("; ")}`);
    }
    return result.value;
  }
}
