import type { AssistantEntry, ChatEntry } from "../domain/chat-entry.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import { messagesToAnswer, onlyMediaWaits, toThreadMessages } from "../domain/thread.ts";
import { periodsFor, quotaTokens, type QuotaPeriods } from "../domain/quota.ts";
import { estimateTokens } from "../domain/text-size.ts";
import type { ChatHistoryRepository, ChatRef } from "../repositories/chat-history-repository.ts";
import type { Compactor } from "./chat-compactor.ts";
import type { ErrorReporter } from "./error-reporter.ts";
import type { ModelCall, QuotaGuard } from "./quota-guard.ts";
import { ReplyDelivery, type ReplySender } from "./reply-delivery.ts";

export interface InferenceRequest {
  readonly systemPrompt: string;
  /** Epoch milliseconds of this inference call, so the model knows the current date. */
  readonly sentAt: number;
  /** IANA time zone used to show `sentAt` to the model. */
  readonly timeZone: string;
  /** Whole chat, in conversation order (D31, D68). */
  readonly messages: readonly ThreadMessage[];
}

/** A reply and what it cost. `text` is empty when the call was billed but gave no reply. */
export interface InferenceResult extends ModelCall {
  readonly text: string;
}

/** Port for inference. Rejects when the call failed and reported no usage. */
export interface Inference {
  /** Most output tokens of a reply. Used to reserve quota before the call. */
  readonly maxOutputTokens: number;
  generateReply(request: InferenceRequest): Promise<InferenceResult>;
}

/**
 * Reply to media, which the harness cannot open (D75). Fixed, so it uses no tokens and never invents
 * what was in the file. In Portuguese, the language of the customers of every tenant.
 */
export const MEDIA_NOTICE =
  "Desculpe, ainda não consigo abrir áudios, vídeos, imagens ou figurinhas. " +
  "Pode me mandar por texto, por favor?";

/** Ports and settings of the reply service. */
export interface ChatReplyDeps {
  readonly repository: ChatHistoryRepository;
  readonly inference: Inference;
  readonly sender: ReplySender;
  readonly now: () => number;
  readonly quota: QuotaGuard;
  readonly compactor: Compactor;
  readonly errors: ErrorReporter;
}

/** A chat to answer. Unanswered messages older than `pendingSince` are only context (D60, D71). */
export interface DueChat extends ChatRef {
  readonly pendingSince: number;
  /** Of the tenant, as it is now (D9). */
  readonly systemPrompt: string;
}

/**
 * - `answered`: one reply to all the pending messages was sent.
 * - `nothing-pending`: every message already had a reply.
 * - `no-quota`: quota of the tenant or of the chat used up. The messages stay stored, without a
 *   reply (D59, D60, D74).
 * - `in-progress`: another worker is answering the chat. Check it again later.
 */
export type ReplyOutcome = "answered" | "nothing-pending" | "no-quota" | "in-progress";

/**
 * Answers the pending messages of one chat with a single reply (D71), through the repository, the
 * inference port and the sender port. Nothing is kept in memory after `reply` returns.
 *
 * 1. Read the chat. Finish any reply an earlier attempt left `pending` or `sending` (D46).
 * 2. Cut the oldest messages of a chat too large to send (D73).
 * 3. Call inference under the quota, or take the fixed notice when only media waits (D75). Without quota, stop: the messages are stored, not answered (D59).
 * 4. Store the reply as `pending` with the messages it answers, send it, mark it `sent`.
 * 5. Compact the chat, also under the quota (D73). The customer already has the reply.
 *
 * It rejects on failure and can be called again: the stored state decides what is left to do (no
 * second inference call for a stored reply, no second send).
 */
export class ChatReplyService {
  private readonly delivery: ReplyDelivery;

  constructor(private readonly deps: ChatReplyDeps) {
    this.delivery = new ReplyDelivery(deps.repository, deps.sender, deps.errors);
  }

  async reply({ tenantId, chatId, pendingSince, systemPrompt }: DueChat): Promise<ReplyOutcome> {
    const { repository, compactor, now } = this.deps;
    const chat: ChatRef = { tenantId, chatId };
    const stored = await this.readSettled(chat);
    const thread = stored && (await compactor.cut(chat, stored, systemPrompt));
    if (thread === undefined) return "in-progress";
    const current = messagesToAnswer(thread, pendingSince);
    const last = current.at(-1);
    if (last === undefined) return "nothing-pending";

    const timeZone = await repository.findTimeZone(tenantId);
    const sentAt = now();
    const periods = periodsFor(sentAt, timeZone);
    const messages = toThreadMessages(thread);
    const text = onlyMediaWaits(thread)
      ? await this.mediaNotice(chat, periods)
      : await this.generate(chat, periods, { systemPrompt, sentAt, timeZone, messages });
    if (text === undefined) return "no-quota";

    const reply: AssistantEntry = {
      role: "assistant",
      replyTo: last.messageId,
      answers: current.map((entry) => entry.messageId),
      text,
      receivedAt: now(),
      delivery: "pending",
    };
    if (!(await this.storeAndSend(chat, reply))) return "in-progress";
    await compactor.compact(chat, periods, thread, current);
    return "answered";
  }

  /** The chat, with no reply left half sent. Undefined when another worker is sending one. */
  private async readSettled(chat: ChatRef): Promise<readonly ChatEntry[] | undefined> {
    const { repository } = this.deps;
    const thread = await repository.findChat(chat.tenantId, chat.chatId);
    const unfinished = thread.filter(
      (entry): entry is AssistantEntry =>
        entry.role === "assistant" &&
        (entry.delivery === "pending" || entry.delivery === "sending"),
    );
    if (unfinished.length === 0) return thread;
    for (const reply of unfinished) {
      if (!(await this.delivery.resume({ ...chat, reply }))) return undefined;
    }
    // Read again: the cut writes entries back, and an old delivery state would send a reply twice.
    return repository.findChat(chat.tenantId, chat.chatId);
  }

  /** The notice, charged as one reply, because Meta bills it like any other. Undefined without quota. */
  private async mediaNotice(chat: ChatRef, periods: QuotaPeriods): Promise<string | undefined> {
    const notice = { text: MEDIA_NOTICE, inputTokens: 0, outputTokens: 0 };
    const most = { replies: 1, tokens: 0 };
    return (await this.deps.quota.run(chat, periods, most, () => Promise.resolve(notice)))?.text;
  }

  /** The reply text. Undefined, with no call made, when there is no quota. */
  private async generate(
    chat: ChatRef,
    periods: QuotaPeriods,
    request: InferenceRequest,
  ): Promise<string | undefined> {
    const { inference, quota } = this.deps;
    const input = estimateTokens(JSON.stringify(request));
    const most = { replies: 1, tokens: quotaTokens(input, inference.maxOutputTokens) };
    const result = await quota.run(chat, periods, most, () => inference.generateReply(request));
    // Outside the quota run: the call was billed, so it stays charged (D73).
    if (result?.text === "") {
      throw new Error("inference returned no text");
    }
    return result?.text;
  }

  /** False when another worker has already answered, or is sending. */
  private async storeAndSend(chat: ChatRef, reply: AssistantEntry): Promise<boolean> {
    const { tenantId, chatId } = chat;
    const outcome = await this.deps.repository.appendReplyIfAbsent(tenantId, chatId, reply);
    return outcome === "appended" && this.delivery.send({ ...chat, reply });
  }
}
