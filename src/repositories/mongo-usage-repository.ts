import { type Collection, MongoServerError } from "mongodb";
import type { UsageRepository } from "./usage-repository.ts";

const DUPLICATE_KEY_ERROR = 11000;

function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === DUPLICATE_KEY_ERROR;
}

/**
 * MongoDB adapter of UsageRepository (D58, D62).
 *
 * `reserve` is one conditional upsert: it matches only when `consumed + tokens <= limit`, and
 * inserts the first document of a period when none exists. A unique index on
 * `{ tenantId, period }` makes a non-matching upsert fail with a duplicate key error, which
 * means either a concurrent first insert (retry matches it) or a counter already at the limit
 * (retry fails the same way, so the answer is false).
 */
export class MongoUsageRepository implements UsageRepository {
  /** Documents: `{ tenantId, period, consumed }`, one per tenant and period (tenants.md §3). */
  constructor(private readonly usage: Collection) {}

  /** Creates the unique index that keeps one counter per tenant and period. Call once at startup. */
  async ensureIndexes(): Promise<void> {
    await this.usage.createIndex({ tenantId: 1, period: 1 }, { unique: true }, undefined);
  }

  async reserve(tenantId: string, period: string, tokens: number, limit: number): Promise<boolean> {
    if (tokens > limit) return false;
    try {
      return await this.tryReserve(tenantId, period, tokens, limit);
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
    try {
      return await this.tryReserve(tenantId, period, tokens, limit);
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  async adjust(tenantId: string, period: string, delta: number): Promise<void> {
    if (delta === 0) return;
    await this.usage.updateOne(
      { tenantId, period },
      { $inc: { consumed: delta } },
      { upsert: true },
    );
  }

  async consumed(tenantId: string, period: string): Promise<number> {
    const doc = await this.usage.findOne(
      { tenantId, period },
      { projection: { _id: 0, consumed: 1 } },
    );
    const consumed: unknown = doc?.consumed;
    return typeof consumed === "number" ? consumed : 0;
  }

  private async tryReserve(
    tenantId: string,
    period: string,
    tokens: number,
    limit: number,
  ): Promise<boolean> {
    const result = await this.usage.updateOne(
      { tenantId, period, consumed: { $lte: limit - tokens } },
      { $inc: { consumed: tokens } },
      { upsert: true },
    );
    return result.upsertedCount + result.modifiedCount > 0;
  }
}
