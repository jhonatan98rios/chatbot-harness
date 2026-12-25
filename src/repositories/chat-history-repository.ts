import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";

/** Result of an append that must not store the same entry twice. */
export type AppendOutcome = "appended" | "exists";

/** Identifies one chat. */
export interface ChatRef {
  readonly tenantId: string;
  readonly chatId: string;
}

/** Identifies one reply: its chat and its key, the last inbound `messageId` it answers. */
export interface ReplyRef extends ChatRef {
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
  /** All stored entries of one chat, in stored order. Empty when the chat has none. */
  findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]>;
  /**
   * Appends the human entry unless one with the same `messageId` is already stored. With `replyAt`
   * (epoch milliseconds), the same write schedules the chat's reply, or postpones it (D71).
   */
  appendHumanIfAbsent(
    tenantId: string,
    chatId: string,
    entry: HumanEntry,
    replyAt?: number,
  ): Promise<AppendOutcome>;
  /** Appends the reply unless a stored one already covers any of the messages it answers. */
  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome>;
  /**
   * Replaces `read`, the whole chat as `findChat` returned it, with `entries` (D20, D33, D73). What
   * was appended since then is kept after them, in the same atomic write. False, with nothing
   * written, when the chat no longer starts with `read`: another worker replaced it.
   */
  replaceHead(
    chat: ChatRef,
    read: readonly ChatEntry[],
    entries: readonly ChatEntry[],
  ): Promise<boolean>;
  /** Sets the delivery state of the reply to `replyTo`, only if it is currently `from`. */
  moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean>;
  /** System prompt of the tenant. The same for all chats of the tenant. */
  findSystemPrompt(tenantId: string): Promise<string>;
  /** IANA time zone of the tenant's business, e.g. "America/Sao_Paulo". */
  findTimeZone(tenantId: string): Promise<string>;
}
