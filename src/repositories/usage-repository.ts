import type { QuotaLimits, QuotaPeriods, Usage } from "../domain/quota.ts";
import type { ChatRef } from "./chat-history-repository.ts";

/** Whose quota is counted: a tenant, or one of its chats when `chatId` is present. */
export interface UsageOwner {
  readonly tenantId: string;
  readonly chatId?: string;
}

/** What happened in one chat on one day. Added to what is already recorded. */
export interface UsageRecord extends Usage {
  /** Replies not given for lack of quota. */
  readonly refused: number;
  /** Tokens as billed by the model API, not weighted. */
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Port for the usage data (tenants.md §3, D74). The harness is its only writer. The admin panel, a
 * separate application, only reads it.
 *
 * The adapter must make `reserve` atomic: checking and adding, in every window, is one conditional
 * write, so concurrent calls never pass a limit together (D58).
 */
export interface UsageRepository {
  /**
   * Adds `amount` to the owner's counters only if all of them stay at or below `limits`. A counter
   * of another period starts again from zero. False, with nothing changed, when one would exceed.
   */
  reserve(
    owner: UsageOwner,
    periods: QuotaPeriods,
    amount: Usage,
    limits: QuotaLimits,
  ): Promise<boolean>;
  /**
   * Adds a signed correction, without checking limits: the difference between reserved and actual
   * usage, or the return of a reservation (D62). Counters already in another period are left alone.
   */
  adjust(owner: UsageOwner, periods: QuotaPeriods, delta: Usage): Promise<void>;
  /** Adds to the history of the chat on `day`. */
  record(chat: ChatRef, day: string, record: UsageRecord): Promise<void>;
}
