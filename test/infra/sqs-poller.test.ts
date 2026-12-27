import { expect, it } from "bun:test";
import type { ProcessOutcome } from "../../src/controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import {
  SqsPoller,
  deadLetterUrlFor,
  type MessageHandler,
  type QueueClient,
  type ReceivedMessage,
} from "../../src/infra/sqs-poller.ts";

const URL = "queue-a.fifo";

/** Serves the batches in order, then empty receives. Records removed receipt handles. */
class FakeQueue implements QueueClient {
  readonly removed: string[] = [];
  readonly sent: { queueUrl: string; body: string }[] = [];
  receives = 0;
  constructor(
    private readonly batches: ReceivedMessage[][] = [],
    private readonly sendFails = false,
  ) {}

  send(queueUrl: string, body: string): Promise<void> {
    if (this.sendFails) return Promise.reject(new Error("dlq unavailable"));
    this.sent.push({ queueUrl, body });
    return Promise.resolve();
  }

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
        return { status: "scheduled" };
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
    pause: ignore,
  });

  expect(await poller.pollOnce(URL)).toBe(1);
  expect(queue.removed).toEqual(["h1"]);
});

it("keeps a message that the controller did not acknowledge", async () => {
  const queue = new FakeQueue([one]);
  const handler = handlerOf({ outcome: { status: "scheduled" } });
  const poller = new SqsPoller({
    client: queue,
    controller: handler,
    onError: ignore,
    pause: ignore,
  });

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
    pause: ignore,
  });

  await poller.pollOnce(URL);
  expect(queue.sent).toEqual([{ queueUrl: "queue-a-dlq.fifo", body: "b" }]);
  expect(queue.removed).toEqual(["h1"]);
  expect(errors).toEqual(["rejected: body: bad"]);
});

it("keeps an invalid message in the queue when the dead-letter copy fails", async () => {
  const queue = new FakeQueue([one], true);
  const poller = new SqsPoller({
    client: queue,
    controller: handlerOf({ outcome: { status: "rejected", issues: ["body: bad"] } }),
    onError: ignore,
    pause: ignore,
  });

  await poller.pollOnce(URL);
  expect(queue.removed).toEqual([]);
});

it("derives the dead-letter URL from the main queue URL", () => {
  expect(deadLetterUrlFor("http://localhost:4566/000000000000/harness-client-a.fifo")).toBe(
    "http://localhost:4566/000000000000/harness-client-a-dlq.fifo",
  );
  expect(() => deadLetterUrlFor("not-fifo")).toThrow("not a FIFO queue");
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
    pause: ignore,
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
    pause: ignore,
  });

  await poller.run(URL, () => queue.receives < 2);

  expect(queue.removed).toEqual(["h1", "h2"]);
  expect(queue.receives).toBe(2);
});

it("reports failed receives and waits longer after each one, until a receive works", async () => {
  const works = new Set([9]);
  let receives = 0;
  const errors: unknown[] = [];
  const pauses: number[] = [];
  const client: QueueClient = {
    receive: () => {
      receives += 1;
      return works.has(receives) ? Promise.resolve([]) : Promise.reject(new Error("network"));
    },
    remove: ignore,
    send: ignore,
  };
  const poller = new SqsPoller({
    client,
    controller: handlerOf({ ack: true }),
    onError: (error) => {
      errors.push(error);
      return Promise.resolve();
    },
    pause: (ms) => {
      pauses.push(ms);
      return Promise.resolve();
    },
  });

  await poller.run(URL, () => receives < 10);

  expect(errors).toHaveLength(9);
  expect(pauses).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 1000]);
});
