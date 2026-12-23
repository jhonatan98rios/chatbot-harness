import { describe, expect, it } from "bun:test";
import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import {
  byteSize,
  hasUnanswered,
  inConversationOrder,
  toThreadMessages,
} from "../../src/domain/thread.ts";

const human = (messageId: string, receivedAt: number): ChatEntry => ({
  role: "human",
  messageId,
  text: messageId,
  receivedAt,
});
const reply = (replyTo: string, receivedAt: number): ChatEntry => ({
  role: "assistant",
  replyTo,
  text: `re ${replyTo}`,
  receivedAt,
  delivery: "sent",
});

describe("thread", () => {
  it("sorts by time and keeps the stored order on a tie", () => {
    const sorted = inConversationOrder([human("c", 2), human("a", 1), human("b", 1)]);
    expect(sorted).toEqual([human("a", 1), human("b", 1), human("c", 2)]);
  });

  it("puts each reply right after its message, even when a later message came first (D68)", () => {
    const burst = [human("m1", 1), human("m2", 2), reply("m1", 50)];
    expect(inConversationOrder(burst)).toEqual([human("m1", 1), reply("m1", 50), human("m2", 2)]);
  });

  it("keeps a reply whose message is gone at its own time", () => {
    const entries = [human("m2", 3), reply("m1", 2)];
    expect(inConversationOrder(entries)).toEqual([reply("m1", 2), human("m2", 3)]);
  });

  it("labels a summary and sends it as a human turn", () => {
    const entries: ChatEntry[] = [
      reply("m1", 3),
      { role: "summary", text: "past", receivedAt: 1 },
      human("m1", 2),
    ];
    expect(toThreadMessages(entries)).toEqual([
      { role: "human", text: "Summary of the earlier conversation:\npast" },
      { role: "human", text: "m1" },
      { role: "assistant", text: "re m1" },
    ]);
  });

  it("finds a human message without a reply", () => {
    expect(hasUnanswered([human("m1", 1), reply("m1", 2)])).toBe(false);
    expect(hasUnanswered([human("m1", 1), reply("m1", 2), human("m2", 3)])).toBe(true);
  });

  it("measures UTF-8 bytes, not characters", () => {
    expect(byteSize([human("é", 1)])).toBe(byteSize([human("e", 1)]) + 2);
  });
});
