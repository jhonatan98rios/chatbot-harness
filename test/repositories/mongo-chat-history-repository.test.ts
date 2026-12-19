import { afterAll, beforeAll, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import { MongoChatHistoryRepository } from "../../src/repositories/mongo-chat-history-repository.ts";

// Runs only when MONGO_TEST_URI is set (a disposable server, never the production MONGO_URI).
// Each run uses its own database, which is dropped at the end.
const uri = Bun.env.MONGO_TEST_URI;
const describeMongo = it.skipIf(uri === undefined);

const human = { role: "human" as const, messageId: "m1", text: "hi", receivedAt: 1 };
const reply = {
  role: "assistant" as const,
  replyTo: "m1",
  text: "yo",
  receivedAt: 2,
  delivery: "pending" as const,
};

let client: MongoClient | undefined;
let repository: MongoChatHistoryRepository;
let testDb: Db | undefined;

beforeAll(async () => {
  if (uri === undefined) {
    return;
  }
  client = new MongoClient(uri);
  await client.connect();
  testDb = client.db(`harness_test_${crypto.randomUUID().replaceAll("-", "")}`);
  repository = new MongoChatHistoryRepository(testDb.collection("chats"));
  await repository.ensureIndexes();
});

afterAll(async () => {
  if (testDb !== undefined) {
    await testDb.dropDatabase();
  }
  await client?.close();
});

describeMongo(
  "returns 'exists' for a second append of the same human message and the same reply",
  async () => {
    expect(await repository.appendHumanIfAbsent("t", "c1", human)).toBe("appended");
    expect(await repository.appendHumanIfAbsent("t", "c1", human)).toBe("exists");
    expect(await repository.appendReplyIfAbsent("t", "c1", reply)).toBe("appended");
    expect(await repository.appendReplyIfAbsent("t", "c1", reply)).toBe("exists");
    expect(await repository.findChat("t", "c1")).toHaveLength(2);
  },
);

describeMongo("keeps both messages when two different copies race to create the chat", async () => {
  const outcomes = await Promise.all([
    repository.appendHumanIfAbsent("t", "race", human),
    repository.appendHumanIfAbsent("t", "race", { ...human, messageId: "m2" }),
  ]);
  expect(outcomes).toEqual(["appended", "appended"]);
  expect(await repository.findChat("t", "race")).toHaveLength(2);
});

describeMongo("moves delivery only from the expected state", async () => {
  await repository.appendReplyIfAbsent("t", "c2", reply);
  const ref = { tenantId: "t", chatId: "c2", replyTo: "m1" };

  expect(await repository.moveDelivery(ref, "sent", "unconfirmed")).toBe(false);
  expect(await repository.moveDelivery({ ...ref, replyTo: "missing" }, "pending", "sending")).toBe(
    false,
  );
  expect(await repository.moveDelivery(ref, "pending", "sending")).toBe(true);
  expect((await repository.findChat("t", "c2"))[0]).toMatchObject({ delivery: "sending" });
});

describeMongo("keeps tenants and chats apart, and returns the mock system prompt", async () => {
  await repository.appendHumanIfAbsent("tenant-a", "c3", human);

  expect(await repository.findChat("tenant-b", "c3")).toEqual([]);
  expect(await repository.findChat("tenant-a", "other")).toEqual([]);
  expect(await repository.findTimeZone()).toBe("America/Sao_Paulo");
});

describeMongo("replaces a whole chat, and creates it when absent", async () => {
  const summary = { role: "summary" as const, text: "resumo", receivedAt: 1 };
  await repository.replaceChat("t-replace", "c", [human, reply]);
  await repository.replaceChat("t-replace", "c", [summary]);
  expect(await repository.findChat("t-replace", "c")).toEqual([summary]);
  await repository.replaceChat("t-replace", "new", [summary]);
  expect(await repository.findChat("t-replace", "new")).toEqual([summary]);
});
