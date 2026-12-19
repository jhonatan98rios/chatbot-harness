import { describe, expect, it } from "bun:test";
import { SqsMessageController } from "../../src/controllers/sqs-message-controller.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { noCompaction } from "../support/no-compaction.ts";

const validBody = JSON.stringify({
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  timestamp: 1_700_000_000,
  text: "hello",
});

function setup(): {
  repository: InMemoryChatHistoryRepository;
  inference: FakeInference;
  controller: SqsMessageController;
} {
  const repository = new InMemoryChatHistoryRepository();
  const inference = new FakeInference("answer");
  const service = new ChatMessageService({
    repository,
    inference,
    sender: new RecordingReplySender(),
    now: () => 0,
    quota: quotaPolicy(),
    compactor: noCompaction,
  });
  return { repository, inference, controller: new SqsMessageController(service) };
}

const noAck = (): Promise<void> => Promise.resolve();

describe("SqsMessageController", () => {
  it("answers a valid message and reports it as answered", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "answered" });
    const stored = await repository.findChat("tenant-a", "chat-1");
    expect(stored.map((entry) => entry.text)).toEqual(["hello", "answer"]);
  });

  it("reports a redelivered answered message as already-answered, without a second inference call", async () => {
    const { inference, controller } = setup();
    await controller.handle(validBody, noAck);

    const outcome = await controller.handle(validBody, noAck);

    expect(outcome).toEqual({ status: "already-answered" });
    expect(inference.requests).toHaveLength(1);
  });

  it("rejects a body that is not JSON and stores nothing", async () => {
    const { repository, inference, controller } = setup();

    const outcome = await controller.handle("{not json", noAck);

    expect(outcome).toEqual({ status: "rejected", issues: ["body: not valid JSON"] });
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
    expect(inference.requests).toHaveLength(0);
  });

  it("rejects valid JSON that breaks the contract and stores nothing", async () => {
    const { repository, controller } = setup();

    const outcome = await controller.handle(JSON.stringify({ tenantId: "tenant-a" }), noAck);

    expect(outcome.status).toBe("rejected");
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
  });
});
