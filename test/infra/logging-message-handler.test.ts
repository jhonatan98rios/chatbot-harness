import { expect, it } from "bun:test";
import { LoggingMessageHandler } from "../../src/infra/logging-message-handler.ts";
import type { LogSink } from "../../src/infra/file-log.ts";
import type { ChatEntry } from "../../src/domain/chat-entry.ts";
import type { ChatHistoryRepository } from "../../src/repositories/chat-history-repository.ts";
import type { ProcessOutcome } from "../../src/controllers/sqs-message-controller.ts";

const BODY = JSON.stringify({
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "m-1",
  timestamp: 1,
  text: "oi",
});

function recorder(): { sink: LogSink; entries: Record<string, unknown>[] } {
  const entries: Record<string, unknown>[] = [];
  return {
    entries,
    sink: {
      write: (entry) => {
        entries.push({ ...entry });
        return Promise.resolve();
      },
    },
  };
}

const history: ChatEntry[] = [
  { role: "human", messageId: "m-1", text: "oi", receivedAt: 1 },
  {
    role: "assistant",
    replyTo: "m-1",
    answers: ["m-1"],
    text: "olá",
    receivedAt: 2,
    delivery: "sent",
  },
];

const repository: Pick<ChatHistoryRepository, "findChat"> = {
  findChat: () => Promise.resolve(history),
};

it("logs the raw inbound body and the full chat after handling", async () => {
  const { sink, entries } = recorder();
  const inner = { handle: (): Promise<ProcessOutcome> => Promise.resolve({ status: "scheduled" }) };
  const handler = new LoggingMessageHandler(inner, repository, sink);

  const outcome = await handler.handle(BODY, () => Promise.resolve());

  expect(outcome).toEqual({ status: "scheduled" });
  expect(entries).toEqual([
    { event: "inbound", body: BODY },
    { event: "chat-history", tenantId: "tenant-a", chatId: "chat-1", messages: history },
  ]);
});

it("logs the inbound body even when handling fails, and no history", async () => {
  const { sink, entries } = recorder();
  const inner = { handle: (): Promise<never> => Promise.reject(new Error("boom")) };
  const handler = new LoggingMessageHandler(inner, repository, sink);

  let caught: unknown;
  try {
    await handler.handle("not json", () => Promise.resolve());
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(entries).toEqual([{ event: "inbound", body: "not json" }]);
});

it("skips history for invalid bodies", async () => {
  const { sink, entries } = recorder();
  const inner = {
    handle: (): Promise<ProcessOutcome> => Promise.resolve({ status: "rejected", issues: [] }),
  };
  const handler = new LoggingMessageHandler(inner, repository, sink);

  await handler.handle("{}", () => Promise.resolve());
  expect(entries.map((e) => e.event)).toEqual(["inbound"]);
});
