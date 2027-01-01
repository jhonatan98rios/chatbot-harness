import type { Usage } from "../../src/domain/quota.ts";
import type { ChatEntry, HumanEntry } from "../../src/domain/chat-entry.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatCompactor } from "../../src/services/chat-compactor.ts";
import { ChatReplyService, type ReplyOutcome } from "../../src/services/chat-reply-service.ts";
import { QuotaGuard } from "../../src/services/quota-guard.ts";
import { FakeInference } from "./fake-inference.ts";
import { FakeSummarizer } from "./fake-summarizer.ts";
import { InMemoryUsageRepository } from "./in-memory-usage-repository.ts";
import { everyWindow } from "./quota-limits.ts";
import { RecordingErrorEvents } from "./recording-error-events.ts";
import { RecordingReplySender } from "./recording-reply-sender.ts";
import { seedChat } from "./seed-chat.ts";

export interface ReplyWorldOptions {
  readonly inference?: FakeInference;
  readonly summarizer?: FakeSummarizer;
  readonly sender?: RecordingReplySender;
  /** Limits in every window. Large unless given. */
  readonly limits?: Partial<Usage>;
  readonly chatLimits?: Partial<Usage>;
  readonly thresholdBytes?: number;
  readonly maxBytes?: number;
}

/** 2023-11-14T22:13:25Z, which is still 19:13 in São Paulo. */
export const NOW = 1_700_000_005_000;
const TODAY = "2023-11-14";
const CHAT = { tenantId: "t", chatId: "c" };
/** `CHAT` when its reply is due. */
export const DUE = { ...CHAT, systemPrompt: "prompt" };

/** One chat and the real reply, quota and compaction services over in-memory storage. */
export class ReplyWorld {
  readonly repository = new InMemoryChatHistoryRepository();
  readonly usage = new InMemoryUsageRepository();
  readonly errors = new RecordingErrorEvents();
  readonly inference: FakeInference;
  readonly summarizer: FakeSummarizer;
  readonly sender: RecordingReplySender;
  /** Entries dropped by each forced cut. */
  readonly cuts: number[] = [];
  readonly service: ChatReplyService;
  now = NOW;

  constructor(options: ReplyWorldOptions = {}) {
    this.inference = options.inference ?? new FakeInference("answer");
    this.summarizer = options.summarizer ?? new FakeSummarizer();
    this.sender = options.sender ?? new RecordingReplySender();
    const policy = {
      limits: everyWindow(options.limits),
      chatLimits: everyWindow(options.chatLimits),
    };
    const errors = this.errors.reporter;
    const quota = new QuotaGuard(this.usage, policy, errors);
    const { repository, inference, sender } = this;
    const compactor = new ChatCompactor({
      repository,
      summarizer: this.summarizer,
      quota,
      thresholdBytes: options.thresholdBytes ?? 1_000_000,
      forcedCut: {
        maxBytes: options.maxBytes ?? 2_000_000,
        onCut: (_chat, dropped) => this.cuts.push(dropped),
      },
    });
    const now = (): number => this.now;
    this.service = new ChatReplyService({
      repository,
      inference,
      sender,
      now,
      quota,
      compactor,
      errors,
    });
  }

  /** Stores the chat, and answers its messages since `pendingSince`. */
  async replyTo(entries: readonly ChatEntry[], pendingSince: number): Promise<ReplyOutcome> {
    await seedChat(this.repository, CHAT, entries);
    return this.service.reply({ ...DUE, pendingSince });
  }

  /** What the tenant and the chat used today. */
  usedToday(): readonly Usage[] {
    const owners = [{ tenantId: CHAT.tenantId }, CHAT];
    return owners.map((owner) => this.usage.used(owner, "day", TODAY));
  }

  stored(): Promise<readonly ChatEntry[]> {
    return this.repository.findChat(CHAT.tenantId, CHAT.chatId);
  }
}

export function human(
  messageId: string,
  receivedAt: number,
  text = `text ${messageId}`,
): HumanEntry {
  return { role: "human", messageId, text, receivedAt };
}

/** The sent reply to one message. */
export function answer(replyTo: string, receivedAt: number, text = `re ${replyTo}`): ChatEntry {
  return { role: "assistant", replyTo, answers: [replyTo], text, receivedAt, delivery: "sent" };
}
