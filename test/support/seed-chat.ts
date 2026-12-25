import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import type {
  ChatHistoryRepository,
  ChatRef,
} from "../../src/repositories/chat-history-repository.ts";

/** Stores a new chat with exactly `entries`, of any role. */
export async function seedChat(
  repository: Pick<ChatHistoryRepository, "appendHumanIfAbsent" | "replaceHead">,
  chat: ChatRef,
  entries: readonly ChatEntry[],
): Promise<void> {
  const first = { role: "human" as const, messageId: "seed", text: "seed", receivedAt: 0 };
  await repository.appendHumanIfAbsent(chat.tenantId, chat.chatId, first);
  await repository.replaceHead(chat, [first], entries);
}
