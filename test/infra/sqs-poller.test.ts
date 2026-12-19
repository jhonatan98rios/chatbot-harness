import { expect, it } from "bun:test";
import type { ProcessOutcome } from "../../src/controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../../src/services/chat-message-service.ts";
import {
  SqsPoller,
  type MessageHandler,
  type QueueClient,
  type ReceivedMessage,
} from "../../src/infra/sqs-poller.ts";

const URL = "queue-a.fifo";

/** Serves the batches in order, then empty receives. Records removed receipt handles. */
class FakeQueue implements QueueClient {
  readonly removed: string[] = [];
  receives = 0;
  constructor(private readonly batches: ReceivedMessage[][] = []) {}

  receive(): Promise<readonly ReceivedMessage[]> {
    this.receives += 1;
    return Promise.resolve(this.batches.shift() ?? []);
  }

  remove(_url: string, receiptHandle: string): Promise<void> {
    this.removed.push(receiptHandle);
    return Promise.resolve();
  }
}

/** Handler that acknowledges, returns `outcome`, or throws `error`. */
function handlerOf(
  behaviour: { outcome: ProcessOutcome } | { ack: true } | { error: Error },
): MessageHandler {
  return {
    handle: async (_body: string, acknowledge: Acknowledge): Promise<ProcessOutcome> => {
      if ("error" in behaviour) {
        throw behaviour.error;
      }
      if ("ack" in behaviour) {
        await acknowledge();
        return { status: "answered" };
      }
      return behaviour.outcome;
    },
  };
}

const ignore = (): Promise<void> => Promise.resolve();
const one: ReceivedMessage[] = [{ body: "b", receiptHandle: "h1" }];

it("removes a message after the controller acknowledges it", async () => {
  const queue = new FakeQueue([one]);
  const poller = new SqsPoller({
    client: queue,
    controller: handlerOf({ ack: true }),
    onError: ignore,
  });

  expect(await poller.pollOnce(URL)).toBe(1);
  expect(queue.removed).toEqual(["h1"]);
});

it("keeps a message that the controller did not acknowledge", async () => {
  const queue = new FakeQueue([one]);
  const handler = handlerOf({ outcome: { status: "in-progress" } });
  const poller = new SqsPoller({ client: queue, controller: handler, onError: ignore });

  await poller.pollOnce(URL);
  expect(queue.removed).toEqual([]);
});

it("removes an invalid message and reports it", async () => {
  const queue = new FakeQueue([one]);
  const errors: string[] = [];
  const handler = handlerOf({ outcome: { status: "rejected", issues: ["body: bad"] } });
  const poller = new SqsPoller({
    client: queue,
    controller: handler,
    onError: (error) => {
      errors.push(error instanceof Error ? error.message : "");
      return Promise.resolve();
    },
  });

  await poller.pollOnce(URL);
  expect(queue.removed).toEqual(["h1"]);
  expect(errors).toEqual(["rejected: body: bad"]);
});

it("reports a handling error and keeps the message in the queue", async () => {
  const queue = new FakeQueue([one]);
  const errors: unknown[] = [];
  const poller = new SqsPoller({
    client: queue,
    controller: handlerOf({ error: new Error("boom") }),
    onError: (error) => {
      errors.push(error);
      return Promise.resolve();
    },
  });

  await poller.pollOnce(URL);
  expect(queue.removed).toEqual([]);
  expect(errors).toHaveLength(1);
});

it("handles a batch in order and keeps polling until stopped", async () => {
  const queue = new FakeQueue([
    [
      { body: "1", receiptHandle: "h1" },
      { body: "2", receiptHandle: "h2" },
    ],
  ]);
  const poller = new SqsPoller({
    client: queue,
    controller: handlerOf({ ack: true }),
    onError: ignore,
  });

  await poller.run(URL, () => queue.receives < 2);

  expect(queue.removed).toEqual(["h1", "h2"]);
  expect(queue.receives).toBe(2);
});

it("reports a failed receive and continues polling", async () => {
  let receives = 0;
  const errors: unknown[] = [];
  const client: QueueClient = {
    receive: () => {
      receives += 1;
      return receives === 1 ? Promise.reject(new Error("network")) : Promise.resolve([]);
    },
    remove: ignore,
  };
  const poller = new SqsPoller({
    client,
    controller: handlerOf({ ack: true }),
    onError: (error) => {
      errors.push(error);
      return Promise.resolve();
    },
  });

  await poller.run(URL, () => receives < 2);

  expect(errors).toHaveLength(1);
  expect(receives).toBe(2);
});
