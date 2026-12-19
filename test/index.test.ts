import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, HARNESS_NAME, type Harness } from "../src/index.ts";
import { InMemoryChatHistoryRepository } from "../src/repositories/in-memory-chat-history-repository.ts";
import { RecordingThreadDispatcher } from "./support/recording-thread-dispatcher.ts";

describe("entrypoint", () => {
  it("exports the harness name", () => {
    expect(HARNESS_NAME).toBe("bun-harness");
  });
});

describe("createHarness", () => {
  const harnesses: Harness[] = [];
  const repository = new InMemoryChatHistoryRepository();
  const dispatcher = new RecordingThreadDispatcher();

  function build(): Harness {
    const harness = createHarness({ repository, dispatcher });
    harnesses.push(harness);
    return harness;
  }

  afterEach(() => {
    for (const harness of harnesses.splice(0)) {
      harness.service.close();
    }
  });

  it("wires the controller to a service that stores valid messages", async () => {
    const { controller } = build();
    const body = JSON.stringify({
      tenantId: "tenant-a",
      chatId: "chat-1",
      messageId: "msg-1",
      timestamp: 1_700_000_000,
      text: "hello",
    });

    const outcome = await controller.handle(body, () => Promise.resolve());

    expect(outcome).toEqual({ status: "stored" });
    expect(await repository.findMessages("tenant-a", "chat-1")).toEqual([
      { messageId: "msg-1", role: "human", text: "hello", receivedAt: 1_700_000_000_000 },
    ]);
  });

  it("rejects invalid input through the wired controller and stores nothing", async () => {
    const { controller } = build();

    const outcome = await controller.handle("not json", () => Promise.resolve());

    expect(outcome).toEqual({ status: "rejected", issues: ["body: not valid JSON"] });
    expect(await repository.findMessages("tenant-a", "chat-invalid")).toEqual([]);
  });
});
