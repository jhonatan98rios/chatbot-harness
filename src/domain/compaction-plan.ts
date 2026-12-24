import type { ChatEntry, HumanEntry } from "./chat-entry.ts";
import { byteSize, inConversationOrder, unanswered } from "./thread.ts";

export interface CompactionLimits {
  /** Chat size in bytes above which compaction runs even without a backlog (D35, D66). */
  readonly thresholdBytes: number;
  /** Most messages and replies kept. Older ones are dropped, oldest first (D61). */
  readonly maxEntries: number;
}

/** What compaction will do with a chat: summarize `older`, drop `dropped` entries, keep `current`. */
export interface CompactionPlan {
  readonly older: readonly ChatEntry[];
  readonly dropped: number;
  /** The messages being answered. Kept as they are, so their reply keeps its key (D46, D71). */
  readonly current: readonly HumanEntry[];
}

/**
 * Decides whether a chat is compacted before the reply to `current`, and how (D66).
 * `current` itself is never a reason to compact: a burst is not a backlog (D71).
 * Undefined when there is nothing to compact. Pure: it is known before any quota is reserved.
 */
export function planCompaction(
  entries: readonly ChatEntry[],
  current: readonly HumanEntry[],
  limits: CompactionLimits,
): CompactionPlan | undefined {
  const currentIds = new Set(current.map((entry) => entry.messageId));
  const rest = entries.filter(
    (entry) => entry.role !== "human" || !currentIds.has(entry.messageId),
  );
  const needed =
    rest.length > 0 && (unanswered(rest).length > 0 || byteSize(entries) > limits.thresholdBytes);
  return needed ? buildPlan(rest, current, limits.maxEntries) : undefined;
}

function buildPlan(
  rest: readonly ChatEntry[],
  current: readonly HumanEntry[],
  maxEntries: number,
): CompactionPlan {
  // An earlier summary is not a message waiting for compaction. It is the oldest entry, so counting
  // it would drop the memory of the whole chat first.
  const summaries = rest.filter((entry) => entry.role === "summary");
  const messages = inConversationOrder(rest.filter((entry) => entry.role !== "summary"));
  // Ordered before the cut: stored order can differ from message time (D31), and the cut must
  // drop the oldest messages, not the first stored ones.
  const newest = messages.slice(-maxEntries);
  // A reply is dropped with its message: alone, it has no question to give it meaning.
  const cutsPair = newest.length < messages.length && newest[0]?.role === "assistant";
  const kept = cutsPair ? newest.slice(1) : newest;
  return {
    older: inConversationOrder([...summaries, ...kept]),
    dropped: messages.length - kept.length,
    current,
  };
}
