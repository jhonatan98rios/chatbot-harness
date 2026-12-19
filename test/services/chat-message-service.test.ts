import { expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import { ChatMessageService, type Acknowledge } from "../../src/services/chat-message-service.ts";
import { RecordingThreadDispatcher } from "../support/recording-thread-dispatcher.ts";
import { InMemoryChatHistoryRepository } from "../support/in-memory-chat-history-repository.ts";

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    tenantId: "tenant-a",
    chatId: "chat-1",
    messageId: "msg-1",
    receivedAt: 1_700_000_000_000,
    text: "hello",
    ...overrides,
  };
}

/** Records the label into `log` when the message is acknowledged. */
function ackFor(log: string[], label: string): Acknowledge {
  return () => {
    log.push(label);
    return Promise.resolve();
  };
}

function setup(dispatcher = new RecordingThreadDispatcher()): {
  repository: InMemoryChatHistoryRepository;
  dispatcher: RecordingThreadDispatcher;
  service: ChatMessageService;
} {
  const repository = new InMemoryChatHistoryRepository();
  return { repository, dispatcher, service: new ChatMessageService(repository, dispatcher) };
}

it("stores, dispatches, marks answered and acknowledges one message", async () => {
  const { repository, dispatcher, service } = setup();
  const log: string[] = [];

  const outcome = await service.handle(inbound(), ackFor(log, "m1"));

  expect(outcome).toBe("answered");
  expect(dispatcher.threads).toHaveLength(1);
  expect(dispatcher.threads[0]?.messages.map((message) => message.text)).toEqual(["hello"]);
  expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
    {
      messageId: "msg-1",
      role: "human",
      text: "hello",
      receivedAt: 1_700_000_000_000,
      answered: true,
    },
  ]);
  expect(log).toEqual(["m1"]);
});

it("dispatches the chat sorted by the Lambda timestamp, not by arrival order", async () => {
  const { dispatcher, service } = setup();
  const noAck = (): Promise<void> => Promise.resolve();

  await service.handle(inbound({ messageId: "late", receivedAt: 3_000, text: "c" }), noAck);
  await service.handle(inbound({ messageId: "early", receivedAt: 1_000, text: "a" }), noAck);

  const thread = dispatcher.threads[1];
  expect(thread?.messages.map((message) => message.text)).toEqual(["a", "c"]);
});

it("sends the earlier answered messages of the chat with the new one", async () => {
  const { repository, dispatcher, service } = setup();
  const noAck = (): Promise<void> => Promise.resolve();
  await service.handle(inbound({ messageId: "m1", text: "first" }), noAck);

  await service.handle(inbound({ messageId: "m2", text: "second" }), noAck);

  expect(dispatcher.threads[1]?.messages.map((message) => message.text)).toEqual([
    "first",
    "second",
  ]);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(2);
});

it("acknowledges only after the dispatch resolves", async () => {
  const dispatcher = new RecordingThreadDispatcher();
  const release = dispatcher.hold();
  const { service } = setup(dispatcher);
  const log: string[] = [];

  const pending = service.handle(inbound(), ackFor(log, "m1"));
  await Bun.sleep(20);
  expect(log).toEqual([]);

  release();
  await pending;
  expect(log).toEqual(["m1"]);
});

it("leaves the message unacknowledged when dispatch fails, then answers it on redelivery", async () => {
  const dispatcher = new RecordingThreadDispatcher(1);
  const { repository, service } = setup(dispatcher);
  const log: string[] = [];

  const failure = await service
    .handle(inbound(), ackFor(log, "first"))
    .catch((caught: unknown) => caught);
  expect(failure).toEqual(new Error("dispatch failed"));
  expect(log).toEqual([]);
  expect(await repository.findChat("tenant-a", "chat-1")).toMatchObject([
    { messageId: "msg-1", answered: false },
  ]);

  const outcome = await service.handle(inbound(), ackFor(log, "redelivery"));

  expect(outcome).toBe("answered");
  expect(dispatcher.threads).toHaveLength(2);
  expect(log).toEqual(["redelivery"]);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
});

it("acknowledges a redelivery of an answered message at once, without dispatching", async () => {
  const { dispatcher, service } = setup();
  const log: string[] = [];
  await service.handle(inbound(), ackFor(log, "first"));

  const outcome = await service.handle(inbound(), ackFor(log, "again"));

  expect(outcome).toBe("already-answered");
  expect(dispatcher.threads).toHaveLength(1);
  expect(log).toEqual(["first", "again"]);
});

it("stores a message once when two copies arrive concurrently", async () => {
  const { repository, dispatcher, service } = setup();
  const log: string[] = [];

  const outcomes = await Promise.all([
    service.handle(inbound(), ackFor(log, "first")),
    service.handle(inbound(), ackFor(log, "second")),
  ]);

  expect(outcomes).toContain("answered");
  expect(outcomes).toContain("in-progress");
  expect(repository.appendCalls).toBe(2);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
  expect(dispatcher.threads).toHaveLength(1);
  expect(log).toEqual(["first"]);
});

it("does not acknowledge when the store fails, so the message is redelivered", async () => {
  const { repository, dispatcher, service } = setup();
  repository.failNextAppends(1);
  const log: string[] = [];

  const failure = await service
    .handle(inbound(), ackFor(log, "failed"))
    .catch((caught: unknown) => caught);

  expect(failure).toEqual(new Error("append failed"));
  expect(log).toEqual([]);
  expect(dispatcher.threads).toHaveLength(0);
});

it("keeps the chats of different tenants apart, even with the same chat id", async () => {
  const { dispatcher, service } = setup();
  const noAck = (): Promise<void> => Promise.resolve();

  await service.handle(inbound({ tenantId: "tenant-a", text: "from A" }), noAck);
  await service.handle(inbound({ tenantId: "tenant-b", text: "from B" }), noAck);

  expect(dispatcher.threads.map((thread) => [thread.tenantId, thread.messages.length])).toEqual([
    ["tenant-a", 1],
    ["tenant-b", 1],
  ]);
});
