import { expect, it } from "bun:test";
import {
  DeleteMessageCommand,
  type DeleteMessageCommandOutput,
  ReceiveMessageCommand,
  type ReceiveMessageCommandOutput,
  SendMessageCommand,
  type SendMessageCommandOutput,
} from "@aws-sdk/client-sqs";
import { AwsSqsQueueClient, type SqsSender } from "../../src/infra/aws-sqs-queue-client.ts";

/** Records every command and answers ReceiveMessage with `messages`. */
class FakeSqs implements SqsSender {
  readonly commands: (ReceiveMessageCommand | DeleteMessageCommand | SendMessageCommand)[] = [];
  constructor(private readonly messages: ReceiveMessageCommandOutput["Messages"] = []) {}

  send(command: ReceiveMessageCommand): Promise<ReceiveMessageCommandOutput>;
  send(command: DeleteMessageCommand): Promise<DeleteMessageCommandOutput>;
  send(command: SendMessageCommand): Promise<SendMessageCommandOutput>;
  send(
    command: ReceiveMessageCommand | DeleteMessageCommand | SendMessageCommand,
  ): Promise<ReceiveMessageCommandOutput | DeleteMessageCommandOutput | SendMessageCommandOutput> {
    this.commands.push(command);
    if (command instanceof ReceiveMessageCommand) {
      return Promise.resolve({ $metadata: {}, Messages: this.messages });
    }
    return Promise.resolve({ $metadata: {} });
  }
}

it("receives with long polling and maps messages, skipping incomplete ones", async () => {
  const sqs = new FakeSqs([
    { Body: "body-1", ReceiptHandle: "h1" },
    { Body: "no handle" },
    { ReceiptHandle: "no body" },
  ]);
  const client = new AwsSqsQueueClient(sqs, 5);

  expect(await client.receive("q")).toEqual([{ body: "body-1", receiptHandle: "h1" }]);
  const [command] = sqs.commands;
  expect(command).toBeInstanceOf(ReceiveMessageCommand);
  expect(command?.input).toEqual({ QueueUrl: "q", MaxNumberOfMessages: 10, WaitTimeSeconds: 5 });
});

it("returns no messages when the response has none", async () => {
  const client = new AwsSqsQueueClient(new FakeSqs());

  expect(await client.receive("q")).toEqual([]);
});

it("deletes a message by receipt handle", async () => {
  const sqs = new FakeSqs();

  await new AwsSqsQueueClient(sqs).remove("q", "h1");

  const [command] = sqs.commands;
  expect(command).toBeInstanceOf(DeleteMessageCommand);
  expect(command?.input).toEqual({ QueueUrl: "q", ReceiptHandle: "h1" });
});

it("sends a body to a FIFO queue with the dead-letter message group", async () => {
  const sqs = new FakeSqs();

  await new AwsSqsQueueClient(sqs).send("q-dlq.fifo", "bad body");

  const [command] = sqs.commands;
  expect(command).toBeInstanceOf(SendMessageCommand);
  expect(command?.input).toEqual({
    QueueUrl: "q-dlq.fifo",
    MessageBody: "bad body",
    MessageGroupId: "dead-letter",
  });
});
