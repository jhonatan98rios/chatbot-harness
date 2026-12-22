import type { ChatEntry } from "../domain/chat-entry.ts";
import { type CompactionPlan, planCompaction } from "../domain/compaction-plan.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import { byteSize, toThreadMessages } from "../domain/thread.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";

/** Port for the compaction model call. Not charged to the tenant's quota (D63). */
export interface Summarizer {
  /** Most tokens a summary can have. Used to reserve quota before the summary exists. */
  readonly maxSummaryTokens: number;
  summarize(messages: readonly ThreadMessage[]): Promise<string>;
}

/**
 * Compacts a chat before it is answered. Planning is separate from running, because the quota
 * reservation depends on the plan and compaction must not run without quota (D60).
 */
export interface Compactor {
  readonly maxSummaryTokens: number;
  /** Undefined when the chat does not need compaction. */
  plan(entries: readonly ChatEntry[], currentMessageId: string): CompactionPlan | undefined;
  /** Runs the plan. Returns the new entries, or undefined when the chat was kept as it is (D14). */
  compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    plan: CompactionPlan,
  ): Promise<readonly ChatEntry[] | undefined>;
}

/** Defense for extreme backlogs (D61). Older entries beyond `maxEntries` are dropped, oldest first. */
export interface ForcedCut {
  maxEntries: number;
  onCut(tenantId: string, chatId: string, dropped: number): void;
}

/**
 * Compaction (architecture §8, D14, D26, D35, D60).
 *
 * `planCompaction` decides when and what. This class runs the plan: the older entries are
 * summarized by the model and the chat is replaced by `[summary, current message]`.
 *
 * The result is accepted only if it is strictly smaller than the chat (D14). If the model call
 * fails, or the result is not smaller, the chat is kept as it is.
 */
export class ChatCompactor implements Compactor {
  constructor(
    private readonly repository: Pick<ChatHistoryRepository, "replaceChat">,
    private readonly summarizer: Summarizer,
    private readonly thresholdBytes: number,
    private readonly forcedCut?: ForcedCut,
  ) {}

  get maxSummaryTokens(): number {
    return this.summarizer.maxSummaryTokens;
  }

  plan(entries: readonly ChatEntry[], currentMessageId: string): CompactionPlan | undefined {
    return planCompaction(entries, currentMessageId, {
      thresholdBytes: this.thresholdBytes,
      maxEntries: this.forcedCut?.maxEntries ?? Number.POSITIVE_INFINITY,
    });
  }

  async compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    plan: CompactionPlan,
  ): Promise<readonly ChatEntry[] | undefined> {
    const compacted = await this.summarize(plan);
    if (compacted === undefined || byteSize(compacted) >= byteSize(entries)) {
      return undefined;
    }
    await this.repository.replaceChat(tenantId, chatId, compacted);
    if (plan.dropped > 0) {
      this.forcedCut?.onCut(tenantId, chatId, plan.dropped);
    }
    return compacted;
  }

  /** Model summary of the older entries plus the current message. Undefined when the call fails. */
  private async summarize({
    older,
    current,
  }: CompactionPlan): Promise<readonly ChatEntry[] | undefined> {
    let text: string;
    try {
      text = await this.summarizer.summarize(toThreadMessages(older));
    } catch {
      return undefined;
    }
    // In a burst, the reply to an earlier message can be newer than the current message. The summary
    // must still sort before the current message, so its time never passes it.
    const lastOlder = older.at(-1)?.receivedAt ?? current.receivedAt;
    const receivedAt = Math.min(lastOlder, current.receivedAt);
    return [{ role: "summary", text, receivedAt }, current];
  }
}
