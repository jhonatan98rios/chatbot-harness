import type { ChatEntry, HumanEntry } from "./chat-entry.ts";
import { byteSize, inConversationOrder } from "./thread.ts";

/**
 * The chat without its oldest messages, so that it fits in `maxBytes` (D61, D73). `entries` itself
 * when it already fits. Pure: the caller stores the result.
 *
 * - An earlier summary is kept. It is the oldest entry, so cutting it would drop the memory of the
 *   whole chat first.
 * - The newest message is kept even when it does not fit: there is always something to answer.
 * - A reply is cut with its message: alone, it has no question to give it meaning.
 */
export function cutOldest(entries: readonly ChatEntry[], maxBytes: number): readonly ChatEntry[] {
  if (byteSize(entries) <= maxBytes) return entries;
  const summaries = entries.filter((entry) => entry.role === "summary");
  // Ordered before the cut: stored order can differ from message time (D31).
  const messages = inConversationOrder(entries.filter((entry) => entry.role !== "summary"));
  let room = maxBytes - byteSize(summaries);
  const lastCut = messages.findLastIndex((entry) => {
    room -= byteSize([entry]);
    return room < 0;
  });
  const newest = messages.slice(Math.min(lastCut + 1, messages.length - 1));
  return [...summaries, ...(newest[0]?.role === "assistant" ? newest.slice(1) : newest)];
}

/**
 * The entries to summarize once `answered` got its reply: everything before it, in conversation
 * order (D73). Undefined when they are not above `thresholdBytes` (D35).
 *
 * The messages just answered do not count and are kept as they are, so the model still reads the
 * last exchange word by word. They are summarized when they are no longer the last ones.
 */
export function planCompaction(
  thread: readonly ChatEntry[],
  answered: readonly HumanEntry[],
  thresholdBytes: number,
): readonly ChatEntry[] | undefined {
  const answeredIds = new Set(answered.map((entry) => entry.messageId));
  const older = thread.filter(
    (entry) => entry.role !== "human" || !answeredIds.has(entry.messageId),
  );
  return byteSize(older) > thresholdBytes ? inConversationOrder(older) : undefined;
}
