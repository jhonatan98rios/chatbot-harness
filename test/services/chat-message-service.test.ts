import { afterEach, expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import {
  ChatMessageService,
  type Acknowledge,
  type ChatMessageServiceOptions,
} from "../../src/services/chat-message-service.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { RecordingThreadDispatcher } from "../support/recording-thread-dispatcher.ts";

const OPTIONS: ChatMessageServiceOptions = { debounceMs: 30, maxUnanswered: 10 };
const AFTER_WINDOW_MS = 120;

const services: ChatMessageService[] = [];

afterEach(() => {
  for (const service of services) {
    service.close();
  }
  services.length = 0;
});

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

function setup(
  options: ChatMessageServiceOptions = OPTIONS,
  dispatcher = new RecordingThreadDispatcher(),
): {
  repository: InMemoryChatHistoryRepository;
  dispatcher: RecordingThreadDispatcher;
  service: ChatMessageService;
} {
  const repository = new InMemoryChatHistoryRepository();
  const service = new ChatMessageService(repository, dispatcher, options);
  services.push(service);
  return { repository, dispatcher, service };
}

it("persists each message in arrival order", async () => {
  const { repository, service } = setup();
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1", text: "first" }), ackFor(log, "m1"));
  await service.recordInbound(inbound({ messageId: "m2", text: "second" }), ackFor(log, "m2"));

  const stored = await repository.findMessages("tenant-a", "chat-1");
  expect(stored.map((message) => message.text)).toEqual(["first", "second"]);
});

it("dispatches the whole thread once after a burst of messages", async () => {
  const { dispatcher, service } = setup();
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1", text: "one" }), ackFor(log, "m1"));
  await service.recordInbound(inbound({ messageId: "m2", text: "two" }), ackFor(log, "m2"));
  await service.recordInbound(inbound({ messageId: "m3", text: "three" }), ackFor(log, "m3"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(dispatcher.threads).toHaveLength(1);
  expect(dispatcher.threads[0]?.messages.map((message) => message.text)).toEqual([
    "one",
    "two",
    "three",
  ]);
});

it("does not dispatch before the debounce window closes", async () => {
  const { dispatcher, service } = setup();

  await service.recordInbound(inbound(), ackFor([], "m1"));

  expect(dispatcher.threads).toHaveLength(0);
});

it("restores a chat from the repository and dispatches the stored thread with the new message", async () => {
  const { repository, dispatcher, service } = setup();
  await repository.appendMessage("tenant-a", "chat-1", {
    messageId: "old",
    role: "human",
    text: "earlier",
    receivedAt: 1,
  });

  await service.recordInbound(inbound({ messageId: "new", text: "now" }), ackFor([], "new"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(dispatcher.threads[0]?.messages.map((message) => message.text)).toEqual([
    "earlier",
    "now",
  ]);
});

it("keeps dispatched threads as snapshots when later messages arrive", async () => {
  const { dispatcher, service } = setup();

  await service.recordInbound(inbound({ messageId: "m1", text: "first" }), ackFor([], "m1"));
  await Bun.sleep(AFTER_WINDOW_MS);
  await service.recordInbound(inbound({ messageId: "m2", text: "second" }), ackFor([], "m2"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(dispatcher.threads).toHaveLength(2);
  expect(dispatcher.threads[0]?.messages).toHaveLength(1);
  expect(dispatcher.threads[1]?.messages).toHaveLength(2);
});

it("keeps histories of the same chat id separate across tenants", async () => {
  const { repository, dispatcher, service } = setup();

  await service.recordInbound(inbound({ tenantId: "tenant-a", text: "from A" }), ackFor([], "a"));
  await service.recordInbound(inbound({ tenantId: "tenant-b", text: "from B" }), ackFor([], "b"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(await repository.findMessages("tenant-a", "chat-1")).toHaveLength(1);
  expect(await repository.findMessages("tenant-b", "chat-1")).toHaveLength(1);
  const byTenant = dispatcher.threads.map((thread) => [
    thread.tenantId,
    thread.messages.map((message) => message.text),
  ]);
  expect(byTenant).toEqual([
    ["tenant-a", ["from A"]],
    ["tenant-b", ["from B"]],
  ]);
});

it("dispatches each chat of a tenant on its own window", async () => {
  const { dispatcher, service } = setup();

  await service.recordInbound(inbound({ chatId: "chat-1", text: "one" }), ackFor([], "c1"));
  await service.recordInbound(inbound({ chatId: "chat-2", text: "two" }), ackFor([], "c2"));
  await Bun.sleep(AFTER_WINDOW_MS);

  const chatIds = dispatcher.threads.map((thread) => thread.chatId);
  expect(chatIds).toHaveLength(2);
  expect(chatIds).toContain("chat-1");
  expect(chatIds).toContain("chat-2");
});

it("returns no stored messages for a chat that never received a message", async () => {
  const { repository } = setup();
  expect(await repository.findMessages("tenant-a", "unknown")).toEqual([]);
});

it("cancels pending dispatches on close", async () => {
  const { dispatcher, service } = setup();

  await service.recordInbound(inbound(), ackFor([], "m1"));
  service.close();
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(dispatcher.threads).toHaveLength(0);
});

it("dispatches at once when the unanswered limit is reached", async () => {
  const { dispatcher, service } = setup({ debounceMs: 10_000, maxUnanswered: 3 });

  for (const id of ["m1", "m2", "m3"]) {
    await service.recordInbound(inbound({ messageId: id, text: id }), ackFor([], id));
  }
  await Bun.sleep(10);

  expect(dispatcher.threads).toHaveLength(1);
  expect(dispatcher.threads[0]?.messages).toHaveLength(3);
});

it("acknowledges messages only after their dispatch succeeds", async () => {
  const dispatcher = new RecordingThreadDispatcher();
  const release = dispatcher.hold();
  const { service } = setup(OPTIONS, dispatcher);
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1" }), ackFor(log, "m1"));
  await Bun.sleep(AFTER_WINDOW_MS);
  expect(log).toEqual([]);

  release();
  await Bun.sleep(10);
  expect(log).toEqual(["m1"]);
});

it("keeps messages unanswered when dispatch fails and retries after the window", async () => {
  const dispatcher = new RecordingThreadDispatcher(1);
  const { service } = setup(OPTIONS, dispatcher);
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1" }), ackFor(log, "m1"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(dispatcher.threads).toHaveLength(2);
  expect(log).toEqual(["m1"]);
});

it("acknowledges a redelivery of an answered message at once without dispatching again", async () => {
  const { repository, dispatcher, service } = setup();
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1" }), ackFor(log, "first"));
  await Bun.sleep(AFTER_WINDOW_MS);
  const outcome = await service.recordInbound(inbound({ messageId: "m1" }), ackFor(log, "again"));
  await Bun.sleep(AFTER_WINDOW_MS);

  expect(outcome).toBe("duplicate");
  expect(log).toEqual(["first", "again"]);
  expect(dispatcher.threads).toHaveLength(1);
  expect(await repository.findMessages("tenant-a", "chat-1")).toHaveLength(1);
});

it("defers the acknowledgement of a redelivery until its pending original is answered", async () => {
  const { dispatcher, service } = setup();
  const log: string[] = [];

  await service.recordInbound(inbound({ messageId: "m1" }), ackFor(log, "original"));
  const outcome = await service.recordInbound(
    inbound({ messageId: "m1" }),
    ackFor(log, "redelivery"),
  );

  expect(outcome).toBe("duplicate");
  expect(log).toEqual([]);
  await Bun.sleep(AFTER_WINDOW_MS);
  expect(dispatcher.threads).toHaveLength(1);
  expect(log).toHaveLength(2);
  expect(log).toContain("original");
  expect(log).toContain("redelivery");
});
