import type { InboundMessage } from "./inbound-message.ts";

/** One entry of a chat history, LangChain style. Only human messages exist for now. */
export interface ChatMessage {
  readonly messageId: string;
  readonly role: "human";
  readonly text: string;
  readonly receivedAt: number;
}

export class ChatHistoryMismatchError extends Error {
  constructor() {
    super("message does not belong to this chat history");
    this.name = "ChatHistoryMismatchError";
  }
}

/** Converts an inbound message into the entry stored in a chat history. */
export function toChatMessage(message: InboundMessage): ChatMessage {
  return {
    messageId: message.messageId,
    role: "human",
    text: message.text,
    receivedAt: message.receivedAt,
  };
}

/**
 * History of one chat, owned by one tenant.
 *
 * Mutable on purpose: appending copies nothing, so memory grows only by the
 * message itself. The service that owns the history mutates it after the
 * message is persisted.
 */
export class ChatHistory {
  readonly tenantId: string;
  readonly chatId: string;
  private readonly entries: ChatMessage[] = [];
  private readonly messageIds = new Set<string>();
  private totalBytes = 0;

  private constructor(tenantId: string, chatId: string) {
    this.tenantId = tenantId;
    this.chatId = chatId;
  }

  /** Opens a history, optionally restored from already stored messages (arrival order). */
  static open(tenantId: string, chatId: string, stored: readonly ChatMessage[] = []): ChatHistory {
    const history = new ChatHistory(tenantId, chatId);
    for (const message of stored) {
      history.add(message);
    }
    return history;
  }

  /** Read-only view. Do not copy it on every read. */
  get messages(): readonly ChatMessage[] {
    return this.entries;
  }

  /** UTF-8 bytes of message text. Excludes object overhead. */
  get estimatedBytes(): number {
    return this.totalBytes;
  }

  /** True when a message with this id was already appended (SQS redelivery check). */
  hasMessage(messageId: string): boolean {
    return this.messageIds.has(messageId);
  }

  appendInbound(message: InboundMessage): void {
    if (message.tenantId !== this.tenantId || message.chatId !== this.chatId) {
      throw new ChatHistoryMismatchError();
    }
    this.add(toChatMessage(message));
  }

  private add(message: ChatMessage): void {
    this.entries.push(message);
    this.messageIds.add(message.messageId);
    this.totalBytes += Buffer.byteLength(message.text, "utf8");
  }
}
