import type { Collection } from "mongodb";
import type { Tenant } from "../domain/tenant.ts";
import type { TenantRepository } from "./tenant-repository.ts";

/** Outcome of validating a raw tenant document. Provided by the caller (dtos/ is not importable here). */
export type TenantParser = (
  raw: unknown,
) =>
  | { readonly ok: true; readonly value: Tenant }
  | { readonly ok: false; readonly issues: readonly string[] };

/** A tenant document left out of a listing. The ids are as stored, so they can be missing or wrong. */
export interface InvalidTenant {
  readonly tenantId: unknown;
  readonly slug: unknown;
  readonly issues: readonly string[];
}

/**
 * MongoDB adapter of TenantRepository, read only (D56).
 *
 * Documents are validated by the injected `parse` function. One that fails validation means the
 * admin system wrote something the harness does not understand. `findById` throws. The listing
 * reports it to `onInvalid` and leaves it out, so one bad document does not stop the other tenants.
 */
export class MongoTenantRepository implements TenantRepository {
  constructor(
    private readonly tenants: Collection,
    private readonly parse: TenantParser,
    private readonly onInvalid: (invalid: InvalidTenant) => Promise<void>,
  ) {}

  async findById(tenantId: string): Promise<Tenant | null> {
    const doc = await this.tenants.findOne({ tenantId }, { projection: { _id: 0 } });
    if (doc === null) return null;
    const result = this.parse(doc);
    if (!result.ok) {
      throw new Error(`invalid tenant document: ${result.issues.join("; ")}`);
    }
    return result.value;
  }

  async listActiveWithQueue(): Promise<readonly Tenant[]> {
    const docs = await this.tenants
      .find({ status: "active", queueUrl: { $exists: true } }, { projection: { _id: 0 } })
      .toArray();
    const valid: Tenant[] = [];
    for (const doc of docs) {
      const result = this.parse(doc);
      if (result.ok) {
        valid.push(result.value);
      } else {
        await this.onInvalid({ tenantId: doc.tenantId, slug: doc.slug, issues: result.issues });
      }
    }
    return valid;
  }
}
