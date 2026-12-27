import { afterAll, beforeAll, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import { MongoChatHistoryRepository } from "../../src/repositories/mongo-chat-history-repository.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// Runs only when MONGO_URI is set. Uses its own database, dropped at the end.
// Each run uses its own database, which is dropped at the end.
const uri = Bun.env.MONGO_URI;
const describeMongo = it.skipIf(uri === undefined);

const human = { role: "human" as const, messageId: "m1", text: "hi", receivedAt: 1 };
const reply = {
  role: "assistant" as const,
  replyTo: "m1",
  answers: ["m1"],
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
  testDb = client.db(testDatabaseName());
  repository = new MongoChatHistoryRepository(testDb.collection("chats"));
  await repository.ensureIndexes();
});

afterAll(async () => {
  if (testDb !== undefined) {
    await dropTestDatabase(testDb);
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

describeMongo("keeps tenants and chats apart", async () => {
  await repository.appendHumanIfAbsent("tenant-a", "c3", human);

  expect(await repository.findChat("tenant-b", "c3")).toEqual([]);
  expect(await repository.findChat("tenant-a", "other")).toEqual([]);
  expect(await repository.findTimeZone()).toBe("America/Sao_Paulo");
});

describeMongo("replaces the entries read and keeps the ones that arrived later (D73)", async () => {
  // "$" would be read as a field path if the replacement were not a literal.
  const summary = { role: "summary" as const, text: "$entries custa R$ 5", receivedAt: 1 };
  const late = { ...human, messageId: "m2", text: "$late", receivedAt: 3 };
  const chat = { tenantId: "t-replace", chatId: "c" };
  await repository.appendHumanIfAbsent("t-replace", "c", human);
  await repository.appendReplyIfAbsent("t-replace", "c", reply);
  const read = await repository.findChat("t-replace", "c");
  await repository.appendHumanIfAbsent("t-replace", "c", late);

  expect(await repository.replaceHead({ ...chat, tenantId: "other" }, read, [summary])).toBe(false);
  expect(await repository.replaceHead(chat, read, [summary])).toBe(true);
  expect(await repository.findChat("t-replace", "c")).toEqual([summary, late]);

  expect(await repository.replaceHead(chat, read, [])).toBe(false);
  expect(await repository.replaceHead(chat, [], [summary])).toBe(false);
  expect(await repository.replaceHead(chat, [summary, late], [late])).toBe(true);
  expect(await repository.findChat("t-replace", "c")).toEqual([late]);
});

describeMongo("refuses a second reply to any message already answered (D46, D71)", async () => {
  const burst = { ...reply, replyTo: "m2", answers: ["m1", "m2"] };
  const overlapping = { ...reply, replyTo: "m3", answers: ["m2", "m3"] };
  expect(await repository.appendReplyIfAbsent("t", "burst", burst)).toBe("appended");
  expect(await repository.appendReplyIfAbsent("t", "burst", overlapping)).toBe("exists");
  const next = { ...reply, replyTo: "m3", answers: ["m3"] };
  expect(await repository.appendReplyIfAbsent("t", "burst", next)).toBe("appended");
});

describeMongo("reads a reply stored before D71 as answering its own message", async () => {
  const old = {
    role: "assistant",
    replyTo: "m1",
    text: reply.text,
    receivedAt: reply.receivedAt,
    delivery: reply.delivery,
  };
  await testDb?.collection("chats").insertOne({ tenantId: "t", chatId: "old", entries: [old] });

  expect(await repository.findChat("t", "old")).toEqual([reply]);
  expect(await repository.appendReplyIfAbsent("t", "old", reply)).toBe("exists");
});

describeMongo("keeps the media type of a message", async () => {
  const audio = { ...human, text: "", media: "audio" as const };
  await repository.appendHumanIfAbsent("t", "media", audio);
  expect(await repository.findChat("t", "media")).toEqual([audio]);
});
