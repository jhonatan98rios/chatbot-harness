import { expect, it } from "bun:test";
import { periodFor } from "../../src/domain/usage.ts";
import type { HumanEntry } from "../../src/domain/chat-entry.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatReplyService } from "../../src/services/chat-reply-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";
import { noCompaction } from "../support/no-compaction.ts";

const NOW = 1_700_000_005_000;
const PERIOD = periodFor(NOW);

const chat = { tenantId: "tenant-a", chatId: "chat-1", pendingSince: 0 };
const message: HumanEntry = {
  role: "human",
  messageId: "msg-1",
  receivedAt: 1_700_000_000_000,
  text: "hello",
};

async function service(
  limitTokens: number,
  inference: FakeInference,
  usage: InMemoryUsageRepository,
) {
  const repository = new InMemoryChatHistoryRepository();
  await repository.appendHumanIfAbsent(chat.tenantId, chat.chatId, message);
  const sender = new RecordingReplySender();
  const quota = { usage, limitTokens, reserveOutputTokens: 1024 };
  return {
    repository,
    sender,
    service: new ChatReplyService({
      repository,
      inference,
      sender,
      now: () => NOW,
      quota,
      compactor: noCompaction,
    }),
  };
}

it("without quota: keeps the message, and does not call inference or send", async () => {
  const usage = new InMemoryUsageRepository();
  const inference = new FakeInference("answer");
  const { repository, sender, service: svc } = await service(0, inference, usage);

  expect(await svc.reply(chat)).toBe("no-quota");
  expect(inference.requests).toHaveLength(0);
  expect(sender.sent).toHaveLength(0);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
});

it("records the actual tokens of a successful reply in the period's counter", async () => {
  const usage = new InMemoryUsageRepository();
  const { service: svc } = await service(1_000_000, new FakeInference("answer", 0, 40), usage);

  expect(await svc.reply(chat)).toBe("answered");
  expect(await usage.consumed("tenant-a", PERIOD)).toBe(40);
});

it("returns the reservation when inference fails on our side (D62)", async () => {
  const usage = new InMemoryUsageRepository();
  const { service: svc } = await service(1_000_000, new FakeInference("answer", 1), usage);

  const error = await failureOf(svc.reply(chat));
  expect(error).toBeInstanceOf(Error);
  expect(await usage.consumed("tenant-a", PERIOD)).toBe(0);
});
