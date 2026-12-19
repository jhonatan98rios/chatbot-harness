import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";

/** Result of an append that must not store the same entry twice. */
export type AppendOutcome = "appended" | "exists";

/** Identifies one reply: its chat and the inbound `messageId` it answers. */
export interface ReplyRef {
  readonly tenantId: string;
  readonly chatId: string;
  readonly replyTo: string;
}

/**
 * Port for chat storage. Every call is scoped by tenant.
 *
 * The adapter must make both `append*IfAbsent` atomic (a conditional write on the key),
 * so two copies of a message never both get stored (D42, D46). `moveDelivery` is a
 * conditional update: it writes only when the entry is in state `from`.
 */
export interface ChatHistoryRepository {
  /** All stored entries of one chat, in any order. Empty when the chat has none. */
  findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]>;
  /** Appends the human entry unless one with the same `messageId` is already stored. */
  appendHumanIfAbsent(tenantId: string, chatId: string, entry: HumanEntry): Promise<AppendOutcome>;
  /** Appends the reply unless one with the same `replyTo` is already stored. */
  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome>;
  /** Replaces the whole chat with `entries` (compaction, D20, D33). Creates the chat if absent. */
  replaceChat(tenantId: string, chatId: string, entries: readonly ChatEntry[]): Promise<void>;
  /** Sets the delivery state of the reply to `replyTo`, only if it is currently `from`. */
  moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean>;
  /** System prompt of the tenant. The same for all chats of the tenant. */
  findSystemPrompt(tenantId: string): Promise<string>;
  /** IANA time zone of the tenant's business, e.g. "America/Sao_Paulo". */
  findTimeZone(tenantId: string): Promise<string>;
}
