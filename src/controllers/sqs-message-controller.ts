import { parseInboundMessage } from "../dtos/inbound-message.dto.ts";
import type { Acknowledge, ChatMessageService } from "../services/chat-message-service.ts";

export type ProcessOutcome =
  | { readonly status: "stored" }
  | { readonly status: "duplicate" }
  | { readonly status: "rejected"; readonly issues: readonly string[] };

/**
 * Handles one SQS message body: decode, validate, hand to the service.
 * Invalid input is reported as "rejected", not thrown. The caller decides what to
 * do with rejected messages. For "stored" messages, the service calls `acknowledge`
 * after the reply, so the poller must not delete them earlier. Infrastructure
 * errors (repository failures) propagate so the poller does not delete the message.
 */
export class SqsMessageController {
  constructor(private readonly service: ChatMessageService) {}

  async handle(body: string, acknowledge: Acknowledge): Promise<ProcessOutcome> {
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return { status: "rejected", issues: ["body: not valid JSON"] };
    }
    const parsed = parseInboundMessage(payload);
    if (!parsed.ok) {
      return { status: "rejected", issues: parsed.issues };
    }
    const outcome = await this.service.recordInbound(parsed.value, acknowledge);
    return { status: outcome };
  }
}
