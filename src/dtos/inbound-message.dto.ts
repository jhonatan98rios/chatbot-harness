import { z } from "zod";
import { MEDIA_TYPES, type InboundMessage } from "../domain/inbound-message.ts";

/** WhatsApp text body limit, in characters. */
const MAX_TEXT_CHARS = 4096;

const commonFields = {
  tenantId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  timestamp: z.number().int().nonnegative(),
};

/**
 * Provisional Lambda contract (decisions.md, D15, D75). Timestamp is epoch seconds. `type` is the
 * WhatsApp message type, and a message without it is text. The `text` of media is its caption.
 */
const inboundMessageDto = z.discriminatedUnion("type", [
  z.object({
    ...commonFields,
    type: z.literal("text").optional(),
    text: z
      .string()
      .max(MAX_TEXT_CHARS)
      .refine((text) => /\S/.test(text), "must not be blank"),
  }),
  z.object({
    ...commonFields,
    type: z.enum(MEDIA_TYPES),
    text: z.string().max(MAX_TEXT_CHARS).trim().optional(),
  }),
]);

export type InboundMessageParseResult =
  | { readonly ok: true; readonly value: InboundMessage }
  | { readonly ok: false; readonly issues: readonly string[] };

function accepted(value: InboundMessage): InboundMessageParseResult {
  return { ok: true, value };
}

function rejected(issues: readonly string[]): InboundMessageParseResult {
  return { ok: false, issues };
}

export function parseInboundMessage(raw: unknown): InboundMessageParseResult {
  const result = inboundMessageDto.safeParse(raw);
  if (!result.success) {
    return rejected(
      result.error.issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`),
    );
  }
  const { timestamp, type, text = "", ...ids } = result.data;
  const message = { ...ids, text, receivedAt: timestamp * 1000 };
  return accepted(type === undefined || type === "text" ? message : { ...message, media: type });
}
