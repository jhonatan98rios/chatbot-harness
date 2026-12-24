import { describe, expect, it } from "bun:test";
import type { AssistantEntry, ChatEntry, HumanEntry } from "../../src/domain/chat-entry.ts";
import {
  byteSize,
  inConversationOrder,
  messagesToAnswer,
  toThreadMessages,
  unanswered,
} from "../../src/domain/thread.ts";

const human = (messageId: string, receivedAt: number): HumanEntry => ({
  role: "human",
  messageId,
  text: messageId,
  receivedAt,
});
const reply = (replyTo: string, receivedAt: number): AssistantEntry => ({
  role: "assistant",
  replyTo,
  answers: [replyTo],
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

  it("finds the messages no reply covers, in conversation order", () => {
    const covering = { ...reply("m2", 5), answers: ["m1", "m2"] };
    const chat = [human("m4", 4), human("m1", 1), human("m2", 2), covering, human("m3", 3)];
    expect(unanswered(chat)).toEqual([human("m3", 3), human("m4", 4)]);
    expect(unanswered([human("m1", 1), reply("m1", 2)])).toEqual([]);
  });

  it("answers the burst only, and at most its 10 newest messages (D71)", () => {
    const burst = Array.from({ length: 12 }, (_, index) => human(`b${String(index)}`, 10 + index));
    expect(messagesToAnswer([human("old", 1), ...burst.slice(0, 3)], 10)).toEqual(
      burst.slice(0, 3),
    );
    expect(messagesToAnswer(burst, 10)).toEqual(burst.slice(2));
  });

  it("measures UTF-8 bytes, not characters", () => {
    expect(byteSize([human("é", 1)])).toBe(byteSize([human("e", 1)]) + 2);
  });
});
