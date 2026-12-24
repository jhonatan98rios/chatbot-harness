import { describe, expect, it } from "bun:test";
import type { AssistantEntry, HumanEntry } from "../../src/domain/chat-entry.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatReplyService } from "../../src/services/chat-reply-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { noCompaction } from "../support/no-compaction.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";

const chat = { tenantId: "tenant-a", chatId: "chat-1", pendingSince: 0 };

const human = (messageId: string, receivedAt: number): HumanEntry => ({
  role: "human",
  messageId,
  text: `text ${messageId}`,
  receivedAt,
});

const replyTo = (messageId: string, delivery: AssistantEntry["delivery"]): AssistantEntry => ({
  role: "assistant",
  replyTo: messageId,
  answers: [messageId],
  text: "stored",
  receivedAt: 1,
  delivery,
});

function setup(inference = new FakeInference("answer"), sender = new RecordingReplySender()) {
  const repository = new InMemoryChatHistoryRepository();
  const service = new ChatReplyService({
    repository,
    inference,
    sender,
    now: () => 5_000,
    quota: quotaPolicy(),
    compactor: noCompaction,
  });
  const store = async (...entries: HumanEntry[]): Promise<void> => {
    for (const entry of entries) {
      await repository.appendHumanIfAbsent(chat.tenantId, chat.chatId, entry);
    }
  };
  const stored = () => repository.findChat(chat.tenantId, chat.chatId);
  return { repository, inference, sender, service, store, stored };
}

describe("one reply per burst (D71)", () => {
  it("answers every pending message with one inference call and one send", async () => {
    const { inference, sender, service, store, stored } = setup();
    const burst = [human("m1", 1), human("m2", 2), human("m3", 3)];
    await store(...burst);

    expect(await service.reply(chat)).toBe("answered");

    expect(inference.requests).toHaveLength(1);
    expect(inference.requests[0]?.systemPrompt).not.toBe("");
    expect(inference.requests[0]?.messages.map((message) => message.text)).toEqual([
      "text m1",
      "text m2",
      "text m3",
    ]);
    expect(sender.sent).toEqual([
      { tenantId: "tenant-a", chatId: "chat-1", replyTo: "m3", text: "answer" },
    ]);
    expect(await stored()).toEqual([
      ...burst,
      {
        role: "assistant",
        replyTo: "m3",
        answers: ["m1", "m2", "m3"],
        text: "answer",
        receivedAt: 5_000,
        delivery: "sent",
      },
    ]);
  });

  it("does nothing when every message has a reply", async () => {
    const { inference, sender, service, store } = setup();
    await store(human("m1", 1), human("m2", 2));
    await service.reply(chat);

    expect(await service.reply(chat)).toBe("nothing-pending");
    expect(inference.requests).toHaveLength(1);
    expect(sender.sent).toHaveLength(1);
  });
});

describe("messages outside the burst", () => {
  it("leaves a message that arrives during inference for the next reply", async () => {
    const { inference, sender, service, store } = setup();
    await store(human("m1", 1));
    const original = inference.generateReply.bind(inference);
    inference.generateReply = async (request) => {
      if (inference.requests.length === 0) await store(human("m2", 2));
      return original(request);
    };

    await service.reply(chat);
    await service.reply(chat);

    expect(inference.requests[1]?.messages.map((message) => message.text)).toEqual([
      "text m1",
      "answer",
      "text m2",
    ]);
    expect(sender.sent.map((reply) => reply.replyTo)).toEqual(["m1", "m2"]);
  });
  it("sorts the thread by the Lambda timestamp, not by arrival order (D31)", async () => {
    const { inference, sender, service, store } = setup();
    await store(human("late", 3), human("early", 1));

    await service.reply(chat);

    expect(inference.requests[0]?.messages.map((message) => message.text)).toEqual([
      "text early",
      "text late",
    ]);
    expect(sender.sent[0]?.replyTo).toBe("late");
  });

  it("keeps the chat of each tenant apart", async () => {
    const { repository, inference, service, store } = setup();
    await store(human("m1", 1));
    await repository.appendHumanIfAbsent("tenant-b", chat.chatId, human("m1", 1));

    await service.reply(chat);

    expect(inference.requests).toHaveLength(1);
    expect(await repository.findChat("tenant-b", chat.chatId)).toEqual([human("m1", 1)]);
  });
});

describe("retries after a failed or interrupted attempt (D45, D46)", () => {
  it("sends the stored text of a pending reply without calling inference", async () => {
    const { repository, inference, sender, service, store } = setup();
    await store(human("m1", 1));
    await repository.appendReplyIfAbsent(chat.tenantId, chat.chatId, replyTo("m1", "pending"));

    expect(await service.reply(chat)).toBe("nothing-pending");
    expect(inference.requests).toHaveLength(0);
    expect(sender.sent.map((reply) => reply.text)).toEqual(["stored"]);
  });

  it("marks a reply whose send failed as unconfirmed and never sends it again", async () => {
    const { inference, sender, service, store, stored } = setup(
      new FakeInference("answer"),
      new RecordingReplySender(1),
    );
    await store(human("m1", 1));

    expect(await failureOf(service.reply(chat))).toEqual(new Error("send failed"));
    expect((await stored())[1]).toMatchObject({ delivery: "sending" });

    expect(await service.reply(chat)).toBe("nothing-pending");
    expect((await stored())[1]).toMatchObject({ delivery: "unconfirmed" });
    expect(inference.requests).toHaveLength(1);
    expect(sender.sent).toHaveLength(0);
  });

  it("stores no reply when inference fails, so the messages stay pending", async () => {
    const { sender, service, store, stored } = setup(new FakeInference("answer", 1));
    await store(human("m1", 1), human("m2", 2));

    expect(await failureOf(service.reply(chat))).toEqual(new Error("inference failed"));
    expect(await stored()).toHaveLength(2);

    expect(await service.reply(chat)).toBe("answered");
    expect(sender.sent).toHaveLength(1);
  });
});

describe("two workers on one chat", () => {
  it("sends one reply when both run at the same time", async () => {
    const { sender, service, store } = setup();
    await store(human("m1", 1));

    const outcomes = await Promise.all([service.reply(chat), service.reply(chat)]);

    expect(outcomes.toSorted()).toEqual(["answered", "in-progress"]);
    expect(sender.sent).toHaveLength(1);
  });

  it.each(["send of a new reply", "send of a stored reply"])(
    "reports in-progress when the other worker claims the %s",
    async (kind) => {
      const { repository, sender, service, store } = setup();
      await store(human("m1", 1));
      if (kind === "send of a stored reply") {
        const pending = replyTo("m1", "pending");
        await repository.appendReplyIfAbsent(chat.tenantId, chat.chatId, pending);
      }
      repository.moveDelivery = () => Promise.resolve(false);

      expect(await service.reply(chat)).toBe("in-progress");
      expect(sender.sent).toHaveLength(0);
    },
  );
});
