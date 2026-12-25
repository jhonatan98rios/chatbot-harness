import { describe, expect, it } from "bun:test";
import type { AssistantEntry, ChatEntry } from "../../src/domain/chat-entry.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { FakeSummarizer } from "../support/fake-summarizer.ts";
import { answer, CHAT, human, ReplyWorld, TODAY } from "../support/reply-world.ts";

const filler = "x".repeat(400);
const history = [human("m1", 1, filler), answer("m1", 2, filler)];
const now = human("m2", 3);
const chat: ChatEntry[] = [...history, now];
/** Any history is above this threshold. */
const thresholdBytes = 10;
const roles = (entries: readonly ChatEntry[]) => entries.map((entry) => entry.role);

describe("compaction after the reply (D73)", () => {
  it("answers from the whole chat, then summarizes what came before the last exchange", async () => {
    const world = new ReplyWorld({ thresholdBytes, summarizer: new FakeSummarizer("resumo") });
    let sentBefore = 0;
    world.summarizer.meanwhile = () => {
      sentBefore = world.sender.sent.length;
      return Promise.resolve();
    };

    expect(await world.replyTo(chat, 3)).toBe("answered");

    expect(world.inference.requests[0]?.messages).toHaveLength(3);
    expect(sentBefore).toBe(1);
    expect(world.summarizer.calls).toEqual([
      [
        { role: "human", text: filler },
        { role: "assistant", text: filler },
      ],
    ]);
    const stored = await world.stored();
    expect(stored.slice(0, 2)).toEqual([{ role: "summary", text: "resumo", receivedAt: 2 }, now]);
    expect(stored[2]).toMatchObject({ role: "assistant", replyTo: "m2", delivery: "sent" });
  });

  it("does nothing while the chat is small", async () => {
    const world = new ReplyWorld({ thresholdBytes: 10_000 });
    await world.replyTo(chat, 3);
    expect(world.summarizer.calls).toHaveLength(0);
  });

  it("keeps the messages that arrive during the reply and during the summary (D71)", async () => {
    const world = new ReplyWorld({ thresholdBytes });
    const arrive = (id: string, at: number) =>
      world.repository.appendHumanIfAbsent("t", "c", human(id, at));
    const generate = world.inference.generateReply.bind(world.inference);
    world.inference.generateReply = async (request) => {
      await arrive("m3", 4);
      return generate(request);
    };
    world.summarizer.meanwhile = () => arrive("m4", 5);

    await world.replyTo(chat, 3);

    const stored = await world.stored();
    expect(roles(stored)).toEqual(["summary", "human", "human", "assistant", "human"]);
    expect(stored).toContainEqual(human("m3", 4));
    expect(stored).toContainEqual(human("m4", 5));
  });

  it("puts the summary before the kept messages when an older reply is newer", async () => {
    const world = new ReplyWorld({ thresholdBytes });
    await world.replyTo([human("m1", 1, filler), answer("m1", 50, filler), now], 3);
    expect((await world.stored())[0]).toMatchObject({ role: "summary", receivedAt: 3 });
  });
});

