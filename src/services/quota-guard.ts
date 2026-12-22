import { periodFor } from "../domain/usage.ts";
import type { UsageRepository } from "../repositories/usage-repository.ts";

/** Token quota of a tenant per period (tenants.md §3). Limit and period are configuration (D12). */
export interface QuotaPolicy {
  readonly usage: UsageRepository;
  readonly limitTokens: number;
  /** Output tokens reserved on top of the estimated input, per call. */
  readonly reserveOutputTokens: number;
}

/**
 * Runs work that consumes a tenant's quota (D58, D62).
 *
 * The reservation lives only inside `run`, so no caller can forget to return it: any failure of
 * the work returns it whole, not only a failure of the model call.
 */
export class QuotaGuard {
  constructor(private readonly policy: QuotaPolicy) {}

  /**
   * Reserves `inputTokens` plus the output limit, runs `work`, and corrects the reservation to the
   * tokens it reports. Resolves with undefined, without running `work`, when there is no quota.
   */
  async run<T extends { readonly tokens: number }>(
    tenantId: string,
    at: number,
    inputTokens: number,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    const { usage, limitTokens, reserveOutputTokens } = this.policy;
    const period = periodFor(at);
    const reserved = inputTokens + reserveOutputTokens;
    if (!(await usage.reserve(tenantId, period, reserved, limitTokens))) {
      return undefined;
    }
    let result: T;
    try {
      result = await work();
    } catch (error: unknown) {
      await usage.adjust(tenantId, period, -reserved);
      throw error;
    }
    // Outside the try: if this write fails, the reservation must not be returned on top of it.
    await usage.adjust(tenantId, period, result.tokens - reserved);
    return result;
  }
}
