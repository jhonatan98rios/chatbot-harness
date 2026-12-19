import type { InboundMessage } from "./inbound-message.ts";

/**
 * One stored message of a chat. Only human messages exist for now.
 * `answered` is true once the reply for this message has been sent.
 */
export interface ChatMessage {
  readonly messageId: string;
  readonly role: "human";
  readonly text: string;
  readonly receivedAt: number;
  readonly answered: boolean;
}

/** Converts an inbound message into the entry stored for it, not yet answered. */
export function toChatMessage(message: InboundMessage): ChatMessage {
  return {
    messageId: message.messageId,
    role: "human",
    text: message.text,
    receivedAt: message.receivedAt,
    answered: false,
  };
}
