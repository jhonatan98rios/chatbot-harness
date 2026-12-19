import type { ChatMessage } from "../domain/chat-message.ts";

/** Result of an append that must not store a message twice. */
export type AppendOutcome = "appended" | "exists";

/**
 * Port for chat storage. MongoDB is the only state of the harness; the production
 * adapter is not written yet. Every call is scoped by tenant.
 *
 * The adapter must make `appendIfAbsent` atomic (for example, a conditional update
 * on `messages.messageId`), so two copies of a message never both get stored.
 */
export interface ChatHistoryRepository {
  /** All stored messages of one chat, in any order. Empty when the chat has none. */
  findChat(tenantId: string, chatId: string): Promise<readonly ChatMessage[]>;
  /** Appends the message unless one with the same `messageId` is already stored in that chat. */
  appendIfAbsent(tenantId: string, chatId: string, message: ChatMessage): Promise<AppendOutcome>;
  /** Marks a stored message as answered. */
  markAnswered(tenantId: string, chatId: string, messageId: string): Promise<void>;
}
