import type { ChatRef } from "../repositories/chat-history-repository.ts";
import type { ChatUsageRepository } from "../repositories/chat-usage-repository.ts";
import type { UsageRepository } from "../repositories/usage-repository.ts";

/** Daily quota, in quota tokens (`quotaTokens`), of a tenant and of each of its chats (D72). */
export interface QuotaPolicy {
  readonly usage: UsageRepository;
  readonly chatUsage: ChatUsageRepository;
  readonly limitTokens: number;
  /** Most of the tenant's quota that one chat can use in a period. */
  readonly chatLimitTokens: number;
}

/**
 * Runs a model call that consumes the quota of a tenant and of one of its chats (D58, D62, D72).
 *
 * The reservation lives only inside `run`, so no caller can forget to return it.
 */
export class QuotaGuard {
  constructor(private readonly policy: QuotaPolicy) {}

  /**
   * Reserves `tokens` in both counters, runs `call`, and corrects the reservation to the tokens it
   * reports. Resolves with undefined, without running `call`, when either quota does not allow it.
   *
   * A call that rejects reported no usage, so its reservation is returned (D62). A call that was
   * billed but has no usable result must resolve with its tokens instead: whoever caused it can
   * repeat it, and uncharged it would have no limit (D73).
   */
  async run<T extends { readonly tokens: number }>(
    chat: ChatRef,
    period: string,
    tokens: number,
    call: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!(await this.reserve(chat, period, tokens))) {
      return undefined;
    }
    let result: T;
    try {
      result = await call();
    } catch (error: unknown) {
      await this.adjust(chat, period, -tokens);
      throw error;
    }
    // Outside the try: if this write fails, the reservation must not be returned on top of it.
    await this.adjust(chat, period, result.tokens - tokens);
    return result;
  }

  private async reserve(chat: ChatRef, period: string, tokens: number): Promise<boolean> {
    const { usage, chatUsage, limitTokens, chatLimitTokens } = this.policy;
    if (!(await chatUsage.reserve(chat, period, tokens, chatLimitTokens))) {
      return false;
    }
    if (await usage.reserve(chat.tenantId, period, tokens, limitTokens)) {
      return true;
    }
    await chatUsage.adjust(chat, period, -tokens);
    return false;
  }

  private async adjust(chat: ChatRef, period: string, delta: number): Promise<void> {
    await this.policy.usage.adjust(chat.tenantId, period, delta);
    await this.policy.chatUsage.adjust(chat, period, delta);
  }
}
