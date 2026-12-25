import type { ChatRef } from "./chat-history-repository.ts";

/**
 * Port for the quota counter of one chat (D72). It is stored in the chat document, for the current
 * period only. It keeps one chat from using up the quota of its tenant.
 *
 * As in `UsageRepository`, the check and the increment of `reserve` are one atomic write.
 */
export interface ChatUsageRepository {
  /**
   * Adds `tokens` to the chat's counter only if the result stays at or below `limit`. A counter of
   * another period starts again from zero. False, with nothing changed, when it would exceed.
   */
  reserve(chat: ChatRef, period: string, tokens: number, limit: number): Promise<boolean>;
  /** Adds a signed correction, unless the counter is already in another period. */
  adjust(chat: ChatRef, period: string, delta: number): Promise<void>;
}
