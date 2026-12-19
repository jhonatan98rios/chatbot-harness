import type { ChatMessage } from "../../src/domain/chat-message.ts";
import type {
  AppendOutcome,
  ChatHistoryRepository,
} from "../../src/repositories/chat-history-repository.ts";

/**
 * Test double of ChatHistoryRepository. Not a production adapter: nothing survives
 * the process. One map per tenant, so tenant isolation is structural.
 * `failNextAppends` makes the next appends reject, to simulate storage errors.
 */
export class InMemoryChatHistoryRepository implements ChatHistoryRepository {
  appendCalls = 0;
  private readonly byTenant = new Map<string, Map<string, ChatMessage[]>>();
  private appendFailures = 0;

  failNextAppends(count: number): void {
    this.appendFailures = count;
  }

  findChat(tenantId: string, chatId: string): Promise<readonly ChatMessage[]> {
    return Promise.resolve(this.threadOf(tenantId, chatId).slice());
  }

  async appendIfAbsent(
    tenantId: string,
    chatId: string,
    message: ChatMessage,
  ): Promise<AppendOutcome> {
    this.appendCalls += 1;
    await Bun.sleep(5);
    if (this.appendFailures > 0) {
      this.appendFailures -= 1;
      throw new Error("append failed");
    }
    const thread = this.threadOf(tenantId, chatId);
    if (thread.some((entry) => entry.messageId === message.messageId)) {
      return "exists";
    }
    this.store(tenantId, chatId).push(message);
    return "appended";
  }

  markAnswered(tenantId: string, chatId: string, messageId: string): Promise<void> {
    const thread = this.store(tenantId, chatId);
    const index = thread.findIndex((entry) => entry.messageId === messageId);
    const current = thread[index];
    if (current !== undefined) {
      thread[index] = { ...current, answered: true };
    }
    return Promise.resolve();
  }

  private threadOf(tenantId: string, chatId: string): ChatMessage[] {
    return this.byTenant.get(tenantId)?.get(chatId) ?? [];
  }

  private store(tenantId: string, chatId: string): ChatMessage[] {
    let chats = this.byTenant.get(tenantId);
    if (chats === undefined) {
      chats = new Map<string, ChatMessage[]>();
      this.byTenant.set(tenantId, chats);
    }
    let thread = chats.get(chatId);
    if (thread === undefined) {
      thread = [];
      chats.set(chatId, thread);
    }
    return thread;
  }
}
