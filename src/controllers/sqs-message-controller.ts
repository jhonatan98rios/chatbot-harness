import { parseInboundMessage } from "../dtos/inbound-message.dto.ts";
import type { Acknowledge, HandleOutcome } from "../services/chat-message-service.ts";
import type { InboundService } from "../services/tenant-gated-service.ts";

export type ProcessOutcome =
  | { readonly status: HandleOutcome }
  | { readonly status: "rejected"; readonly issues: readonly string[] };

/**
 * Handles one SQS message body: decode, validate, hand to the service.
 * Invalid input is reported as "rejected", not thrown. The caller decides what to
 * do with rejected messages. The service calls `acknowledge` only after the reply,
 * so the poller must not delete the message earlier. Infrastructure errors
 * (repository or dispatch failures) propagate, so the poller does not delete the message.
 */
export class SqsMessageController {
  constructor(private readonly service: InboundService) {}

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
    const status = await this.service.handle(parsed.value, acknowledge);
    return { status };
  }
}
