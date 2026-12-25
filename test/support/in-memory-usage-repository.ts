import {
  QUOTA_WINDOWS,
  type QuotaLimits,
  type QuotaPeriods,
  type Usage,
} from "../../src/domain/quota.ts";
import type { ChatRef } from "../../src/repositories/chat-history-repository.ts";
import type {
  UsageOwner,
  UsageRecord,
  UsageRepository,
} from "../../src/repositories/usage-repository.ts";

const NONE: Usage = { replies: 0, tokens: 0 };

/** Test double of UsageRepository. Single-threaded JS makes each call atomic. */
export class InMemoryUsageRepository implements UsageRepository {
  /** Every record, in order. */
  readonly history: (ChatRef & UsageRecord & { readonly day: string })[] = [];
  /** By owner, window and period. */
  private readonly counters = new Map<string, Usage>();

  reserve(
    owner: UsageOwner,
    periods: QuotaPeriods,
    amount: Usage,
    limits: QuotaLimits,
  ): Promise<boolean> {
    const fits = QUOTA_WINDOWS.every((window) => {
      const used = this.used(owner, window, periods[window]);
      const limit = limits[window];
      return (
        used.replies + amount.replies <= limit.replies &&
        used.tokens + amount.tokens <= limit.tokens
      );
    });
    if (fits) this.add(owner, periods, amount);
    return Promise.resolve(fits);
  }

  adjust(owner: UsageOwner, periods: QuotaPeriods, delta: Usage): Promise<void> {
    this.add(owner, periods, delta);
    return Promise.resolve();
  }

  record({ tenantId, chatId }: ChatRef, day: string, record: UsageRecord): Promise<void> {
    this.history.push({ tenantId, chatId, day, ...record });
    return Promise.resolve();
  }

  used(owner: UsageOwner, window: keyof QuotaPeriods, period: string): Usage {
    return this.counters.get(keyOf(owner, window, period)) ?? NONE;
  }

  private add(owner: UsageOwner, periods: QuotaPeriods, amount: Usage): void {
    for (const window of QUOTA_WINDOWS) {
      const { replies, tokens } = this.used(owner, window, periods[window]);
      this.counters.set(keyOf(owner, window, periods[window]), {
        replies: replies + amount.replies,
        tokens: tokens + amount.tokens,
      });
    }
  }
}

function keyOf({ tenantId, chatId }: UsageOwner, window: string, period: string): string {
  return JSON.stringify([tenantId, chatId, window, period]);
}
