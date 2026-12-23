import { expect, it } from "bun:test";
import { periodFor } from "../../src/domain/usage.ts";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";
import { noCompaction } from "../support/no-compaction.ts";

const NOW = 1_700_000_005_000;
const PERIOD = periodFor(NOW);

const message: InboundMessage = {
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  receivedAt: 1_700_000_000_000,
  text: "hello",
};

function service(limitTokens: number, inference: FakeInference, usage: InMemoryUsageRepository) {
  const repository = new InMemoryChatHistoryRepository();
  const sender = new RecordingReplySender();
  const quota = { usage, limitTokens, reserveOutputTokens: 1024 };
  return {
    repository,
    sender,
    service: new ChatMessageService({
      repository,
      inference,
      sender,
      now: () => NOW,
      quota,
      compactor: noCompaction,
    }),
  };
}

it("without quota: stores the message, does not call inference or send, and acknowledges", async () => {
  const usage = new InMemoryUsageRepository();
  const inference = new FakeInference("answer");
  const { repository, sender, service: svc } = service(0, inference, usage);
  let acked = 0;
  const ack: Acknowledge = () => {
    acked += 1;
    return Promise.resolve();
  };

  expect(await svc.handle(message, ack)).toBe("stored-no-quota");
  expect(acked).toBe(1);
  expect(inference.requests).toHaveLength(0);
  expect(sender.sent).toHaveLength(0);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
});

it("records the actual tokens of a successful reply in the period's counter", async () => {
  const usage = new InMemoryUsageRepository();
  const { service: svc } = service(1_000_000, new FakeInference("answer", 0, 40), usage);

  expect(await svc.handle(message, () => Promise.resolve())).toBe("answered");
  expect(await usage.consumed("tenant-a", PERIOD)).toBe(40);
});

it("returns the reservation when inference fails on our side (D62)", async () => {
  const usage = new InMemoryUsageRepository();
  const { service: svc } = service(1_000_000, new FakeInference("answer", 1), usage);

  const error = await failureOf(svc.handle(message, () => Promise.resolve()));
  expect(error).toBeInstanceOf(Error);
  expect(await usage.consumed("tenant-a", PERIOD)).toBe(0);
});
