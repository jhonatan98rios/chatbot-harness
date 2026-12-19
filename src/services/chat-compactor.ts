import type { ChatEntry } from "../domain/chat-entry.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";

/** Port for the compaction model call. Not charged to the tenant's quota (D63). */
export interface Summarizer {
  summarize(messages: readonly ThreadMessage[]): Promise<string>;
}

/** Compacts a chat before it is answered. Returns the entries to answer from. */
export interface Compactor {
  compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    currentMessageId: string,
  ): Promise<readonly ChatEntry[]>;
}

/** Defense for extreme backlogs (D61). Older entries beyond `maxEntries` are dropped, oldest first. */
export interface ForcedCut {
  maxEntries: number;
  onCut(tenantId: string, chatId: string, dropped: number): void;
}

const NO_CUT: ForcedCut = { maxEntries: Number.POSITIVE_INFINITY, onCut: () => undefined };

/**
 * Compaction (architecture §8, D14, D26, D35, D60).
 *
 * Runs before a reply when the chat has a backlog (human messages stored without a reply, because
 * the tenant had no quota) or when the chat is larger than `thresholdBytes`. The whole chat is
 * summarized by the model and replaced by `[summary, current message]`. The current message is
 * kept as it is, so its reply keeps its key (D46).
 *
 * The result is accepted only if it is strictly smaller than the chat (D14). If the model call
 * fails, or the result is not smaller, the chat is kept as it is.
 */
export class ChatCompactor implements Compactor {
  constructor(
    private readonly repository: Pick<ChatHistoryRepository, "replaceChat">,
    private readonly summarizer: Summarizer,
    private readonly thresholdBytes: number,
    private readonly forcedCut: ForcedCut = NO_CUT,
  ) {}

  async compact(
    tenantId: string,
    chatId: string,
    entries: readonly ChatEntry[],
    currentMessageId: string,
  ): Promise<readonly ChatEntry[]> {
    const index = entries.findIndex(
      (entry) => entry.role === "human" && entry.messageId === currentMessageId,
    );
    const current = entries[index];
    if (index < 0 || current === undefined) {
      return entries;
    }
    const older = entries.filter((_, position) => position !== index);
    if (older.length === 0 || !needsCompaction(entries, older, this.thresholdBytes)) {
      return entries;
    }
    const kept = older.slice(-this.forcedCut.maxEntries);
    const dropped = older.length - kept.length;
    const compacted = await this.summarize(kept, current, entries);
    if (compacted === undefined) {
      return entries;
    }
    await this.repository.replaceChat(tenantId, chatId, compacted);
    if (dropped > 0) {
      this.forcedCut.onCut(tenantId, chatId, dropped);
    }
    return compacted;
  }

  /** Model summary of the older entries. Undefined when the call fails or the result is not smaller. */
  private async summarize(
    older: readonly ChatEntry[],
    current: ChatEntry,
    entries: readonly ChatEntry[],
  ): Promise<readonly ChatEntry[] | undefined> {
    let text: string;
    try {
      text = await this.summarizer.summarize(older.map(toMessage));
    } catch {
      return undefined;
    }
    const summary: ChatEntry = {
      role: "summary",
      text,
      receivedAt: Math.max(...older.map((entry) => entry.receivedAt)),
    };
    const compacted: ChatEntry[] = [summary, current];
    return byteSize(compacted) < byteSize(entries) ? compacted : undefined;
  }
}

function needsCompaction(
  entries: readonly ChatEntry[],
  older: readonly ChatEntry[],
  thresholdBytes: number,
): boolean {
  return hasBacklog(older) || byteSize(entries) > thresholdBytes;
}

/** A human message older than the current one that has no reply. */
function hasBacklog(older: readonly ChatEntry[]): boolean {
  const answered = new Set(
    older.flatMap((entry) => (entry.role === "assistant" ? [entry.replyTo] : [])),
  );
  return older.some((entry) => entry.role === "human" && !answered.has(entry.messageId));
}

function byteSize(entries: readonly ChatEntry[]): number {
  return new TextEncoder().encode(JSON.stringify(entries)).length;
}

function toMessage(entry: ChatEntry): ThreadMessage {
  if (entry.role === "summary") return { role: "human", text: entry.text };
  return { role: entry.role, text: entry.text };
}
