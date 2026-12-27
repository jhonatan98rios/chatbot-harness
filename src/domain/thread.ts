import type { ChatEntry, HumanEntry } from "./chat-entry.ts";
import type { ThreadMessage } from "./thread-message.ts";
import { utf8Length } from "./text-size.ts";

/**
 * Entries in conversation order: messages sorted by their Lambda timestamp (D31), each reply right
 * after the message it answers (D68). Messages with the same time keep their stored order.
 *
 * A reply's own time is when it was generated. In a burst, that is later than the next messages, so
 * sorting by it would put the reply to `m1` after `m2` and end the thread with an assistant turn,
 * which the Messages API rejects.
 */
export function inConversationOrder(entries: readonly ChatEntry[]): readonly ChatEntry[] {
  const sorted = entries.toSorted((a, b) => a.receivedAt - b.receivedAt);
  const asked = new Set(entries.flatMap((e) => (e.role === "human" ? [e.messageId] : [])));
  const replies = new Map(
    entries.flatMap((e) => (e.role === "assistant" ? [[e.replyTo, e] as const] : [])),
  );
  return sorted.flatMap((entry): readonly ChatEntry[] => {
    if (entry.role === "human") {
      const reply = replies.get(entry.messageId);
      return reply === undefined ? [entry] : [entry, reply];
    }
    // Placed with its message above. A reply whose message is gone keeps its own time.
    return entry.role === "assistant" && asked.has(entry.replyTo) ? [] : [entry];
  });
}

/** The thread as a model reads it: in conversation order, with summaries labeled as such. */
export function toThreadMessages(entries: readonly ChatEntry[]): readonly ThreadMessage[] {
  return inConversationOrder(entries).map(toThreadMessage);
}

function toThreadMessage(entry: ChatEntry): ThreadMessage {
  if (entry.role === "summary") {
    return { role: "human", text: `Summary of the earlier conversation:\n${entry.text}` };
  }
  if (entry.role === "human" && entry.media !== undefined) {
    // Without this note, the model would not know what the customer refers to.
    const note = `[The customer sent this type of media: ${entry.media}. You cannot open it.]`;
    return { role: "human", text: `${note}\n${entry.text}`.trim() };
  }
  return { role: entry.role, text: entry.text };
}

/** Human messages that no reply in `entries` covers, in conversation order. */
export function unanswered(entries: readonly ChatEntry[]): readonly HumanEntry[] {
  const answered = new Set(
    entries.flatMap((entry) => (entry.role === "assistant" ? entry.answers : [])),
  );
  return inConversationOrder(entries).filter(
    (entry): entry is HumanEntry => entry.role === "human" && !answered.has(entry.messageId),
  );
}

/**
 * True when everything waiting for a reply is media without a caption, so there is nothing for the
 * model to read (D75). A text of any age still waiting makes it false: the model answers it.
 */
export function onlyMediaWaits(entries: readonly ChatEntry[]): boolean {
  return unanswered(entries).every((entry) => entry.media !== undefined && entry.text === "");
}

/** Most messages one reply covers. The model reads older ones of a longer burst as context (D71). */
const MAX_MESSAGES_PER_REPLY = 10;

/**
 * The burst the next reply covers: the newest unanswered messages since `pendingSince` (D71).
 * Older unanswered messages, for example stored while there was no quota, are context (D60).
 */
export function messagesToAnswer(
  entries: readonly ChatEntry[],
  pendingSince: number,
): readonly HumanEntry[] {
  return unanswered(entries)
    .filter((entry) => entry.receivedAt >= pendingSince)
    .slice(-MAX_MESSAGES_PER_REPLY);
}

/** Size of the entries as UTF-8 JSON. The metric of the cut, and of compaction (D14, D35, D73). */
export function byteSize(entries: readonly ChatEntry[]): number {
  return utf8Length(JSON.stringify(entries));
}
