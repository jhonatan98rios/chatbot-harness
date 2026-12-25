import type { ChatRef } from "../../src/repositories/chat-history-repository.ts";
import type { ChatUsageRepository } from "../../src/repositories/chat-usage-repository.ts";

/** Test double of ChatUsageRepository. Single-threaded JS makes each call atomic. */
export class InMemoryChatUsageRepository implements ChatUsageRepository {
  private readonly counters = new Map<string, { period: string; consumed: number }>();

  reserve(chat: ChatRef, period: string, tokens: number, limit: number): Promise<boolean> {
    const consumed = this.consumed(chat, period) + tokens;
    if (consumed > limit) return Promise.resolve(false);
    this.counters.set(keyOf(chat), { period, consumed });
    return Promise.resolve(true);
  }

  adjust(chat: ChatRef, period: string, delta: number): Promise<void> {
    const counter = this.counters.get(keyOf(chat));
    if (counter?.period === period) counter.consumed += delta;
    return Promise.resolve();
  }

  consumed(chat: ChatRef, period: string): number {
    const counter = this.counters.get(keyOf(chat));
    return counter?.period === period ? counter.consumed : 0;
  }
}

function keyOf({ tenantId, chatId }: ChatRef): string {
  return JSON.stringify([tenantId, chatId]);
}
