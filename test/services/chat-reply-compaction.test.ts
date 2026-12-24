import { expect, it } from "bun:test";
import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import { ChatCompactor } from "../../src/services/chat-compactor.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatReplyService } from "../../src/services/chat-reply-service.ts";
import { periodFor } from "../../src/domain/usage.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { FakeSummarizer } from "../support/fake-summarizer.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";

const NOW = 1_700_000_005_000;

/** Builds the service over one repository, with a real compactor and the given quota limit. */
function setup(limitTokens: number, summarizer = new FakeSummarizer("resumo")) {
  const repository = new InMemoryChatHistoryRepository();
  const inference = new FakeInference("answer");
  const sender = new RecordingReplySender();
  const quota = quotaPolicy(limitTokens);
  const compactor = new ChatCompactor(repository, summarizer, 1_000_000);
  const service = new ChatReplyService({
    repository,
    inference,
    sender,
    now: () => NOW,
    quota,
    compactor,
  });
  /** Stores `messageId` after `backlog`, and answers the burst that starts with it. */
  const reply = async (backlog: readonly ChatEntry[], messageId: string, receivedAt: number) => {
    await repository.replaceChat("t", "c", 0, backlog);
    const text = `text ${messageId}`;
    const entry = { role: "human" as const, messageId, text, receivedAt };
    await repository.appendHumanIfAbsent("t", "c", entry);
    return service.reply({ tenantId: "t", chatId: "c", pendingSince: receivedAt });
  };
  return { repository, inference, summarizer, reply, quota };
}

it("compacts the backlog before replying, and the reply uses the compacted thread (D60)", async () => {
  const { repository, inference, summarizer, reply } = setup(1_000_000);
  const backlog: ChatEntry[] = [
    { role: "human", messageId: "m1", text: "blocked one", receivedAt: 1 },
    { role: "human", messageId: "m2", text: "blocked two", receivedAt: 2 },
  ];

  expect(await reply(backlog, "m3", 3)).toBe("answered");

  expect(summarizer.calls).toHaveLength(1);
  expect(inference.requests[0]?.messages).toEqual([
    { role: "human", text: "Summary of the earlier conversation:\nresumo" },
    { role: "human", text: "text m3" },
  ]);
  const stored = await repository.findChat("t", "c");
  expect(stored.map((entry) => entry.role)).toEqual(["summary", "human", "assistant"]);
});

it("does not compact when there is no quota, and no model call is made", async () => {
  const { summarizer, reply } = setup(0);
  const backlog: ChatEntry[] = [{ role: "human", messageId: "m1", text: "blocked", receivedAt: 1 }];

  expect(await reply(backlog, "m2", 2)).toBe("no-quota");
  expect(summarizer.calls).toHaveLength(0);
});

it("returns the reservation when storing the compacted chat fails (D62)", async () => {
  const { repository, reply, quota } = setup(1_000_000);
  const backlog: ChatEntry[] = [
    { role: "human", messageId: "m1", text: "blocked ".repeat(20), receivedAt: 1 },
  ];
  repository.replaceChat = () => Promise.reject(new Error("storage down"));

  expect(await failureOf(reply(backlog, "m2", 2))).toBeInstanceOf(Error);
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
  const { inference, reply } = setup(20_000);

  expect(await reply(hugeBacklog, "m1", 100)).toBe("answered");
  expect(inference.requests[0]?.messages).toHaveLength(2);
});

it("does not answer past the quota when compaction fails and the whole chat does not fit", async () => {
  const { inference, reply, quota } = setup(20_000, new FakeSummarizer("s", true));

  expect(await reply(hugeBacklog, "m1", 100)).toBe("no-quota");
  expect(inference.requests).toHaveLength(0);
  expect(await quota.usage.consumed("t", periodFor(NOW))).toBe(0);
});

it("answers from the whole chat when compaction fails and the quota allows it (D14)", async () => {
  const { inference, reply } = setup(1_000_000, new FakeSummarizer("s", true));

  expect(await reply(hugeBacklog, "m1", 100)).toBe("answered");
  expect(inference.requests[0]?.messages).toHaveLength(51);
});

it("does not compact because of the burst being answered (D71)", async () => {
  const { repository, inference, summarizer, reply } = setup(1_000_000);
  const answered: ChatEntry[] = [
    { role: "human", messageId: "m0", text: "earlier", receivedAt: 1 },
    {
      role: "assistant",
      replyTo: "m0",
      answers: ["m0"],
      text: "yes",
      receivedAt: 2,
      delivery: "sent",
    },
    { role: "human", messageId: "m1", text: "one", receivedAt: 10 },
  ];
  await repository.replaceChat("t", "c", 0, answered);

  expect(await reply([], "m2", 10)).toBe("answered");

  expect(summarizer.calls).toHaveLength(0);
  expect(inference.requests[0]?.messages).toHaveLength(4);
});

it("keeps a message that arrives while the summary is generated (D71)", async () => {
  const summarizer = new FakeSummarizer("resumo");
  const { repository, inference, reply } = setup(1_000_000, summarizer);
  const late = { role: "human" as const, messageId: "late", text: "wait", receivedAt: 9 };
  const summarize = summarizer.summarize.bind(summarizer);
  summarizer.summarize = async (messages) => {
    await repository.appendHumanIfAbsent("t", "c", late);
    return summarize(messages);
  };
  const backlog: ChatEntry[] = [
    { role: "human", messageId: "m1", text: "blocked ".repeat(20), receivedAt: 1 },
  ];

  expect(await reply(backlog, "m2", 2)).toBe("answered");

  expect(inference.requests[0]?.messages).toHaveLength(2);
  expect(await repository.findChat("t", "c")).toContainEqual(late);
});
