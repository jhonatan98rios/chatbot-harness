import type { Compactor } from "../../src/services/chat-compactor.ts";

/** Compactor that never changes the chat. For tests that do not exercise compaction. */
export const noCompaction: Compactor = {
  maxSummaryTokens: 0,
  plan: () => undefined,
  compact: (_tenantId, _chatId, entries) => Promise.resolve({ entries, summarized: false }),
};
