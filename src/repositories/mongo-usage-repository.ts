import type { Collection, Document, Filter } from "mongodb";
import { QUOTA_WINDOWS, type QuotaLimits, type QuotaPeriods, type Usage } from "../domain/quota.ts";
import type { ChatRef } from "./chat-history-repository.ts";
import type { UsageOwner, UsageRecord, UsageRepository } from "./usage-repository.ts";

/** How long the history is kept: a leap year, so that a year can be compared with the last. */
const HISTORY_TTL_SECONDS = 366 * 24 * 3600;

interface UsageCollections {
  /** One document per tenant: `{ tenantId, limits, day, week, month, updatedAt }`. */
  readonly tenants: Collection;
  /** The chats. The same fields as a tenant, inside `usage`. */
  readonly chats: Collection;
  /** One document per chat and day. */
  readonly history: Collection;
}

/** Where the counters of an owner are. */
interface Place {
  readonly collection: Collection;
  readonly owner: Filter<Document>;
  readonly prefix: string;
}

/**
 * MongoDB adapter of UsageRepository (D58, D74). The document formats are in tenants.md §3, because
 * the admin panel reads them.
 *
 * A window is `{ period, replies, tokens }`. All the windows of an owner are in one document, so a
 * reservation in all of them is one single-document conditional update.
 */
export class MongoUsageRepository implements UsageRepository {
  constructor(private readonly collections: UsageCollections) {}

  /** Creates the unique indexes that the upserts depend on. Call once at startup. */
  async ensureIndexes(): Promise<void> {
    const { tenants, history } = this.collections;
    await tenants.createIndex({ tenantId: 1 }, { unique: true }, undefined);
    await history.createIndex({ tenantId: 1, day: 1, chatId: 1 }, { unique: true }, undefined);
    const ttl = { expireAfterSeconds: HISTORY_TTL_SECONDS };
    await history.createIndex({ createdAt: 1 }, ttl, undefined);
  }

  /**
   * Writes the limits in force to the tenant and to its chats, so that the panel has them before the
   * first call, and right after they change. Call at startup.
   */
  async publishLimits(
    tenantId: string,
    limits: QuotaLimits,
    chatLimits: QuotaLimits,
  ): Promise<void> {
    const { tenants, chats } = this.collections;
    const update = { $set: { limits }, $setOnInsert: { updatedAt: new Date() } };
    await tenants.updateOne({ tenantId }, update, { upsert: true });
    await chats.updateMany(
      { tenantId, usage: { $exists: true } },
      { $set: { "usage.limits": chatLimits } },
    );
  }

  async reserve(
    owner: UsageOwner,
    periods: QuotaPeriods,
    amount: Usage,
    limits: QuotaLimits,
  ): Promise<boolean> {
    const place = this.placeOf(owner);
    const add = async (): Promise<boolean> => {
      const result = await place.collection.updateOne(
        { ...place.owner, $and: roomFor(place.prefix, periods, amount, limits) },
        [{ $set: added(place.prefix, periods, amount, limits) }],
      );
      return result.matchedCount === 1;
    };
    if (await add()) return true;
    // A chat always exists here. A tenant has no document before its first call.
    if (owner.chatId !== undefined) return false;
    const update = { $setOnInsert: { updatedAt: new Date() } };
    await place.collection.updateOne(place.owner, update, { upsert: true });
    return add();
  }

  async adjust(owner: UsageOwner, periods: QuotaPeriods, delta: Usage): Promise<void> {
    const { collection, owner: filter, prefix } = this.placeOf(owner);
    const windows = QUOTA_WINDOWS.map((window): [string, Document] => {
      const field = `${prefix}${window}`;
      const corrected = {
        period: `$${field}.period`,
        replies: { $add: [`$${field}.replies`, delta.replies] },
        tokens: { $add: [`$${field}.tokens`, delta.tokens] },
      };
      return [field, ifCurrent(field, periods[window], corrected, `$${field}`)];
    });
    await collection.updateOne(filter, [
      { $set: { ...Object.fromEntries(windows), [`${prefix}updatedAt`]: "$$NOW" } },
    ]);
  }

  async record({ tenantId, chatId }: ChatRef, day: string, record: UsageRecord): Promise<void> {
    const { replies, refused, tokens, inputTokens, outputTokens } = record;
    await this.collections.history.updateOne(
      { tenantId, chatId, day },
      {
        $inc: { replies, refused, tokens, inputTokens, outputTokens },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
  }

  private placeOf({ tenantId, chatId }: UsageOwner): Place {
    const { tenants, chats } = this.collections;
    return chatId === undefined
      ? { collection: tenants, owner: { tenantId }, prefix: "" }
      : { collection: chats, owner: { tenantId, chatId }, prefix: "usage." };
  }
}

/** Conditions that hold when `amount` still fits in every window. */
function roomFor(
  prefix: string,
  periods: QuotaPeriods,
  amount: Usage,
  limits: QuotaLimits,
): Filter<Document>[] {
  return QUOTA_WINDOWS.flatMap((window) => {
    const field = `${prefix}${window}`;
    // `$ne` also matches an owner that has no counter yet.
    const isNew = { [`${field}.period`]: { $ne: periods[window] } };
    return (["replies", "tokens"] as const).map((meter) => {
      const room = limits[window][meter] - amount[meter];
      // Alone, a new period would accept an amount larger than the whole limit.
      const current = { [`${field}.${meter}`]: { $lte: room } };
      return room < 0 ? { $expr: false } : { $or: [isNew, current] };
    });
  });
}

/** The fields of an owner after adding `amount` to every window. The panel reads `limits`. */
function added(
  prefix: string,
  periods: QuotaPeriods,
  amount: Usage,
  limits: QuotaLimits,
): Document {
  const windows = QUOTA_WINDOWS.map((window): [string, Document] => {
    const field = `${prefix}${window}`;
    const sum = (meter: keyof Usage): Document =>
      ifCurrent(
        field,
        periods[window],
        { $add: [`$${field}.${meter}`, amount[meter]] },
        amount[meter],
      );
    const period = { $literal: periods[window] };
    return [field, { period, replies: sum("replies"), tokens: sum("tokens") }];
  });
  return {
    ...Object.fromEntries(windows),
    [`${prefix}limits`]: { $literal: limits },
    [`${prefix}updatedAt`]: "$$NOW",
  };
}

function ifCurrent(field: string, period: string, then: unknown, otherwise: unknown): Document {
  return { $cond: [{ $eq: [`$${field}.period`, { $literal: period }] }, then, otherwise] };
}
