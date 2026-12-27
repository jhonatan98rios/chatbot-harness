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

describe("parseInboundMessage with a type (D75)", () => {
  it.each(["audio", "image", "sticker", "video"])("accepts %s with no text", (type) => {
    const result = parseInboundMessage({ ...valid, type, text: undefined });
    expect(result).toMatchObject({ ok: true, value: { media: type, text: "" } });
  });

  it("keeps the caption of media, and reads a blank one as none", () => {
    const image = { ...valid, type: "image" };
    expect(parseInboundMessage({ ...image, text: " how much? " })).toMatchObject({
      value: { media: "image", text: "how much?" },
    });
    expect(parseInboundMessage({ ...image, text: "  " })).toMatchObject({ value: { text: "" } });
  });

  it("reads type text like no type, and still requires its text", () => {
    expect(parseInboundMessage({ ...valid, type: "text" })).toEqual(parseInboundMessage(valid));
    expect(parseInboundMessage({ ...valid, type: "text", text: undefined }).ok).toBe(false);
  });

  it("rejects a type it does not know", () => {
    expect(parseInboundMessage({ ...valid, type: "location" }).ok).toBe(false);
  });
});
