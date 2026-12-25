import type { AssistantEntry, ChatEntry, Delivery, HumanEntry } from "../domain/chat-entry.ts";
import type {
  AppendOutcome,
  ChatHistoryRepository,
  ChatRef,
  ReplyRef,
} from "./chat-history-repository.ts";
import type { ClaimedChat, ReplyScheduleRepository } from "./reply-schedule-repository.ts";

/** Time zone of every tenant until the tenant document has one. */
export const MOCK_TIME_ZONE = "America/Sao_Paulo";

interface Schedule {
  readonly replyAt: number;
  readonly pendingSince: number;
  readonly attempts: number;
  readonly lockedUntil?: number;
}

interface InMemoryChat {
  readonly entries: ChatEntry[];
  schedule: Schedule | undefined;
}

/**
 * In-memory adapter of the chat and reply schedule ports. Nothing survives the process.
 * One map per tenant, so tenant isolation is structural. Stands in for MongoDB until it is built.
 */
export class InMemoryChatHistoryRepository
  implements ChatHistoryRepository, ReplyScheduleRepository
{
  private readonly byTenant = new Map<string, Map<string, InMemoryChat>>();

  findChat(tenantId: string, chatId: string): Promise<readonly ChatEntry[]> {
    return Promise.resolve(this.chatOf(tenantId, chatId).entries.slice());
  }

  replaceHead(
    { tenantId, chatId }: ChatRef,
    read: readonly ChatEntry[],
    entries: readonly ChatEntry[],
  ): Promise<boolean> {
    const current = this.chatOf(tenantId, chatId).entries;
    const [last, stored] = [read.at(-1), current[read.length - 1]];
    const same =
      last !== undefined &&
      last.role === stored?.role &&
      last.receivedAt === stored.receivedAt &&
      last.text === stored.text;
    if (!same) return Promise.resolve(false);
    current.splice(0, read.length, ...entries);
    return Promise.resolve(true);
  }

  appendHumanIfAbsent(
    tenantId: string,
    chatId: string,
    entry: HumanEntry,
    replyAt?: number,
  ): Promise<AppendOutcome> {
    const chat = this.chatOf(tenantId, chatId);
    const exists = chat.entries.some(
      (stored) => stored.role === "human" && stored.messageId === entry.messageId,
    );
    if (!exists && replyAt !== undefined) {
      const pendingSince = Math.min(chat.schedule?.pendingSince ?? Infinity, entry.receivedAt);
      chat.schedule = { attempts: 0, ...chat.schedule, replyAt, pendingSince };
    }
    return Promise.resolve(appendUnless(exists, chat.entries, entry));
  }

  appendReplyIfAbsent(
    tenantId: string,
    chatId: string,
    entry: AssistantEntry,
  ): Promise<AppendOutcome> {
    const { entries } = this.chatOf(tenantId, chatId);
    const exists = entries.some(
      (stored) =>
        stored.role === "assistant" && stored.answers.some((id) => entry.answers.includes(id)),
    );
    return Promise.resolve(appendUnless(exists, entries, entry));
  }

  moveDelivery(ref: ReplyRef, from: Delivery, to: Delivery): Promise<boolean> {
    const { entries } = this.chatOf(ref.tenantId, ref.chatId);
    const index = entries.findIndex(
      (stored) =>
        stored.role === "assistant" && stored.replyTo === ref.replyTo && stored.delivery === from,
    );
    const current = entries[index];
    if (current?.role !== "assistant") {
      return Promise.resolve(false);
    }
    entries[index] = { ...current, delivery: to };
    return Promise.resolve(true);
  }

  claimDue(tenantId: string, now: number, lockedUntil: number): Promise<ClaimedChat | undefined> {
    const due = [...(this.byTenant.get(tenantId) ?? [])]
      .flatMap(([chatId, { schedule }]) => (schedule === undefined ? [] : [{ chatId, schedule }]))
      .filter(({ schedule }) => schedule.replyAt <= now && (schedule.lockedUntil ?? 0) <= now)
      .toSorted((a, b) => a.schedule.replyAt - b.schedule.replyAt)[0];
    if (due === undefined) return Promise.resolve(undefined);
    const { chatId, schedule } = due;
    const claimed = { ...schedule, lockedUntil, attempts: schedule.attempts + 1 };
    this.chatOf(tenantId, chatId).schedule = claimed;
    return Promise.resolve({ tenantId, chatId, ...claimed });
  }

  complete(claim: ClaimedChat): Promise<void> {
    this.release(claim, ({ replyAt, pendingSince }) =>
      replyAt === claim.replyAt ? undefined : { replyAt, pendingSince, attempts: 0 },
    );
    return Promise.resolve();
  }

  retry(claim: ClaimedChat, replyAt: number): Promise<void> {
    this.release(claim, ({ pendingSince, attempts }) => ({ replyAt, pendingSince, attempts }));
    return Promise.resolve();
  }

  findTimeZone(): Promise<string> {
    return Promise.resolve(MOCK_TIME_ZONE);
  }

  /** Applies `next` only while the claim still holds the lock. */
  private release(claim: ClaimedChat, next: (current: Schedule) => Schedule | undefined): void {
    const chat = this.chatOf(claim.tenantId, claim.chatId);
    if (chat.schedule?.lockedUntil === claim.lockedUntil) {
      chat.schedule = next(chat.schedule);
    }
  }

  private chatOf(tenantId: string, chatId: string): InMemoryChat {
    let chats = this.byTenant.get(tenantId);
    if (chats === undefined) {
      chats = new Map<string, InMemoryChat>();
      this.byTenant.set(tenantId, chats);
    }
    let chat = chats.get(chatId);
    if (chat === undefined) {
      chat = { entries: [], schedule: undefined };
      chats.set(chatId, chat);
    }
    return chat;
  }
}

function appendUnless(exists: boolean, entries: ChatEntry[], entry: ChatEntry): AppendOutcome {
  if (exists) {
    return "exists";
  }
  entries.push(entry);
  return "appended";
}
