import type { ChatEntry } from "./chat-entry.ts";
import type { ThreadMessage } from "./thread-message.ts";

/** Entries sorted by `receivedAt` (D31). Entries with the same time keep their stored order. */
export function sortByTime(entries: readonly ChatEntry[]): readonly ChatEntry[] {
  return entries.toSorted((a, b) => a.receivedAt - b.receivedAt);
}

/** The thread as a model reads it: sorted (D31), with summaries labeled as such. */
export function toThreadMessages(entries: readonly ChatEntry[]): readonly ThreadMessage[] {
  return sortByTime(entries).map(toThreadMessage);
}

function toThreadMessage(entry: ChatEntry): ThreadMessage {
  if (entry.role === "summary") {
    return { role: "human", text: `Summary of the earlier conversation:\n${entry.text}` };
  }
  return { role: entry.role, text: entry.text };
}

/** True when some human message has no reply in `entries`. */
export function hasUnanswered(entries: readonly ChatEntry[]): boolean {
  const answered = new Set(
    entries.flatMap((entry) => (entry.role === "assistant" ? [entry.replyTo] : [])),
  );
  return entries.some((entry) => entry.role === "human" && !answered.has(entry.messageId));
}

/** Size of the entries as UTF-8 JSON. The metric of the compaction trigger and check (D14, D35). */
export function byteSize(entries: readonly ChatEntry[]): number {
  return new TextEncoder().encode(JSON.stringify(entries)).length;
}
