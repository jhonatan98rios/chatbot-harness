import type { AssistantEntry, ChatEntry, HumanEntry } from "../domain/chat-entry.ts";
import { toHumanEntry } from "../domain/chat-entry.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import { estimateTokens } from "../domain/usage.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { Compactor } from "./chat-compactor.ts";
import { QuotaGuard, type QuotaPolicy } from "./quota-guard.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import { toThreadMessages } from "../domain/thread.ts";

export interface InferenceRequest {
  readonly systemPrompt: string;
  /** Epoch milliseconds of this inference call, so the model knows the current date. */
  readonly sentAt: number;
  /** IANA time zone used to show `sentAt` to the model. */
  readonly timeZone: string;
  /** Whole chat, in conversation order (D31, D68). */
  readonly messages: readonly ThreadMessage[];
}

/** A reply and the tokens it consumed (input plus output). */
export interface InferenceResult {
  readonly text: string;
  readonly tokens: number;
}

/** Port for inference. Resolves with the reply, or rejects when no reply was produced. */
export interface Inference {
  generateReply(request: InferenceRequest): Promise<InferenceResult>;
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

/** Ports and settings of the message service. */
export interface ChatMessageDeps {
  readonly repository: ChatHistoryRepository;
  readonly inference: Inference;
  readonly sender: ReplySender;
  readonly now: () => number;
  readonly quota: QuotaPolicy;
  readonly compactor: Compactor;
}

/**
 * Answers one inbound message through the repository, the inference port and the sender port.
 * Nothing is kept in memory after `handle` returns.
 *
 * 1. Read the chat. If a reply exists for this message, resume from its delivery state.
 * 2. Otherwise store the human entry if absent. Reserve quota for the call, sized for the compacted
 *    chat when compaction is planned. Without quota, acknowledge and stop: the message is stored,
 *    not answered (D59).
 * 3. Compact the chat if planned, call inference, record the actual tokens, store the reply as
 *    `pending`, send it, mark it `sent`, acknowledge. If compaction or inference fails, the
 *    reservation is returned (D62).
 * A failure before the acknowledgement leaves the SQS message in the queue; on redelivery
 * the stored state decides what happens next (no second inference call, no second send).
 */
export class ChatMessageService {
  private readonly quota: QuotaGuard;

  constructor(private readonly deps: ChatMessageDeps) {
    this.quota = new QuotaGuard(deps.quota);
  }

  async handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const { tenantId, chatId, messageId } = message;
    const stored = await this.deps.repository.findChat(tenantId, chatId);
    const reply = stored.find((entry) => isReplyTo(entry, messageId));
    if (reply !== undefined) {
      return this.resume(tenantId, chatId, reply, acknowledge);
    }
    const thread = await this.storeHuman(message, stored);
    if (thread === undefined) {
      return "in-progress";
    }
    return this.answer(message, thread, acknowledge);
  }

  /** Stores the human entry unless it is there. Returns the thread, or undefined on a lost race. */
  private async storeHuman(
    message: InboundMessage,
    stored: readonly ChatEntry[],
  ): Promise<readonly ChatEntry[] | undefined> {
    const { tenantId, chatId, messageId } = message;
    if (stored.some((entry) => isHumanWith(entry, messageId))) {
      return stored;
    }
    const entry = toHumanEntry(message);
    if ((await this.deps.repository.appendHumanIfAbsent(tenantId, chatId, entry)) === "exists") {
      return undefined;
    }
    return [...stored, entry];
  }

  /** Generates, stores and sends the reply. Without quota, acknowledges the stored message (D59). */
  private async answer(
    message: InboundMessage,
    thread: readonly ChatEntry[],
    acknowledge: Acknowledge,
  ): Promise<HandleOutcome> {
    const { tenantId, chatId, messageId } = message;
    const result = await this.generate(message, thread);
    if (result === undefined) {
      await acknowledge();
      return "stored";
    }
    const pending: AssistantEntry = {
      role: "assistant",
      replyTo: messageId,
      text: result.text,
      receivedAt: this.deps.now(),
      delivery: "pending",
    };
    if ((await this.deps.repository.appendReplyIfAbsent(tenantId, chatId, pending)) === "exists") {
      return "in-progress";
    }
    return this.send(tenantId, chatId, pending, acknowledge);
  }

  /**
   * Compaction and inference under the tenant's quota. Undefined when there is no quota.
   *
   * The reservation covers the request that will be sent, not the stored chat. Reserving for the
   * whole backlog would refuse a chat larger than the limit in every period: it would never be
   * compacted, so it would never be answered (D60).
   */
  private async generate(
    message: InboundMessage,
    thread: readonly ChatEntry[],
  ): Promise<InferenceResult | undefined> {
    const { tenantId, chatId, messageId } = message;
    const { compactor, inference } = this.deps;
    const request = await this.buildRequest(tenantId, thread);
    const plan = compactor.plan(thread, messageId);
    const wholeTokens = requestTokens(request);
    if (plan === undefined) {
      return this.quota.run(tenantId, request.sentAt, wholeTokens, () =>
        inference.generateReply(request),
      );
    }
    const currentOnly = { ...request, messages: toThreadMessages([plan.current]) };
    // The minimum keeps a small backlog from being refused for a summary larger than itself.
    const projected = Math.min(
      wholeTokens,
      requestTokens(currentOnly) + compactor.maxSummaryTokens,
    );
    return this.quota.run(tenantId, request.sentAt, projected, async (raiseTo) => {
      // Compaction runs only with quota, and its model calls are not charged (D60, D63).
      const { entries, summarized } = await compactor.compact(tenantId, chatId, thread, plan);
      const compacted = { ...request, messages: toThreadMessages(entries) };
      // Without a summary the chat is still long (D14, D61), so the projection may not cover it.
      const covered = summarized || (await raiseTo(requestTokens(compacted)));
      return covered ? inference.generateReply(compacted) : undefined;
    });
  }

  private async buildRequest(
    tenantId: string,
    thread: readonly ChatEntry[],
  ): Promise<InferenceRequest> {
    return {
      systemPrompt: await this.deps.repository.findSystemPrompt(tenantId),
      sentAt: this.deps.now(),
      timeZone: await this.deps.repository.findTimeZone(tenantId),
      messages: toThreadMessages(thread),
    };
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
      await this.deps.repository.moveDelivery(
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
    const claimed = await this.deps.repository.moveDelivery(ref, "pending", "sending");
    if (!claimed) {
      return "in-progress";
    }
    // If send rejects, the state stays `sending` and the message is not acknowledged.
    await this.deps.sender.send({ tenantId, chatId, replyTo: reply.replyTo, text: reply.text });
    await this.deps.repository.moveDelivery(ref, "sending", "sent");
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

function requestTokens(request: InferenceRequest): number {
  return estimateTokens(JSON.stringify(request));
}
