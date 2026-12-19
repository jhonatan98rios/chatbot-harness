import type { AssistantEntry, ChatEntry, HumanEntry } from "../domain/chat-entry.ts";
import { toHumanEntry } from "../domain/chat-entry.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";

/** One entry of the thread handed to inference, in the order it is sent. */
export interface ThreadMessage {
  readonly role: "human" | "assistant";
  readonly text: string;
}

export interface InferenceRequest {
  readonly systemPrompt: string;
  /** Epoch milliseconds of this inference call, so the model knows the current date. */
  readonly sentAt: number;
  /** IANA time zone used to show `sentAt` to the model. */
  readonly timeZone: string;
  /** Whole chat, sorted by `receivedAt` (D31). */
  readonly messages: readonly ThreadMessage[];
}

/** Port for inference. Resolves with the reply text, or rejects when no reply was produced. */
export interface Inference {
  generateReply(request: InferenceRequest): Promise<string>;
}

export interface OutboundReply {
  readonly tenantId: string;
  readonly chatId: string;
  readonly replyTo: string;
  readonly text: string;
}

/** Port for the outbound channel (WhatsApp). Resolves only when the send is accepted. */
export interface ReplySender {
  send(reply: OutboundReply): Promise<void>;
}

/** Deletes the SQS message that carried an inbound message. Called only once it is answered. */
export type Acknowledge = () => Promise<void>;

/**
 * - `answered`: the reply was sent now and the SQS message was acknowledged.
 * - `already-answered`: a previous delivery was final; the SQS message was acknowledged.
 * - `unconfirmed`: a previous send had an unknown outcome; it is marked and not sent again.
 * - `in-progress`: another copy is being stored right now. Not acknowledged here.
 * - `discarded`: tenant not active. Acknowledged, nothing stored (gateway, D59).
 * - `stored`: billing not active. Human message stored, no reply, acknowledged (gateway, D59).
 */
export type HandleOutcome =
  "answered" | "already-answered" | "unconfirmed" | "in-progress" | "discarded" | "stored";

/**
 * Answers one inbound message through the repository, the inference port and the sender port.
 * Nothing is kept in memory after `handle` returns.
 *
 * 1. Read the chat. If a reply exists for this message, resume from its delivery state.
 * 2. Otherwise store the human entry if absent, call inference with the whole chat,
 *    store the reply as `pending`, send it, mark it `sent`, acknowledge.
 * A failure before the acknowledgement leaves the SQS message in the queue; on redelivery
 * the stored state decides what happens next (no second inference call, no second send).
 */
export class ChatMessageService {
  constructor(
    private readonly repository: ChatHistoryRepository,
    private readonly inference: Inference,
    private readonly sender: ReplySender,
    private readonly now: () => number,
  ) {}

  async handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const { tenantId, chatId, messageId } = message;
    const stored = await this.repository.findChat(tenantId, chatId);
    const reply = stored.find((entry) => isReplyTo(entry, messageId));
    if (reply !== undefined) {
      return this.resume(tenantId, chatId, reply, acknowledge);
    }

    let thread: readonly ChatEntry[] = stored;
    if (!stored.some((entry) => isHumanWith(entry, messageId))) {
      const entry = toHumanEntry(message);
      if ((await this.repository.appendHumanIfAbsent(tenantId, chatId, entry)) === "exists") {
        return "in-progress";
      }
      thread = [...stored, entry];
    }

    const text = await this.inference.generateReply({
      systemPrompt: await this.repository.findSystemPrompt(tenantId),
      sentAt: this.now(),
      timeZone: await this.repository.findTimeZone(tenantId),
      messages: toThreadMessages(thread),
    });
    const pending: AssistantEntry = {
      role: "assistant",
      replyTo: messageId,
      text,
      receivedAt: this.now(),
      delivery: "pending",
    };
    if ((await this.repository.appendReplyIfAbsent(tenantId, chatId, pending)) === "exists") {
      return "in-progress";
    }
    return this.send(tenantId, chatId, pending, acknowledge);
  }

  /** Resumes a stored reply from its delivery state. Inference is never called here. */
  private async resume(
    tenantId: string,
    chatId: string,
    reply: AssistantEntry,
    acknowledge: Acknowledge,
  ): Promise<HandleOutcome> {
    if (reply.delivery === "pending") {
      return this.send(tenantId, chatId, reply, acknowledge);
    }
    if (reply.delivery === "sending") {
      // Outcome unknown: the previous attempt may have reached WhatsApp. Never send again (D46).
      await this.repository.moveDelivery(
        { tenantId, chatId, replyTo: reply.replyTo },
        "sending",
        "unconfirmed",
      );
      await acknowledge();
      return "unconfirmed";
    }
    await acknowledge();
    return "already-answered";
  }

  private async send(
    tenantId: string,
    chatId: string,
    reply: AssistantEntry,
    acknowledge: Acknowledge,
  ): Promise<HandleOutcome> {
    const ref = { tenantId, chatId, replyTo: reply.replyTo };
    const claimed = await this.repository.moveDelivery(ref, "pending", "sending");
    if (!claimed) {
      return "in-progress";
    }
    // If send rejects, the state stays `sending` and the message is not acknowledged.
    await this.sender.send({ tenantId, chatId, replyTo: reply.replyTo, text: reply.text });
    await this.repository.moveDelivery(ref, "sending", "sent");
    await acknowledge();
    return "answered";
  }
}

function isReplyTo(entry: ChatEntry, messageId: string): entry is AssistantEntry {
  return entry.role === "assistant" && entry.replyTo === messageId;
}

function isHumanWith(entry: ChatEntry, messageId: string): entry is HumanEntry {
  return entry.role === "human" && entry.messageId === messageId;
}

function toThreadMessages(entries: readonly ChatEntry[]): ThreadMessage[] {
  return entries
    .toSorted((a, b) => a.receivedAt - b.receivedAt)
    .map((entry) => ({ role: entry.role, text: entry.text }));
}
