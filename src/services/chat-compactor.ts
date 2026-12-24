import type { ChatEntry, HumanEntry } from "../domain/chat-entry.ts";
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

/** The chat to answer from after compaction ran. */
export interface CompactionResult {
  readonly entries: readonly ChatEntry[];
  /** False when no summary was stored: the chat was kept whole (D14, D71) or only cut (D61). */
  readonly summarized: boolean;
}

/**
 * Compacts a chat before it is answered. Planning is separate from running, because the quota
 * reservation depends on the plan and compaction must not run without quota (D60).
 */
export interface Compactor {
  readonly maxSummaryTokens: number;
  /** Undefined when the chat does not need compaction. */
  plan(entries: readonly ChatEntry[], current: readonly HumanEntry[]): CompactionPlan | undefined;
  /** Runs the plan and stores the result, unless the chat changed meanwhile (D71). */
  compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    plan: CompactionPlan,
  ): Promise<CompactionResult>;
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
 * summarized by the model and the chat is replaced by `[summary, ...messages being answered]`.
 *
 * The summary is accepted only if it is strictly smaller than the chat (D14). If the model call
 * fails, or the result is not smaller, the chat is kept as it is, unless it is above the forced cut:
 * then the oldest messages are dropped anyway (D61, D69).
 *
 * Messages keep arriving while the model runs. The replacement is stored only if the chat has not
 * grown; otherwise it would erase them. The chat is then kept, and a later reply compacts it (D71).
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

  plan(entries: readonly ChatEntry[], current: readonly HumanEntry[]): CompactionPlan | undefined {
    return planCompaction(entries, current, {
      thresholdBytes: this.thresholdBytes,
      maxEntries: this.forcedCut?.maxEntries ?? Number.POSITIVE_INFINITY,
    });
  }

  async compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    plan: CompactionPlan,
  ): Promise<CompactionResult> {
    const summary = await this.summarize(plan);
    const summarized = summary !== undefined && byteSize(summary) < byteSize(entries);
    if (!summarized && plan.dropped === 0) {
      return { entries, summarized };
    }
    // The cut protects the chat document and the model context, so it cannot depend on a model
    // call that is most likely to fail exactly when the chat is too large.
    const compacted = summarized ? summary : [...plan.older, ...plan.current];
    if (!(await this.repository.replaceChat(tenantId, chatId, entries.length, compacted))) {
      return { entries, summarized: false };
    }
    if (plan.dropped > 0) {
      this.forcedCut?.onCut(tenantId, chatId, plan.dropped);
    }
    return { entries: compacted, summarized };
  }

  /** Model summary of the older entries plus the current messages. Undefined when the call fails. */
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
    // The reply to an earlier message can be newer than the current messages. The summary must still
    // sort before them, so its time never passes the first one.
    const times = [older.at(-1), current[0]].flatMap((entry) => entry?.receivedAt ?? []);
    return [{ role: "summary", text, receivedAt: Math.min(...times) }, ...current];
  }
}
