import { z } from "zod";
import type { InboundMessage } from "../domain/inbound-message.ts";

/** WhatsApp text body limit, in characters. */
const MAX_TEXT_CHARS = 4096;

/** Provisional Lambda contract (decisions.md, D15). Timestamp is epoch seconds. */
const inboundMessageDto = z.object({
  tenantId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  timestamp: z.number().int().nonnegative(),
  text: z
    .string()
    .max(MAX_TEXT_CHARS)
    .refine((text) => /\S/.test(text), "must not be blank"),
});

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
  const { timestamp, ...fields } = result.data;
  return accepted({ ...fields, receivedAt: timestamp * 1000 });
}