describe("compaction and the quota (D73)", () => {
  const spent = async (world: ReplyWorld) => [
    await world.usage.consumed("t", TODAY),
    world.chatUsage.consumed(CHAT, TODAY),
  ];
  const inference = () => new FakeInference("answer", 0, 100);

  it("charges the summary to the tenant and the chat", async () => {
    const world = new ReplyWorld({ thresholdBytes, inference: inference() });
    await world.replyTo(chat, 3);
    expect(await spent(world)).toEqual([107, 107]);
  });

  it("charges a summary that was billed but cut short, and keeps the chat (D14)", async () => {
    const world = new ReplyWorld({ thresholdBytes, inference: inference() });
    world.summarizer.cutShort = true;

    expect(await world.replyTo(chat, 3)).toBe("answered");

    expect(await spent(world)).toEqual([107, 107]);
    expect(await world.stored()).toHaveLength(4);
  });

  it("does not charge a summary call that failed, and keeps the chat and the reply", async () => {
    const world = new ReplyWorld({ thresholdBytes, inference: inference() });
    world.summarizer.down = true;

    expect(await world.replyTo(chat, 3)).toBe("answered");

    expect(await spent(world)).toEqual([100, 100]);
    expect(await world.stored()).toHaveLength(4);
  });

  it("does not summarize without quota: the reply still goes out", async () => {
    const limitTokens = 5_000;
    const world = new ReplyWorld({
      thresholdBytes,
      limitTokens,
      inference: new FakeInference("answer", 0, limitTokens),
    });

    expect(await world.replyTo(chat, 3)).toBe("answered");
    expect(world.summarizer.calls).toHaveLength(0);
  });

  it("keeps the chat when the summary is not smaller (D14)", async () => {
    const summarizer = new FakeSummarizer("x".repeat(5_000));
    const world = new ReplyWorld({ thresholdBytes, summarizer });
    await world.replyTo(chat, 3);
    expect(roles(await world.stored())).toEqual(["human", "assistant", "human", "assistant"]);
  });
});

describe("cut before the reply (D61, D73)", () => {
  /** Room for the mocked system prompt and little else. */
  const promptBytes = async () =>
    new TextEncoder().encode(await new ReplyWorld().repository.findSystemPrompt()).length;
  const summary: ChatEntry = { role: "summary", text: "past", receivedAt: 0 };

  it("drops the oldest messages, stores the cut, and answers from what is left", async () => {
    const world = new ReplyWorld({ maxBytes: (await promptBytes()) + 300 });

    expect(await world.replyTo([summary, ...chat], 3)).toBe("answered");

    expect(world.cuts).toEqual([2]);
    expect(world.inference.requests[0]?.messages.map((message) => message.text)).toEqual([
      "Summary of the earlier conversation:\npast",
      "text m2",
    ]);
    expect(roles(await world.stored())).toEqual(["summary", "human", "assistant"]);
  });

  it("cuts even without quota, so a blocked chat stops growing (D47)", async () => {
    const world = new ReplyWorld({ maxBytes: (await promptBytes()) + 300, limitTokens: 0 });
    expect(await world.replyTo(chat, 3)).toBe("no-quota");
    expect(await world.stored()).toEqual([now]);
  });

  it("answers nothing when another worker replaced the chat meanwhile", async () => {
    const world = new ReplyWorld({ maxBytes: 1 });
    world.repository.replaceHead = () => Promise.resolve(false);
    await world.repository.appendHumanIfAbsent("t", "c", human("m1", 1));
    await world.repository.appendHumanIfAbsent("t", "c", human("m2", 2));

    expect(await world.service.reply({ ...CHAT, pendingSince: 1 })).toBe("in-progress");
    expect(world.inference.requests).toHaveLength(0);
  });
});

describe("no reply is sent twice (D46)", () => {
  it("does not bring back the delivery state of a reply it has just resumed", async () => {
    const pending: AssistantEntry = {
      role: "assistant",
      replyTo: "m2",
      answers: ["m2"],
      text: "stored",
      receivedAt: 4,
      delivery: "pending",
    };
    const entries = [human("m1", 1, "x".repeat(9_000)), now, pending, human("m3", 5)];
    const world = new ReplyWorld({ maxBytes: 9_000 });

    await world.replyTo(entries, 5);
    await world.service.reply({ ...CHAT, pendingSince: 5 });

    expect(world.cuts).toEqual([1]);
    expect(world.sender.sent.map((reply) => reply.text)).toEqual(["stored", "answer"]);
  });

  it("does not answer again when storing the summary fails after the send", async () => {
    const world = new ReplyWorld({ thresholdBytes });
    const { repository } = world;
    world.summarizer.meanwhile = () => {
      repository.replaceHead = () => Promise.reject(new Error("storage down"));
      return Promise.resolve();
    };

    expect(await failureOf(world.replyTo(chat, 3))).toEqual(new Error("storage down"));
    expect(await world.service.reply({ ...CHAT, pendingSince: 3 })).toBe("nothing-pending");
    expect(world.sender.sent).toHaveLength(1);
  });
});
