import { afterEach, describe, expect, it } from "bun:test";
import { SqsMessageController } from "../../src/controllers/sqs-message-controller.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { RecordingThreadDispatcher } from "../support/recording-thread-dispatcher.ts";

const validBody = JSON.stringify({
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  timestamp: 1_700_000_000,
  text: "hello",
});

const services: ChatMessageService[] = [];

afterEach(() => {
  for (const service of services) {
    service.close();
  }
  services.length = 0;
});

function setup(): { repository: InMemoryChatHistoryRepository; controller: SqsMessageController } {
  const repository = new InMemoryChatHistoryRepository();
  const service = new ChatMessageService(repository, new RecordingThreadDispatcher(), {
    debounceMs: 60_000,
    maxUnanswered: 10,
  });
  services.push(service);
  return { repository, controller: new SqsMessageController(service) };
}

const noAck = (): Promise<void> => Promise.resolve();

describe("SqsMessageController", () => {
  it("stores a valid message in its tenant and chat", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "stored" });
    const stored = await repository.findMessages("tenant-a", "chat-1");
    expect(stored.map((message) => message.text)).toEqual(["hello"]);
  });

  it("reports a redelivered message as duplicate and stores it once", async () => {
    const { repository, controller } = setup();
    await controller.handle(validBody, noAck);

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "duplicate" });
    expect(await repository.findMessages("tenant-a", "chat-1")).toHaveLength(1);
  });

  it("rejects a body that is not JSON and stores nothing", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle("{not json", noAck);

    expect(outcome).toEqual({ status: "rejected", issues: ["body: not valid JSON"] });
    expect(await repository.findMessages("tenant-a", "chat-1")).toEqual([]);
  });

  it("rejects valid JSON that breaks the contract and stores nothing", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(JSON.stringify({ tenantId: "tenant-a" }), noAck);

    expect(outcome.status).toBe("rejected");
    expect(await repository.findMessages("tenant-a", "chat-1")).toEqual([]);
  });
});
