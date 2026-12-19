import type { InboundMessage } from "./inbound-message.ts";

/** Delivery state of an assistant entry (decisions.md, D46). */
export type Delivery = "pending" | "sending" | "sent" | "unconfirmed" | "rejected";

/** A text message received from the customer. Key: `messageId`. */
export interface HumanEntry {
  readonly role: "human";
  readonly messageId: string;
  readonly text: string;
  /** Epoch milliseconds, the Lambda timestamp. */
  readonly receivedAt: number;
}

/** A reply generated for one inbound message. Key: `replyTo`, the inbound `messageId`. */
export interface AssistantEntry {
  readonly role: "assistant";
  readonly replyTo: string;
  readonly text: string;
  /** Epoch milliseconds, the generation time. */
  readonly receivedAt: number;
  readonly delivery: Delivery;
}

export type ChatEntry = HumanEntry | AssistantEntry;

/** Converts an inbound message into the human entry stored for it. */
export function toHumanEntry(message: InboundMessage): HumanEntry {
  return {
    role: "human",
    messageId: message.messageId,
    text: message.text,
    receivedAt: message.receivedAt,
  };
}
