import type { ProcessOutcome } from "../controllers/sqs-message-controller.ts";
import type { ErrorReporter } from "../services/error-reporter.ts";
import type { Acknowledge } from "../services/inbound-service.ts";
import type { MessageHandler } from "./sqs-poller.ts";

/**
 * Reports the messages that the handler rejects (D29, D76), for the tenant that owns the queue. The
 * message is not trusted, so neither its tenant nor its chat is used.
 */
export class RejectionReporter implements MessageHandler {
  constructor(
    private readonly tenantId: string,
    private readonly inner: MessageHandler,
    private readonly errors: ErrorReporter,
  ) {}

  async handle(body: string, acknowledge: Acknowledge): Promise<ProcessOutcome> {
    const outcome = await this.inner.handle(body, acknowledge);
    if (outcome.status === "rejected") {
      await this.errors.report({ tenantId: this.tenantId, code: "invalid_message" });
    }
    return outcome;
  }
}
