import type { ProcessOutcome } from "../controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../services/inbound-service.ts";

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
  /** Waits before polling again after a failed receive. */
  readonly pause: (ms: number) => Promise<void>;
}

/** Wait after the first failed receive. It doubles with each failure in a row, up to the maximum. */
const FIRST_PAUSE_MS = 1000;
const MAX_PAUSE_MS = 60_000;

/**
 * Receives messages from one FIFO queue and hands each one to the controller, in order.
 * A message is removed only when the service acknowledges it, or when it is invalid
 * (copied to the dead-letter queue first, not retried; D29).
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

  /**
   * Polls until `isRunning` returns false. Checked between cycles. An unreachable queue is retried
   * with growing waits: without them, the loop would spin and fill the log.
   */
  async run(queueUrl: string, isRunning: () => boolean): Promise<void> {
    let pauseMs = FIRST_PAUSE_MS;
    while (isRunning()) {
      try {
        await this.pollOnce(queueUrl);
        pauseMs = FIRST_PAUSE_MS;
      } catch (error: unknown) {
        await this.deps.onError(error, queueUrl);
        await this.deps.pause(pauseMs);
        pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS);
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
