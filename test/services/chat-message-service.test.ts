import { expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { noCompaction } from "../support/no-compaction.ts";

const noAck: Acknowledge = () => Promise.resolve();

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

function setup(
  inference = new FakeInference("answer"),
  sender = new RecordingReplySender(),
): {
  repository: InMemoryChatHistoryRepository;
  inference: FakeInference;
  sender: RecordingReplySender;
  service: ChatMessageService;
} {
  const repository = new InMemoryChatHistoryRepository();
  const service = new ChatMessageService({
    repository,
    inference,
    sender,
    now: () => 1_700_000_005_000,
    quota: quotaPolicy(),
    compactor: noCompaction,
  });
  return { repository, inference, sender, service };
}

it("creates the chat, calls inference, stores the reply, sends it and acknowledges", async () => {
  const { repository, inference, sender, service } = setup();
  const log: string[] = [];

  const outcome = await service.handle(inbound(), () => {
    log.push("ack");
    return Promise.resolve();
  });

  expect(outcome).toBe("answered");
  expect(inference.requests[0]?.messages).toEqual([{ role: "human", text: "hello" }]);
  expect(inference.requests[0]?.systemPrompt).not.toBe("");
  expect(sender.sent).toEqual([
    { tenantId: "tenant-a", chatId: "chat-1", replyTo: "msg-1", text: "answer" },
  ]);
  expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
    { role: "human", messageId: "msg-1", text: "hello", receivedAt: 1_700_000_000_000 },
    {
      role: "assistant",
      replyTo: "msg-1",
      text: "answer",
      receivedAt: 1_700_000_005_000,
      delivery: "sent",
    },
  ]);
  expect(log).toEqual(["ack"]);
});

it("sends the whole chat sorted by the Lambda timestamp, not by arrival order", async () => {
  const { inference, service } = setup();

  await service.handle(inbound({ messageId: "late", receivedAt: 3_000, text: "c" }), noAck);
  await service.handle(inbound({ messageId: "early", receivedAt: 1_000, text: "a" }), noAck);

  expect(inference.requests[1]?.messages).toEqual([
    { role: "human", text: "a" },
    { role: "human", text: "c" },
    { role: "assistant", text: "answer" },
  ]);
});

it("includes earlier replies in the context of the next message", async () => {
  const { inference, service } = setup();
  await service.handle(inbound({ messageId: "m1", text: "first" }), noAck);

  await service.handle(
    inbound({ messageId: "m2", text: "second", receivedAt: 1_700_000_006_000 }),
    noAck,
  );

  expect(inference.requests[1]?.messages).toEqual([
    { role: "human", text: "first" },
    { role: "assistant", text: "answer" },
    { role: "human", text: "second" },
  ]);
});

it("answers a redelivered answered message without calling inference or sending again", async () => {
  const { inference, sender, service } = setup();
  await service.handle(inbound(), noAck);
  const log: string[] = [];

  const outcome = await service.handle(inbound(), () => {
    log.push("ack");
    return Promise.resolve();
  });

  expect(outcome).toBe("already-answered");
  expect(inference.requests).toHaveLength(1);
  expect(sender.sent).toHaveLength(1);
  expect(log).toEqual(["ack"]);
});

it("keeps the chat of each tenant apart", async () => {
  const { repository, service } = setup();
  await service.handle(inbound({ tenantId: "tenant-a" }), noAck);

  await service.handle(inbound({ tenantId: "tenant-b", messageId: "msg-1" }), noAck);

  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(2);
  expect(await repository.findChat("tenant-b", "chat-1")).toHaveLength(2);
});

it("does not call inference again when a pending reply is stored, and sends its stored text", async () => {
  const { repository, inference, sender, service } = setup();
  await repository.appendHumanIfAbsent("tenant-a", "chat-1", {
    role: "human",
    messageId: "msg-1",
    text: "hello",
    receivedAt: 1_700_000_000_000,
  });
  await repository.appendReplyIfAbsent("tenant-a", "chat-1", {
    role: "assistant",
    replyTo: "msg-1",
    text: "stored",
    receivedAt: 1,
    delivery: "pending",
  });

  const outcome = await service.handle(inbound(), noAck);

  expect(outcome).toBe("answered");
  expect(inference.requests).toHaveLength(0);
  expect(sender.sent.map((reply) => reply.text)).toEqual(["stored"]);
});

