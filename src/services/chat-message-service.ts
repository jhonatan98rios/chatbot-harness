import { toChatMessage, type ChatMessage } from "../domain/chat-message.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";

/** Whole thread of one chat, as handed to inference, sorted by timestamp. */
export interface ChatThread {
  readonly tenantId: string;
  readonly chatId: string;
  readonly messages: readonly ChatMessage[];
}

/**
 * Port for inference and reply. Resolve only after the reply is sent.
 * Reject to keep the message unanswered: SQS redelivers it.
 */
export interface ThreadDispatcher {
  dispatch(thread: ChatThread): Promise<void>;
}

/** Deletes the SQS message that carried an inbound message. Called only after it is answered. */
export type Acknowledge = () => Promise<void>;

/**
 * - `answered`: the reply was sent now and the SQS message was acknowledged.
 * - `already-answered`: a previous delivery was answered; the SQS message was acknowledged.
 * - `in-progress`: another copy of the message is being stored right now. Not acknowledged here.
 */
export type HandleOutcome = "answered" | "already-answered" | "in-progress";

/**
 * Answers one inbound message, reading and writing only through the repository.
 * Nothing is kept in memory after `handle` returns.
 *
 * Steps: read the chat, store the message unless it is already stored, dispatch the
 * whole chat (sorted by timestamp), mark the message answered, acknowledge.
 * A failure before the acknowledgement leaves the SQS message in the queue. A stored
 * but unanswered message is answered again on redelivery, and is not stored twice.
 */
export class ChatMessageService {
  constructor(
    private readonly repository: ChatHistoryRepository,
    private readonly dispatcher: ThreadDispatcher,
  ) {}

  async handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const { tenantId, chatId, messageId } = message;
    const stored = await this.repository.findChat(tenantId, chatId);
    const existing = stored.find((entry) => entry.messageId === messageId);
    if (existing?.answered === true) {
      await acknowledge();
      return "already-answered";
    }

    let messages: readonly ChatMessage[] = stored;
    if (existing === undefined) {
      const entry = toChatMessage(message);
      const outcome = await this.repository.appendIfAbsent(tenantId, chatId, entry);
      if (outcome === "exists") {
        return "in-progress";
      }
      messages = [...stored, entry];
    }

    await this.dispatcher.dispatch({
      tenantId,
      chatId,
      messages: messages.toSorted((a, b) => a.receivedAt - b.receivedAt),
    });
    await this.repository.markAnswered(tenantId, chatId, messageId);
    await acknowledge();
    return "answered";
  }
}
