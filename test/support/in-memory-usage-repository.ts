import type { UsageRepository } from "../../src/repositories/usage-repository.ts";

/** Test double of UsageRepository. Single-threaded JS makes each call atomic. */
export class InMemoryUsageRepository implements UsageRepository {
  private readonly counters = new Map<string, number>();

  reserve(tenantId: string, period: string, tokens: number, limit: number): Promise<boolean> {
    const key = `${tenantId}|${period}`;
    const current = this.counters.get(key) ?? 0;
    if (tokens > limit || current + tokens > limit) return Promise.resolve(false);
    this.counters.set(key, current + tokens);
    return Promise.resolve(true);
  }

  adjust(tenantId: string, period: string, delta: number): Promise<void> {
    const key = `${tenantId}|${period}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + delta);
    return Promise.resolve();
  }

  consumed(tenantId: string, period: string): Promise<number> {
    return Promise.resolve(this.counters.get(`${tenantId}|${period}`) ?? 0);
  }
}