it("marks a reply stuck in sending as unconfirmed and never sends it again", async () => {
  const { repository, inference, sender, service } = setup();
  await repository.appendHumanIfAbsent("tenant-a", "chat-1", {
    role: "human",
    messageId: "msg-1",
    text: "hello",
    receivedAt: 1,
  });
  await repository.appendReplyIfAbsent("tenant-a", "chat-1", {
    role: "assistant",
    replyTo: "msg-1",
    text: "stored",
    receivedAt: 1,
    delivery: "sending",
  });
  const log: string[] = [];

  const outcome = await service.handle(inbound(), () => {
    log.push("ack");
    return Promise.resolve();
  });

  expect(outcome).toBe("unconfirmed");
  expect(sender.sent).toHaveLength(0);
  expect(inference.requests).toHaveLength(0);
  expect((await repository.findChat("tenant-a", "chat-1"))[1]).toMatchObject({
    delivery: "unconfirmed",
  });
  expect(log).toEqual(["ack"]);
});

it("leaves the message unacknowledged when the send fails, then marks it unconfirmed on redelivery", async () => {
  const { repository, inference, sender, service } = setup(
    new FakeInference("answer"),
    new RecordingReplySender(1),
  );
  const log: string[] = [];
  const ack: Acknowledge = () => {
    log.push("ack");
    return Promise.resolve();
  };

  const error = await failureOf(service.handle(inbound(), ack));
  expect(error instanceof Error ? error.message : "").toBe("send failed");
  expect(log).toEqual([]);
  expect((await repository.findChat("tenant-a", "chat-1"))[1]).toMatchObject({
    delivery: "sending",
  });

  expect(await service.handle(inbound(), ack)).toBe("unconfirmed");
  expect(inference.requests).toHaveLength(1);
  expect(sender.sent).toHaveLength(0);
  expect(log).toEqual(["ack"]);
});

it("stops without answering when inference fails, so the message is redelivered", async () => {
  const { repository, sender, service } = setup(new FakeInference("x", 1));
  const log: string[] = [];

  const error = await failureOf(
    service.handle(inbound(), () => {
      log.push("ack");
      return Promise.resolve();
    }),
  );

  expect(error instanceof Error ? error.message : "").toBe("inference failed");
  expect(sender.sent).toHaveLength(0);
  expect(log).toEqual([]);
  expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
});

it("reports in-progress and stores nothing when another copy wins the human append", async () => {
  const { repository, inference, service } = setup();
  const original = repository.appendHumanIfAbsent.bind(repository);
  repository.appendHumanIfAbsent = async (tenantId, chatId, entry) => {
    await original(tenantId, chatId, entry);
    return "exists";
  };

  expect(await service.handle(inbound(), noAck)).toBe("in-progress");
  expect(inference.requests).toHaveLength(0);
});

it("reports in-progress when another copy already stored the reply", async () => {
  const { repository, service } = setup();
  const original = repository.appendReplyIfAbsent.bind(repository);
  repository.appendReplyIfAbsent = async (tenantId, chatId, entry) => {
    await original(tenantId, chatId, { ...entry, text: "first" });
    return "exists";
  };

  expect(await service.handle(inbound(), noAck)).toBe("in-progress");
});

it("reports in-progress when another copy claims the send first", async () => {
  const { repository, sender, service } = setup();
  const original = repository.moveDelivery.bind(repository);
  repository.moveDelivery = (ref, from, to) => {
    if (from === "pending") {
      return Promise.resolve(false);
    }
    return original(ref, from, to);
  };

  expect(await service.handle(inbound(), noAck)).toBe("in-progress");
  expect(sender.sent).toHaveLength(0);
});

it("ends the thread with the message being answered in a burst (D68)", async () => {
  const { inference, service } = setup();
  await service.handle(inbound({ messageId: "msg-1", text: "one" }), noAck);
  // Sent before the reply to msg-1 was generated.
  await service.handle(
    inbound({ messageId: "msg-2", text: "two", receivedAt: 1_700_000_001_000 }),
    noAck,
  );

  expect(inference.requests[1]?.messages.map((entry) => entry.text)).toEqual([
    "one",
    "answer",
    "two",
  ]);
});
