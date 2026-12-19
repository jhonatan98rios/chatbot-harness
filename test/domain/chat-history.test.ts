import { describe, expect, it } from "bun:test";
import { ChatHistory, ChatHistoryMismatchError } from "../../src/domain/chat-history.ts";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";

const RECEIVED_AT = 1_700_000_000_000;

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    tenantId: "tenant-a",
    chatId: "chat-1",
    messageId: "msg-1",
    receivedAt: RECEIVED_AT,
    text: "hello",
    ...overrides,
  };
}

describe("ChatHistory", () => {
  it("starts empty", () => {
    const history = ChatHistory.open("tenant-a", "chat-1");
    expect(history.messages).toHaveLength(0);
    expect(history.estimatedBytes).toBe(0);
  });

  it("appends inbound messages as human messages, in order", () => {
    const history = ChatHistory.open("tenant-a", "chat-1");
    history.appendInbound(inbound({ messageId: "m1", text: "first" }));
    history.appendInbound(inbound({ messageId: "m2", text: "second" }));
    expect(history.messages).toEqual([
      { messageId: "m1", role: "human", text: "first", receivedAt: RECEIVED_AT },
      { messageId: "m2", role: "human", text: "second", receivedAt: RECEIVED_AT },
    ]);
  });

  it("counts UTF-8 bytes, not characters", () => {
    const history = ChatHistory.open("tenant-a", "chat-1");
    history.appendInbound(inbound({ text: "naïve" }));
    expect(history.estimatedBytes).toBe(6);
  });

  it("rejects a message from another tenant or chat, leaving history unchanged", () => {
    const history = ChatHistory.open("tenant-a", "chat-1");
    expect(() => {
      history.appendInbound(inbound({ tenantId: "tenant-b" }));
    }).toThrow(ChatHistoryMismatchError);
    expect(() => {
      history.appendInbound(inbound({ chatId: "chat-2" }));
    }).toThrow(ChatHistoryMismatchError);
    expect(history.messages).toHaveLength(0);
    expect(history.estimatedBytes).toBe(0);
  });
});
