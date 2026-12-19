import { describe, expect, it } from "bun:test";
import { SqsMessageController } from "../../src/controllers/sqs-message-controller.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import { RecordingThreadDispatcher } from "../support/recording-thread-dispatcher.ts";
import { InMemoryChatHistoryRepository } from "../support/in-memory-chat-history-repository.ts";

const validBody = JSON.stringify({
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  timestamp: 1_700_000_000,
  text: "hello",
});

function setup(): {
  repository: InMemoryChatHistoryRepository;
  dispatcher: RecordingThreadDispatcher;
  controller: SqsMessageController;
} {
  const repository = new InMemoryChatHistoryRepository();
  const dispatcher = new RecordingThreadDispatcher();
  const service = new ChatMessageService(repository, dispatcher);
  return { repository, dispatcher, controller: new SqsMessageController(service) };
}

const noAck = (): Promise<void> => Promise.resolve();

describe("SqsMessageController", () => {
  it("answers a valid message and reports it as answered", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "answered" });
    const stored = await repository.findChat("tenant-a", "chat-1");
    expect(stored.map((message) => message.text)).toEqual(["hello"]);
  });

  it("reports a redelivered answered message as already-answered, without a second reply", async () => {
    const { dispatcher, controller } = setup();
    await controller.handle(validBody, noAck);

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "already-answered" });
    expect(dispatcher.threads).toHaveLength(1);
  });

  it("rejects a body that is not JSON and stores nothing", async () => {
    const { repository, dispatcher, controller } = setup();

    const outcome = await controller.handle("{not json", noAck);

    expect(outcome).toEqual({ status: "rejected", issues: ["body: not valid JSON"] });
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
    expect(dispatcher.threads).toHaveLength(0);
  });

  it("rejects valid JSON that breaks the contract and stores nothing", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(JSON.stringify({ tenantId: "tenant-a" }), noAck);

    expect(outcome.status).toBe("rejected");
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
  });
});
