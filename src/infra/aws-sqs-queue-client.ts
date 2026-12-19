import {
  DeleteMessageCommand,
  type DeleteMessageCommandOutput,
  ReceiveMessageCommand,
  type ReceiveMessageCommandOutput,
  SendMessageCommand,
  type SendMessageCommandOutput,
} from "@aws-sdk/client-sqs";
import type { QueueClient, ReceivedMessage } from "./sqs-poller.ts";

/** The part of the SQS client this adapter uses. The AWS SDK client satisfies it. */
export interface SqsSender {
  send(command: ReceiveMessageCommand): Promise<ReceiveMessageCommandOutput>;
  send(command: DeleteMessageCommand): Promise<DeleteMessageCommandOutput>;
  send(command: SendMessageCommand): Promise<SendMessageCommandOutput>;
}

/** Message group of dead-lettered messages. They are not ordered with any chat. */
const DEAD_LETTER_GROUP = "dead-letter";

/** AWS SDK adapter of QueueClient. The SQS client is injected (LocalStack or AWS). */
export class AwsSqsQueueClient implements QueueClient {
  constructor(
    private readonly sqs: SqsSender,
    private readonly waitSeconds = 10,
  ) {}

  async receive(queueUrl: string): Promise<readonly ReceivedMessage[]> {
    const response = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: this.waitSeconds,
      }),
    );
    return (response.Messages ?? []).flatMap((message) =>
      message.Body !== undefined && message.ReceiptHandle !== undefined
        ? [{ body: message.Body, receiptHandle: message.ReceiptHandle }]
        : [],
    );
  }

  async remove(queueUrl: string, receiptHandle: string): Promise<void> {
    await this.sqs.send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }),
    );
  }

  async send(queueUrl: string, body: string): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: body,
        MessageGroupId: DEAD_LETTER_GROUP,
      }),
    );
  }
}
