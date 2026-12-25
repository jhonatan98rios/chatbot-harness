import { expect, it } from "bun:test";
import {
  InMemoryChatHistoryRepository,
  MOCK_SYSTEM_PROMPT,
} from "../../src/repositories/in-memory-chat-history-repository.ts";

const human = { role: "human" as const, messageId: "m1", text: "hi", receivedAt: 1 };
const reply = {
  role: "assistant" as const,
  replyTo: "m1",
  answers: ["m1"],
  text: "yo",
  receivedAt: 2,
  delivery: "pending" as const,
};

it("returns 'exists' for a second append of the same human message and the same reply", async () => {
  const repository = new InMemoryChatHistoryRepository();

  expect(await repository.appendHumanIfAbsent("t", "c", human)).toBe("appended");
  expect(await repository.appendHumanIfAbsent("t", "c", human)).toBe("exists");
  expect(await repository.appendReplyIfAbsent("t", "c", reply)).toBe("appended");
  expect(await repository.appendReplyIfAbsent("t", "c", reply)).toBe("exists");
  expect(await repository.findChat("t", "c")).toHaveLength(2);
});

const ref = { tenantId: "t", chatId: "c", replyTo: "m1" };

it("moves delivery only from the expected state", async () => {
  const repository = new InMemoryChatHistoryRepository();
  await repository.appendReplyIfAbsent("t", "c", reply);

  expect(await repository.moveDelivery({ ...ref, replyTo: "m1" }, "sent", "unconfirmed")).toBe(
    false,
  );
  expect(await repository.moveDelivery({ ...ref, replyTo: "missing" }, "pending", "sending")).toBe(
    false,
  );
  expect(await repository.moveDelivery({ ...ref, replyTo: "m1" }, "pending", "sending")).toBe(true);
  expect((await repository.findChat("t", "c"))[0]).toMatchObject({ delivery: "sending" });
});

it("keeps tenants and chats apart, and returns the system prompt for any tenant", async () => {
  const repository = new InMemoryChatHistoryRepository();
  await repository.appendHumanIfAbsent("tenant-a", "c", human);

  expect(await repository.findChat("tenant-b", "c")).toEqual([]);
  expect(await repository.findChat("tenant-a", "other")).toEqual([]);
  expect(await repository.findSystemPrompt()).toBe(MOCK_SYSTEM_PROMPT);
  expect(await repository.findTimeZone()).toBe("America/Sao_Paulo");
});

it("replaces the entries read and keeps the ones that arrived later (D73)", async () => {
  const repository = new InMemoryChatHistoryRepository();
  const chat = { tenantId: "t", chatId: "c" };
  const summary = { role: "summary" as const, text: "resumo", receivedAt: 1 };
  const late = { ...human, messageId: "m2", receivedAt: 3 };
  await repository.appendHumanIfAbsent("t", "c", human);
  await repository.appendHumanIfAbsent("t", "c", late);

  expect(await repository.replaceHead(chat, [human], [summary])).toBe(true);
  expect(await repository.findChat("t", "c")).toEqual([summary, late]);
  expect(await repository.replaceHead(chat, [human], [])).toBe(false);
  expect(await repository.replaceHead(chat, [], [summary])).toBe(false);
});
