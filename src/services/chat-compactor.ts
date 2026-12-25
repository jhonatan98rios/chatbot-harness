import type { ChatEntry, HumanEntry } from "../domain/chat-entry.ts";
import { cutOldest, planCompaction } from "../domain/compaction-plan.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import { byteSize, toThreadMessages } from "../domain/thread.ts";
import { estimateTokens, quotaTokens, utf8Length } from "../domain/usage.ts";
import type { ChatHistoryRepository, ChatRef } from "../repositories/chat-history-repository.ts";
import type { QuotaGuard } from "./quota-guard.ts";

/** A summary and the quota tokens its call consumed. */
export interface SummaryResult {
  /** Undefined when the call was billed but gave no complete summary. */
  readonly text: string | undefined;
  readonly tokens: number;
}

/** Port for the compaction model call. Rejects when the call failed and reported no usage. */
export interface Summarizer {
  /** Most output tokens of a summary. Used to reserve quota before the call. */
  readonly maxSummaryTokens: number;
  summarize(messages: readonly ThreadMessage[]): Promise<SummaryResult>;
}

/** Hard limit of a prompt (D61, D73). The oldest messages above it are dropped. */
export interface ForcedCut {
  /** Most bytes of the system prompt and the chat together. */
  readonly maxBytes: number;
  onCut(chat: ChatRef, dropped: number): void;
}

/** Keeps chats small, so that each call stays cheap (architecture §8, D73). */
export interface Compactor {
  /**
   * Before a reply: drops the oldest messages of a chat too large to send, with no model call.
   * Resolves with the chat as it is now stored, or undefined when another worker changed it.
   */
  cut(
    chat: ChatRef,
    thread: readonly ChatEntry[],
    systemPrompt: string,
  ): Promise<readonly ChatEntry[] | undefined>;
  /** After the reply to `answered`: summarizes what came before it, if large and if quota allows. */
  compact(
    chat: ChatRef,
    period: string,
    thread: readonly ChatEntry[],
    answered: readonly HumanEntry[],
  ): Promise<void>;
}

export interface ChatCompactorDeps {
  readonly repository: Pick<ChatHistoryRepository, "replaceHead">;
  readonly summarizer: Summarizer;
  readonly quota: QuotaGuard;
  /** Size of the older entries above which they are summarized (D35). */
  readonly thresholdBytes: number;
  readonly forcedCut: ForcedCut;
}

/**
 * Compaction (architecture §8, D14, D26, D73). The entries read are replaced by
 * `[summary, ...answered]`; the reply and the messages that arrived meanwhile stay after them.
 *
 * The summary is accepted only if it makes the chat strictly smaller. Without an accepted summary
 * the chat is kept, and the next reply tries again. It cannot grow past the forced cut.
 */
export class ChatCompactor implements Compactor {
  constructor(private readonly deps: ChatCompactorDeps) {}

  async cut(
    chat: ChatRef,
    thread: readonly ChatEntry[],
    systemPrompt: string,
  ): Promise<readonly ChatEntry[] | undefined> {
    const { repository, forcedCut } = this.deps;
    const kept = cutOldest(thread, forcedCut.maxBytes - utf8Length(systemPrompt));
    if (kept.length === thread.length) return thread;
    if (!(await repository.replaceHead(chat, thread, kept))) return undefined;
    forcedCut.onCut(chat, thread.length - kept.length);
    return kept;
  }

  async compact(
    chat: ChatRef,
    period: string,
    thread: readonly ChatEntry[],
    answered: readonly HumanEntry[],
  ): Promise<void> {
    const older = planCompaction(thread, answered, this.deps.thresholdBytes);
    if (older === undefined) return;
    const text = await this.summarize(chat, period, older);
    if (text === undefined) return;
    // A reply can be newer than the messages answered after it. The summary must still sort before
    // them, so its time never passes the first one.
    const times = [older.at(-1), answered[0]].flatMap((entry) => entry?.receivedAt ?? []);
    const compacted = [
      { role: "summary" as const, text, receivedAt: Math.min(...times) },
      ...answered,
    ];
    if (byteSize(compacted) < byteSize(thread)) {
      await this.deps.repository.replaceHead(chat, thread, compacted);
    }
  }

  /** Undefined without quota, or when the call gave no summary. */
  private async summarize(
    chat: ChatRef,
    period: string,
    older: readonly ChatEntry[],
  ): Promise<string | undefined> {
    const { summarizer, quota } = this.deps;
    const messages = toThreadMessages(older);
    const input = estimateTokens(JSON.stringify(messages));
    const tokens = quotaTokens(input, summarizer.maxSummaryTokens);
    try {
      return (await quota.run(chat, period, tokens, () => summarizer.summarize(messages)))?.text;
    } catch {
      // The reply was already sent. The chat is kept as it is (D14).
      return undefined;
    }
  }
}
