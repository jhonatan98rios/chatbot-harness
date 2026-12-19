import { describe, expect, it } from "bun:test";
import type { ChatMessage } from "../../src/domain/chat-history.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";

function message(messageId: string): ChatMessage {
  return { messageId, role: "human", text: messageId, receivedAt: 1 };
}

describe("InMemoryChatHistoryRepository", () => {
  it("returns no messages for a chat that never received any", async () => {
    const repository = new InMemoryChatHistoryRepository();
    expect(await repository.findMessages("tenant-a", "chat-1")).toEqual([]);
  });

  it("keeps messages of a chat in arrival order", async () => {
    const repository = new InMemoryChatHistoryRepository();
    await repository.appendMessage("tenant-a", "chat-1", message("m1"));
    await repository.appendMessage("tenant-a", "chat-1", message("m2"));
    expect(await repository.findMessages("tenant-a", "chat-1")).toEqual([
      message("m1"),
      message("m2"),
    ]);
  });

  it("isolates the same chat id across tenants", async () => {
    const repository = new InMemoryChatHistoryRepository();
    await repository.appendMessage("tenant-a", "chat-1", message("m1"));
    expect(await repository.findMessages("tenant-b", "chat-1")).toEqual([]);
  });
});
