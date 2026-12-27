/** Kinds of media a customer can send. The harness knows that they arrived, not what is in them. */
export const MEDIA_TYPES = ["audio", "image", "sticker", "video"] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

/** A message received from a WhatsApp chat, already normalized. */
export interface InboundMessage {
  readonly tenantId: string;
  readonly chatId: string;
  readonly messageId: string;
  /** Epoch milliseconds. */
  readonly receivedAt: number;
  /** What the customer wrote. For media, its caption, or empty without one. */
  readonly text: string;
  /** Set when the message is media (D75). */
  readonly media?: MediaType;
}
