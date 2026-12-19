import { parseInboundMessage } from "../dtos/inbound-message.dto.ts";
import type { MessageHandler } from "./sqs-poller.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { LogSink } from "./file-log.ts";
import type { Acknowledge } from "../services/chat-message-service.ts";
import type { ProcessOutcome } from "../controllers/sqs-message-controller.ts";

/**
 * Wraps the message handler and writes to the log:
 * - `inbound`: the raw SQS body, before any processing (also when it fails);
 * - `chat-history`: the whole stored chat after a successful handle (human and assistant entries).
 */
export class LoggingMessageHandler implements MessageHandler {
  constructor(
    private readonly inner: MessageHandler,
    private readonly repository: Pick<ChatHistoryRepository, "findChat">,
    private readonly log: LogSink,
  ) {}

  async handle(body: string, acknowledge: Acknowledge): Promise<ProcessOutcome> {
    await this.log.write({ event: "inbound", body });
    const outcome = await this.inner.handle(body, acknowledge);
    const parsed = parseInboundMessage(safeJson(body));
    if (parsed.ok) {
      const { tenantId, chatId } = parsed.value;
      const messages = await this.repository.findChat(tenantId, chatId);
      await this.log.write({ event: "chat-history", tenantId, chatId, messages });
    }
    return outcome;
  }
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
