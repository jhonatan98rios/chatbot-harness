import type { ChatMessage } from "../domain/chat-history.ts";

/**
 * Port for chat history storage. Implementations live in this folder
 * (MongoDB in production, in-memory in tests). Every call is scoped by tenant.
 *
 * Messages are appended one by one, never re-saved as a whole thread.
 */
export interface ChatHistoryRepository {
  /** Stored messages of one chat in arrival order. Empty when the chat has none. */
  findMessages(tenantId: string, chatId: string): Promise<readonly ChatMessage[]>;
  /** Persists one message. Called before the message enters memory. */
  appendMessage(tenantId: string, chatId: string, message: ChatMessage): Promise<void>;
}
