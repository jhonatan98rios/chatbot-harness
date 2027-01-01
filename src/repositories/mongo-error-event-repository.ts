import type { Collection } from "mongodb";
import { ERROR_SEVERITY, type ErrorEvent } from "../domain/error-event.ts";
import type { ErrorEventRepository } from "./error-event-repository.ts";

/** How long an event is kept after the last time it happened. */
const TTL_MS = 30 * 24 * 3_600_000;

/**
 * MongoDB adapter of ErrorEventRepository (D76). The document format is in tenants.md §3, because the
 * admin panel reads it.
 *
 * One document per tenant, hour, code and chat, so a failure that repeats adds to a counter instead
 * of filling the collection.
 */
export class MongoErrorEventRepository implements ErrorEventRepository {
  constructor(
    private readonly events: Collection,
    private readonly now: () => number = Date.now,
  ) {}

  /** Creates the unique index that the upsert depends on, and the expiry. Call once at startup. */
  async ensureIndexes(): Promise<void> {
    const key = { tenantId: 1, hour: 1, code: 1, chatId: 1 } as const;
    await this.events.createIndex(key, { unique: true }, undefined);
    await this.events.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }, undefined);
  }

  async record({ tenantId, code, chatId }: ErrorEvent): Promise<void> {
    const at = new Date(this.now());
    const hour = at.toISOString().slice(0, 13);
    await this.events.updateOne(
      { tenantId, hour, code, chatId: chatId ?? null },
      {
        $inc: { count: 1 },
        $set: { lastSeenAt: at, expiresAt: new Date(at.getTime() + TTL_MS) },
        $setOnInsert: { severity: ERROR_SEVERITY[code], source: "harness", firstSeenAt: at },
      },
      { upsert: true },
    );
  }
}
