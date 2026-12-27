import type { InboundMessage, MediaType } from "./inbound-message.ts";

/** Delivery state of an assistant entry (decisions.md, D46). */
export type Delivery = "pending" | "sending" | "sent" | "unconfirmed" | "rejected";

/** A message received from the customer. Key: `messageId`. */
export interface HumanEntry {
  readonly role: "human";
  readonly messageId: string;
  /** For media, its caption, or empty without one. */
  readonly text: string;
  /** Set when the message is media. The file itself is not kept (D75). */
  readonly media?: MediaType;
  /** Epoch milliseconds, the Lambda timestamp. */
  readonly receivedAt: number;
}

/** A reply generated for one or more inbound messages. Key: `replyTo`, the last of them (D71). */
export interface AssistantEntry {
  readonly role: "assistant";
  readonly replyTo: string;
  /** `messageId` of every message this reply covers, `replyTo` included. The others are pending. */
  readonly answers: readonly string[];
  readonly text: string;
  /** Epoch milliseconds, the generation time. */
  readonly receivedAt: number;
  readonly delivery: Delivery;
}

/**
 * Compacted history of earlier entries, written by compaction (architecture §8, D14).
 * Replaces the entries it summarizes. It has no `messageId`, so it is never a dedupe key.
 */
interface SummaryEntry {
  readonly role: "summary";
  readonly text: string;
  /** Epoch milliseconds of the last entry it summarizes, never later than the message kept after it. */
  readonly receivedAt: number;
}

export type ChatEntry = HumanEntry | AssistantEntry | SummaryEntry;

/** Converts an inbound message into the human entry stored for it. */
export function toHumanEntry(message: InboundMessage): HumanEntry {
  return {
    role: "human",
    messageId: message.messageId,
    text: message.text,
    ...(message.media === undefined ? {} : { media: message.media }),
    receivedAt: message.receivedAt,
  };
}
