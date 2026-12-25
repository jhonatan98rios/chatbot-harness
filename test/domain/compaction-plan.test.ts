import { describe, expect, it } from "bun:test";
import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import { cutOldest, planCompaction } from "../../src/domain/compaction-plan.ts";
import { byteSize } from "../../src/domain/thread.ts";
import { answer, human } from "../support/reply-world.ts";

const summary: ChatEntry = { role: "summary", text: "past", receivedAt: 1 };

describe("cutOldest (D61, D73)", () => {
  it("returns the chat itself when it fits", () => {
    const chat = [human("m1", 1), human("m2", 2)];
    expect(cutOldest(chat, byteSize(chat))).toBe(chat);
  });

  it("drops the oldest messages by message time, and the result fits (D31)", () => {
    const chat = [human("new", 3), human("old", 1), human("mid", 2), human("now", 4)];
    const max = byteSize(chat) - 1;

    const kept = cutOldest(chat, max);

    expect(kept).toEqual([human("mid", 2), human("new", 3), human("now", 4)]);
    expect(byteSize(kept)).toBeLessThanOrEqual(max);
  });

  it("keeps an earlier summary, although it is the oldest entry", () => {
    const chat = [summary, human("m1", 2), human("m2", 3)];
    expect(cutOldest(chat, byteSize(chat) - 1)).toEqual([summary, human("m2", 3)]);
  });

  it("drops a reply together with its message", () => {
    const chat = [human("m1", 1, "x".repeat(500)), answer("m1", 2), human("m2", 3)];
    expect(cutOldest(chat, byteSize(chat) - 1)).toEqual([human("m2", 3)]);
  });

  it("keeps the newest message even when it does not fit", () => {
    expect(cutOldest([human("m1", 1), human("m2", 2)], -5)).toEqual([human("m2", 2)]);
  });
});

describe("planCompaction (D73)", () => {
  const history = [human("m1", 1), answer("m1", 2)];
  const burst = [human("m2", 3), human("m3", 4)];

  it("takes everything before the messages answered, when it is above the threshold", () => {
    const size = byteSize(history);
    expect(planCompaction([...history, ...burst], burst, size)).toBeUndefined();
    expect(planCompaction([...history, ...burst], burst, size - 1)).toEqual(history);
  });

  it("does not count the messages answered, however long", () => {
    const long = [human("m2", 3, "x".repeat(10_000))];
    expect(planCompaction([...history, ...long], long, 1_000)).toBeUndefined();
  });

  it("includes an earlier summary and unanswered older messages, in conversation order", () => {
    const chat = [human("late", 3), summary, human("early", 2), human("now", 4)];
    expect(planCompaction(chat, [human("now", 4)], 0)).toEqual([
      summary,
      human("early", 2),
      human("late", 3),
    ]);
  });
});
