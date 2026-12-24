import { describe, expect, it } from "bun:test";
import type { ChatEntry, HumanEntry } from "../../src/domain/chat-entry.ts";
import { planCompaction } from "../../src/domain/compaction-plan.ts";

const human = (messageId: string, receivedAt: number): HumanEntry => ({
  role: "human",
  messageId,
  text: messageId,
  receivedAt,
});
const reply = (replyTo: string, receivedAt: number): ChatEntry => ({
  role: "assistant",
  replyTo,
  answers: [replyTo],
  text: "re",
  receivedAt,
  delivery: "sent",
});
const large = { thresholdBytes: 1_000_000, maxEntries: 500 };

describe("planCompaction", () => {
  it("plans nothing for a small answered chat, a single message", () => {
    const answered = [human("m1", 1), reply("m1", 2), human("m2", 3)];
    expect(planCompaction(answered, [human("m2", 3)], large)).toBeUndefined();
    expect(
      planCompaction([human("m1", 1)], [human("m1", 1)], { ...large, thresholdBytes: 0 }),
    ).toBeUndefined();
  });

  it("does not take the burst being answered for a backlog (D71)", () => {
    const burst = [human("m2", 3), human("m3", 4)];
    const chat = [human("m1", 1), reply("m1", 2), ...burst];
    expect(planCompaction(chat, burst, large)).toBeUndefined();
    expect(planCompaction([human("m0", 0), ...chat], burst, large)).toMatchObject({
      older: [human("m0", 0), human("m1", 1), reply("m1", 2)],
      current: burst,
    });
  });

  it("plans by backlog or by size (D66)", () => {
    const backlog = [human("m1", 1), human("m2", 2)];
    const answered = [human("m1", 1), reply("m1", 2), human("m2", 3)];
    expect(planCompaction(backlog, [human("m2", 2)], large)).toMatchObject({ dropped: 0 });
    expect(
      planCompaction(answered, [human("m2", 3)], { ...large, thresholdBytes: 10 }),
    ).toBeDefined();
  });

  it("drops the oldest entries above the cap, by message time (D31, D61)", () => {
    const chat = [human("new", 3), human("old", 1), human("mid", 2), human("now", 4)];
    expect(planCompaction(chat, [human("now", 4)], { ...large, maxEntries: 2 })).toMatchObject({
      older: [human("mid", 2), human("new", 3)],
      dropped: 1,
      current: [human("now", 4)],
    });
  });

  it("keeps an earlier summary above the cap", () => {
    const summary: ChatEntry = { role: "summary", text: "past", receivedAt: 1 };
    const chat = [summary, human("m1", 2), human("m2", 3), human("now", 4)];
    expect(planCompaction(chat, [human("now", 4)], { ...large, maxEntries: 1 })).toMatchObject({
      older: [summary, human("m2", 3)],
      dropped: 1,
    });
  });

  it("drops a reply together with its message", () => {
    const chat = [human("m1", 1), reply("m1", 2), human("m2", 3), human("now", 4)];
    expect(planCompaction(chat, [human("now", 4)], { ...large, maxEntries: 2 })).toMatchObject({
      older: [human("m2", 3)],
      dropped: 2,
    });
  });
});
