/** A text message received from a WhatsApp chat, already normalized. */
export interface InboundMessage {
  readonly tenantId: string;
  readonly chatId: string;
  readonly messageId: string;
  /** Epoch milliseconds. */
  readonly receivedAt: number;
  readonly text: string;
}
