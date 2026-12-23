import type { ChatEntry, HumanEntry } from "./chat-entry.ts";
import { byteSize, hasUnanswered, inConversationOrder } from "./thread.ts";

export interface CompactionLimits {
  /** Chat size in bytes above which compaction runs even without a backlog (D35, D66). */
  readonly thresholdBytes: number;
  /** Most entries summarized. Older ones are dropped, oldest first (D61). */
  readonly maxEntries: number;
}

/** What compaction will do with a chat: summarize `older`, drop `dropped` entries, keep `current`. */
export interface CompactionPlan {
  readonly older: readonly ChatEntry[];
  readonly dropped: number;
  /** The message being answered. Kept as it is, so its reply keeps its key (D46). */
  readonly current: HumanEntry;
}

/**
 * Decides whether a chat is compacted before the reply to `currentMessageId`, and how (D66).
 * Undefined when there is nothing to compact. Pure: it is known before any quota is reserved.
 */
export function planCompaction(
  entries: readonly ChatEntry[],
  currentMessageId: string,
  limits: CompactionLimits,
): CompactionPlan | undefined {
  const isCurrent = (entry: ChatEntry): entry is HumanEntry =>
    entry.role === "human" && entry.messageId === currentMessageId;
  const current = entries.find(isCurrent);
  const rest = entries.filter((entry) => !isCurrent(entry));
  const needed =
    rest.length > 0 && (hasUnanswered(rest) || byteSize(entries) > limits.thresholdBytes);
  return current && needed ? buildPlan(rest, current, limits.maxEntries) : undefined;
}

function buildPlan(
  rest: readonly ChatEntry[],
  current: HumanEntry,
  maxEntries: number,
): CompactionPlan {
  // Sorted before the cut: stored order can differ from message time (D31), and the cut must
  // drop the oldest messages, not the first stored ones.
  const older = inConversationOrder(rest).slice(-maxEntries);
  return { older, dropped: rest.length - older.length, current };
}
