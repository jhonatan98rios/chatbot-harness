import { describe, expect, it } from "bun:test";
import type { ChatEntry, HumanEntry } from "../../src/domain/chat-entry.ts";
import { ChatCompactor } from "../../src/services/chat-compactor.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { FakeSummarizer } from "../support/fake-summarizer.ts";

const human = (messageId: string, receivedAt: number): HumanEntry => ({
  role: "human",
  messageId,
  text: `text ${messageId}`,
  receivedAt,
});
const reply = (replyTo: string, receivedAt: number): ChatEntry => ({
  role: "assistant",
  replyTo,
  answers: [replyTo],
  text: `reply ${replyTo}`,
  receivedAt,
  delivery: "sent",
});

/** A chat with `m1` answered and `m2` blocked (no reply), then the current `m3`. */
const backlogChat: ChatEntry[] = [human("m1", 1), reply("m1", 2), human("m2", 3), human("m3", 4)];
const answeredChat: ChatEntry[] = [human("m1", 1), reply("m1", 2), human("m3", 3)];

function setup(threshold: number, summarizer = new FakeSummarizer()) {
  const repository = new InMemoryChatHistoryRepository();
  const compactor = new ChatCompactor(repository, summarizer, threshold);
  return { repository, summarizer, compactor };
}

/** Plans and runs a compaction. Returns the chat to answer from: `chat` itself when it was kept. */
async function compactIn(
  compactor: ChatCompactor,
  chat: readonly ChatEntry[],
  currentMessageId: string,
  ...[tenantId = "t", chatId = "c"]: string[]
): Promise<readonly ChatEntry[]> {
  const current = chat.filter(
    (entry): entry is HumanEntry => entry.role === "human" && entry.messageId === currentMessageId,
  );
  const plan = compactor.plan(chat, current);
  if (plan === undefined) return chat;
  return (await compactor.compact(tenantId, chatId, chat, plan)).entries;
}

describe("ChatCompactor", () => {
  it("does nothing when there is no backlog and the chat is small", async () => {
    const { summarizer, compactor } = setup(1_000_000);
    expect(await compactIn(compactor, answeredChat, "m3")).toBe(answeredChat);
    expect(summarizer.calls).toHaveLength(0);
  });

  it("summarizes the whole chat when a backlog exists, keeping the current message", async () => {
    const { repository, summarizer, compactor } = setup(1_000_000);
    await repository.replaceChat("t", "c", 0, backlogChat);

    const result = await compactIn(compactor, backlogChat, "m3");

    expect(result).toEqual([{ role: "summary", text: "summary", receivedAt: 3 }, human("m3", 4)]);
    expect(summarizer.calls).toHaveLength(1);
    expect(await repository.findChat("t", "c")).toEqual(result);
  });

  it("keeps the chat when the model call fails (D14)", async () => {
    const { repository, compactor } = setup(1_000_000, new FakeSummarizer("s", true));
    await repository.replaceChat("t", "c", 0, backlogChat);

    expect(await compactIn(compactor, backlogChat, "m3")).toBe(backlogChat);
    expect(await repository.findChat("t", "c")).toEqual(backlogChat);
  });

  it("keeps the chat when the result is not strictly smaller (D14)", async () => {
    const huge = new FakeSummarizer("x".repeat(10_000));
    const { repository, compactor } = setup(1_000_000, huge);
    await repository.replaceChat("t", "c", 0, backlogChat);

    expect(await compactIn(compactor, backlogChat, "m3")).toBe(backlogChat);
    expect(await repository.findChat("t", "c")).toEqual(backlogChat);
  });

  it("compacts a large chat by size even without a backlog", async () => {
    const { repository, summarizer, compactor } = setup(10);
    await repository.replaceChat("t", "c", 0, answeredChat);
    const result = await compactIn(compactor, answeredChat, "m3");
    expect(result[0]?.role).toBe("summary");
    expect(summarizer.calls).toHaveLength(1);
  });

  it("keeps the chat when a message arrived since it was read (D71)", async () => {
    const { repository, compactor } = setup(1_000_000);
    const grown = [...backlogChat, human("m4", 5)];
    await repository.replaceChat("t", "c", 0, grown);

    expect(await compactIn(compactor, backlogChat, "m3")).toBe(backlogChat);
    expect(await repository.findChat("t", "c")).toEqual(grown);
  });
});

describe("ChatCompactor forced cut", () => {
  it("drops the oldest entries above the forced cut and reports the count (D61)", async () => {
    const repository = new InMemoryChatHistoryRepository();
    const summarizer = new FakeSummarizer();
    const cuts: [string, string, number][] = [];
    const compactor = new ChatCompactor(repository, summarizer, 0, {
      maxEntries: 1,
      onCut: (tenantId, chatId, dropped) => cuts.push([tenantId, chatId, dropped]),
    });
    await repository.replaceChat("t1", "c1", 0, backlogChat);
    const result = await compactIn(compactor, backlogChat, "m3", "t1", "c1");
    expect(summarizer.calls[0]).toEqual([{ role: "human", text: "text m2" }]);
    expect(result.map((entry) => entry.role)).toEqual(["summary", "human"]);
    expect(cuts).toEqual([["t1", "c1", 2]]);
  });
});

describe("ChatCompactor forced cut without a summary (D69)", () => {
  it.each([
    ["the model call fails", new FakeSummarizer("s", true)],
    ["the summary is not smaller", new FakeSummarizer("x".repeat(10_000))],
  ])("still drops the oldest messages when %s", async (_reason, summarizer) => {
    const repository = new InMemoryChatHistoryRepository();
    const cuts: number[] = [];
    const compactor = new ChatCompactor(repository, summarizer, 0, {
      maxEntries: 1,
      onCut: (_tenantId, _chatId, dropped) => cuts.push(dropped),
    });
    await repository.replaceChat("t", "c", 0, backlogChat);

    const result = await compactIn(compactor, backlogChat, "m3");

    expect(result).toEqual([human("m2", 3), human("m3", 4)]);
    expect(await repository.findChat("t", "c")).toEqual(result);
    expect(cuts).toEqual([2]);
  });
});

describe("ChatCompactor ordering (D31)", () => {
  it("cuts by message time, not by stored order", async () => {
    const summarizer = new FakeSummarizer("s");
    const compactor = new ChatCompactor(new InMemoryChatHistoryRepository(), summarizer, 0, {
      maxEntries: 2,
      onCut: () => undefined,
    });
    const chat = [human("new", 30), human("mid", 20), human("old", 10), human("now", 40)];

    await compactIn(compactor, chat, "now");

    expect(summarizer.calls[0]?.map((message) => message.text)).toEqual(["text mid", "text new"]);
  });

  it("keeps the summary before the current message when an earlier reply is newer than it", async () => {
    const { repository, compactor } = setup(0, new FakeSummarizer("s"));
    const burst = [human("m1", 1), reply("m1", 50), human("m2", 2)];
    await repository.replaceChat("t", "c", 0, burst);

    const result = await compactIn(compactor, burst, "m2");

    expect(result).toEqual([{ role: "summary", text: "s", receivedAt: 2 }, human("m2", 2)]);
  });
});
