import { describe, expect, it } from "bun:test";
import { parseInboundMessage } from "../../src/dtos/inbound-message.dto.ts";

const valid = {
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  timestamp: 1_700_000_000,
  text: "hello",
};

describe("parseInboundMessage", () => {
  it("accepts a valid payload and converts the timestamp to milliseconds", () => {
    expect(parseInboundMessage(valid)).toEqual({
      ok: true,
      value: {
        tenantId: "tenant-a",
        chatId: "chat-1",
        messageId: "msg-1",
        receivedAt: 1_700_000_000_000,
        text: "hello",
      },
    });
  });

  it("reports every invalid field by path", () => {
    const result = parseInboundMessage({ ...valid, tenantId: "", timestamp: -1, text: "   " });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const report = result.issues.join("\n");
    expect(report).toContain("tenantId");
    expect(report).toContain("timestamp");
    expect(report).toContain("text");
  });

  it("rejects text above the WhatsApp limit of 4096 characters", () => {
    const result = parseInboundMessage({ ...valid, text: "a".repeat(4097) });
    expect(result.ok).toBe(false);
  });

  it("rejects a payload with a missing field", () => {
    const { tenantId, chatId, timestamp, text } = valid;
    const result = parseInboundMessage({ tenantId, chatId, timestamp, text });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join("\n")).toContain("messageId");
  });
});
