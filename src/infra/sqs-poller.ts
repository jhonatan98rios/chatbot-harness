import type { ProcessOutcome } from "../controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../services/chat-message-service.ts";

export interface ReceivedMessage {
  readonly body: string;
  readonly receiptHandle: string;
}

/** Port over the SQS queue operations the poller needs. Injected; the AWS adapter is separate. */
export interface QueueClient {
  receive(queueUrl: string): Promise<readonly ReceivedMessage[]>;
  remove(queueUrl: string, receiptHandle: string): Promise<void>;
  /** Sends a body to a FIFO queue. Used for the dead-letter queue (D29). */
  send(queueUrl: string, body: string): Promise<void>;
}

/**
 * URL of the dead-letter queue of a main queue: `harness-<slug>.fifo` maps to
 * `harness-<slug>-dlq.fifo` (tenants.md §5). The main queue's redrive policy (D30) uses the same pair.
 */
export function deadLetterUrlFor(queueUrl: string): string {
  const base = /^(.+)\.fifo$/.exec(queueUrl)?.[1];
  if (base === undefined) {
    throw new Error(`queue ${queueUrl} is not a FIFO queue`);
  }
  return `${base}-dlq.fifo`;
}

/** The part of SqsMessageController the poller uses. */
export interface MessageHandler {
  handle(body: string, acknowledge: Acknowledge): Promise<ProcessOutcome>;
}

export interface SqsPollerDeps {
  readonly client: QueueClient;
  readonly controller: MessageHandler;
  /** Called for failed handling. The message stays in the queue and is redelivered. */
  readonly onError: (error: unknown, queueUrl: string) => Promise<void>;
}

/**
 * Receives messages from one FIFO queue and hands each one to the controller, in order.
 * A message is removed only when the service acknowledges it, or when it is invalid
 * (invalid input is not retried; D29 asks for a dead-letter queue, not built yet).
 */
export class SqsPoller {
  constructor(private readonly deps: SqsPollerDeps) {}

  /** One receive and handle cycle. Returns the number of messages received. */
  async pollOnce(queueUrl: string): Promise<number> {
    const messages = await this.deps.client.receive(queueUrl);
    for (const message of messages) {
      await this.handleOne(queueUrl, message);
    }
    return messages.length;
  }

  /** Polls until `isRunning` returns false. Checked between cycles. */
  async run(queueUrl: string, isRunning: () => boolean): Promise<void> {
    while (isRunning()) {
      try {
        await this.pollOnce(queueUrl);
      } catch (error: unknown) {
        await this.deps.onError(error, queueUrl);
      }
    }
  }

  private async handleOne(queueUrl: string, message: ReceivedMessage): Promise<void> {
    const acknowledge = (): Promise<void> =>
      this.deps.client.remove(queueUrl, message.receiptHandle);
    try {
      const outcome = await this.deps.controller.handle(message.body, acknowledge);
      if (outcome.status === "rejected") {
        // Copy to the dead-letter queue before deleting the original (D29). If the copy fails,
        // the error is reported and the original stays in the queue.
        await this.deps.client.send(deadLetterUrlFor(queueUrl), message.body);
        await acknowledge();
        await this.deps.onError(new Error(`rejected: ${outcome.issues.join("; ")}`), queueUrl);
      }
    } catch (error: unknown) {
      await this.deps.onError(error, queueUrl);
    }
  }
}
