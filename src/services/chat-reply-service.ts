import type { AssistantEntry, ChatEntry, HumanEntry } from "../domain/chat-entry.ts";
import { estimateTokens } from "../domain/usage.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { Compactor } from "./chat-compactor.ts";
import { ReplyDelivery, type ReplySender } from "./reply-delivery.ts";
import { QuotaGuard, type QuotaPolicy } from "./quota-guard.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import { messagesToAnswer, toThreadMessages } from "../domain/thread.ts";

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

/** Ports and settings of the reply service. */
export interface ChatReplyDeps {
  readonly repository: ChatHistoryRepository;
  readonly inference: Inference;
  readonly sender: ReplySender;
  readonly now: () => number;
  readonly quota: QuotaPolicy;
  readonly compactor: Compactor;
}

/** A chat to answer. Unanswered messages older than `pendingSince` are backlog (D60, D71). */
export interface DueChat {
  readonly tenantId: string;
  readonly chatId: string;
  readonly pendingSince: number;
}

/**
 * - `answered`: one reply to all the pending messages was sent.
 * - `nothing-pending`: every message already had a reply.
 * - `no-quota`: quota exhausted. The messages stay stored, without a reply (D59, D60).
 * - `in-progress`: another worker is answering the chat. Check it again later.
 */
export type ReplyOutcome = "answered" | "nothing-pending" | "no-quota" | "in-progress";

/**
 * Answers the pending messages of one chat with a single reply (D71), through the repository, the
 * inference port and the sender port. Nothing is kept in memory after `reply` returns.
 *
 * 1. Read the chat. Finish any reply an earlier attempt left `pending` or `sending` (D46).
 * 2. Reserve quota for the call, sized for the compacted chat when compaction is planned. Without
 *    quota, stop: the messages are stored, not answered (D59).
 * 3. Compact the chat if planned, call inference, record the actual tokens, store the reply as
 *    `pending` with the messages it answers, send it, mark it `sent`. If compaction or inference
 *    fails, the reservation is returned (D62).
 * It rejects on failure and can be called again: the stored state decides what is left to do (no
 * second inference call for a stored reply, no second send).
 */
export class ChatReplyService {
  private readonly quota: QuotaGuard;
  private readonly delivery: ReplyDelivery;

  constructor(private readonly deps: ChatReplyDeps) {
    this.quota = new QuotaGuard(deps.quota);
    this.delivery = new ReplyDelivery(deps.repository, deps.sender);
  }

  async reply(chat: DueChat): Promise<ReplyOutcome> {
    const { tenantId, chatId, pendingSince } = chat;
    const { repository } = this.deps;
    const thread = await repository.findChat(tenantId, chatId);
    for (const entry of thread) {
      if (entry.role !== "assistant") continue;
      if (!(await this.delivery.resume({ tenantId, chatId, reply: entry }))) return "in-progress";
    }
    const current = messagesToAnswer(thread, pendingSince);
    const last = current.at(-1);
    if (last === undefined) {
      return "nothing-pending";
    }
    const result = await this.generate(chat, thread, current);
    if (result === undefined) {
      return "no-quota";
    }
    const pending: AssistantEntry = {
      role: "assistant",
      replyTo: last.messageId,
      answers: current.map((entry) => entry.messageId),
      text: result.text,
      receivedAt: this.deps.now(),
      delivery: "pending",
    };
    if ((await repository.appendReplyIfAbsent(tenantId, chatId, pending)) === "exists") {
      return "in-progress";
    }
    const sent = await this.delivery.send({ tenantId, chatId, reply: pending });
    return sent ? "answered" : "in-progress";
  }

  /**
   * Compaction and inference under the tenant's quota. Undefined when there is no quota.
   *
   * The reservation covers the request that will be sent, not the stored chat. Reserving for the
   * whole backlog would refuse a chat larger than the limit in every period: it would never be
   * compacted, so it would never be answered (D60).
   */
  private async generate(
    { tenantId, chatId }: DueChat,
    thread: readonly ChatEntry[],
    current: readonly HumanEntry[],
  ): Promise<InferenceResult | undefined> {
    const { compactor, inference } = this.deps;
    const request = await this.buildRequest(tenantId, thread);
    const plan = compactor.plan(thread, current);
    const wholeTokens = requestTokens(request);
    if (plan === undefined) {
      return this.quota.run(tenantId, request.sentAt, wholeTokens, () =>
        inference.generateReply(request),
      );
    }
    const currentOnly = { ...request, messages: toThreadMessages(current) };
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
}

function requestTokens(request: InferenceRequest): number {
  return estimateTokens(JSON.stringify(request));
}
