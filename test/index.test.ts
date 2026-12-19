import { describe, expect, it } from "bun:test";
import { createHarness, HARNESS_NAME } from "../src/index.ts";
import { RecordingThreadDispatcher } from "./support/recording-thread-dispatcher.ts";
import { InMemoryChatHistoryRepository } from "./support/in-memory-chat-history-repository.ts";

describe("entrypoint", () => {
  it("exports the harness name", () => {
    expect(HARNESS_NAME).toBe("bun-harness");
  });
});

describe("createHarness", () => {
  it("wires the controller to a service that answers valid messages", async () => {
    const repository = new InMemoryChatHistoryRepository();
    const dispatcher = new RecordingThreadDispatcher();
    const { controller } = createHarness({ repository, dispatcher });
    const body = JSON.stringify({
      tenantId: "tenant-a",
      chatId: "chat-1",
      messageId: "msg-1",
      timestamp: 1_700_000_000,
      text: "hello",
    });

    const outcome = await controller.handle(body, () => Promise.resolve());

    expect(outcome).toEqual({ status: "answered" });
    expect(dispatcher.threads).toHaveLength(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
      {
        messageId: "msg-1",
        role: "human",
        text: "hello",
        receivedAt: 1_700_000_000_000,
        answered: true,
      },
    ]);
  });
});
