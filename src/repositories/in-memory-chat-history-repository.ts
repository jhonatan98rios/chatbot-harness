import type { ChatMessage } from "../domain/chat-history.ts";
import type { ChatHistoryRepository } from "./chat-history-repository.ts";

/**
 * In-memory adapter of ChatHistoryRepository. Nothing survives a restart.
 * One map per tenant, so tenant isolation is structural.
 */
export class InMemoryChatHistoryRepository implements ChatHistoryRepository {
  private readonly byTenant: Map<string, Map<string, ChatMessage[]>>;

  constructor() {
    this.byTenant = new Map<string, Map<string, ChatMessage[]>>();
  }

  findMessages(tenantId: string, chatId: string): Promise<readonly ChatMessage[]> {
    return Promise.resolve(this.byTenant.get(tenantId)?.get(chatId) ?? []);
  }

  appendMessage(tenantId: string, chatId: string, message: ChatMessage): Promise<void> {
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
    thread.push(message);
    return Promise.resolve();
  }
}
