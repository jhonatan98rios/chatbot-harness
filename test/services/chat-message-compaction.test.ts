import { expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import { ChatCompactor } from "../../src/services/chat-compactor.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import { periodFor } from "../../src/domain/usage.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { FakeSummarizer } from "../support/fake-summarizer.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";

const NOW = 1_700_000_005_000;
const noAck: Acknowledge = () => Promise.resolve();

function inbound(messageId: string, receivedAt: number): InboundMessage {
  return { tenantId: "t", chatId: "c", messageId, receivedAt, text: `text ${messageId}` };
}

/** Builds the service over one repository, with a real compactor and the given quota limit. */
function setup(limitTokens: number, summarizer = new FakeSummarizer("resumo")) {
  const repository = new InMemoryChatHistoryRepository();
  const inference = new FakeInference("answer");
  const sender = new RecordingReplySender();
  const quota = quotaPolicy(limitTokens);
  const compactor = new ChatCompactor(repository, summarizer, 1_000_000);
  const service = new ChatMessageService({
    repository,
    inference,
    sender,
    now: () => NOW,
    quota,
    compactor,
  });
  return { repository, inference, summarizer, service, quota };
}

it("compacts the backlog before replying, and the reply uses the compacted thread (D60)", async () => {
  const { repository, inference, summarizer, service } = setup(1_000_000);
  const backlog: ChatEntry[] = [
    { role: "human", messageId: "m1", text: "blocked one", receivedAt: 1 },
    { role: "human", messageId: "m2", text: "blocked two", receivedAt: 2 },
  ];
  await repository.replaceChat("t", "c", backlog);

  expect(await service.handle(inbound("m3", 3), noAck)).toBe("answered");

  expect(summarizer.calls).toHaveLength(1);
  expect(inference.requests[0]?.messages).toEqual([
    { role: "human", text: "Summary of the earlier conversation:\nresumo" },
    { role: "human", text: "text m3" },
  ]);
  const stored = await repository.findChat("t", "c");
  expect(stored.map((entry) => entry.role)).toEqual(["summary", "human", "assistant"]);
});

it("does not compact when there is no quota, and no model call is made", async () => {
  const { repository, summarizer, service } = setup(0);
  await repository.replaceChat("t", "c", [
    { role: "human", messageId: "m1", text: "blocked", receivedAt: 1 },
  ]);

  expect(await service.handle(inbound("m2", 2), noAck)).toBe("stored-no-quota");
  expect(summarizer.calls).toHaveLength(0);
});

it("returns the reservation when storing the compacted chat fails (D62)", async () => {
  const { repository, service, quota } = setup(1_000_000);
  await repository.replaceChat("t", "c", [
    { role: "human", messageId: "m1", text: "blocked ".repeat(20), receivedAt: 1 },
  ]);
  repository.replaceChat = () => Promise.reject(new Error("storage down"));

  expect(await failureOf(service.handle(inbound("m2", 2), noAck))).toBeInstanceOf(Error);
  expect(await quota.usage.consumed("t", periodFor(NOW))).toBe(0);
});

/** About 100 KB of blocked messages: around 33,000 estimated tokens. */
const hugeBacklog: ChatEntry[] = Array.from({ length: 50 }, (_, index) => ({
  role: "human",
  messageId: `b${String(index)}`,
  text: "y".repeat(2000),
  receivedAt: index,
}));

it("answers a chat whose backlog alone is larger than the quota limit (D60)", async () => {
  const { repository, inference, service } = setup(20_000);
  await repository.replaceChat("t", "c", hugeBacklog);

  expect(await service.handle(inbound("m1", 100), noAck)).toBe("answered");
  expect(inference.requests[0]?.messages).toHaveLength(2);
});

it("does not answer past the quota when compaction fails and the whole chat does not fit", async () => {
  const { repository, inference, service, quota } = setup(20_000, new FakeSummarizer("s", true));
  await repository.replaceChat("t", "c", hugeBacklog);

  expect(await service.handle(inbound("m1", 100), noAck)).toBe("stored-no-quota");
  expect(inference.requests).toHaveLength(0);
  expect(await quota.usage.consumed("t", periodFor(NOW))).toBe(0);
});

it("answers from the whole chat when compaction fails and the quota allows it (D14)", async () => {
  const { repository, inference, service } = setup(1_000_000, new FakeSummarizer("s", true));
  await repository.replaceChat("t", "c", hugeBacklog);

  expect(await service.handle(inbound("m1", 100), noAck)).toBe("answered");
  expect(inference.requests[0]?.messages).toHaveLength(51);
});
