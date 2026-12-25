import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import type { StoredChat } from "../../src/repositories/mongo-chat-history-repository.ts";
import { MongoChatUsageRepository } from "../../src/repositories/mongo-chat-usage-repository.ts";
import { MongoUsageRepository } from "../../src/repositories/mongo-usage-repository.ts";

// Runs only when MONGO_TEST_URI is set (a disposable server, never the production MONGO_URI).
const uri = Bun.env.MONGO_TEST_URI;
const describeMongo = describe.skipIf(uri === undefined);

let client: MongoClient | undefined;
let testDb: Db | undefined;
let repository: MongoUsageRepository | undefined;

beforeAll(async () => {
  if (uri === undefined) return;
  client = new MongoClient(uri);
  await client.connect();
  testDb = client.db(`harness_test_${crypto.randomUUID().replaceAll("-", "")}`);
  repository = new MongoUsageRepository(testDb.collection("usage"));
  await repository.ensureIndexes();
});

afterAll(async () => {
  if (testDb !== undefined) await testDb.dropDatabase();
  await client?.close();
});

describeMongo("MongoUsageRepository", () => {
  it("never lets concurrent reservations pass the limit", async () => {
    const usage = repository;
    if (usage === undefined) throw new Error("repository not initialised");
    const attempts = Array.from({ length: 50 }, () => usage.reserve("t-race", "2026-12", 10, 100));
    const results = await Promise.all(attempts);
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await usage.consumed("t-race", "2026-12")).toBe(100);
  });

  it("rejects once the counter is at the limit, without throwing", async () => {
    const usage = repository;
    if (usage === undefined) throw new Error("repository not initialised");
    await usage.reserve("t-full", "2026-12", 100, 100);
    expect(await usage.reserve("t-full", "2026-12", 1, 100)).toBe(false);
  });

  it("refunds and adjusts counters", async () => {
    const usage = repository;
    if (usage === undefined) throw new Error("repository not initialised");
    await usage.reserve("t-adj", "2026-12", 500, 1000);
    await usage.adjust("t-adj", "2026-12", -400);
    expect(await usage.consumed("t-adj", "2026-12")).toBe(100);
  });
});

describeMongo("MongoChatUsageRepository (D72)", () => {
  const chat = { tenantId: "t", chatId: "c" };

  async function setup(name: string) {
    if (testDb === undefined) throw new Error("database not initialised");
    const chats = testDb.collection<StoredChat>(name);
    await chats.insertMany([
      { ...chat, entries: [] },
      { ...chat, tenantId: "other", entries: [] },
    ]);
    const usageOf = async (tenantId: string) => (await chats.findOne({ tenantId }))?.usage;
    return { usage: new MongoChatUsageRepository(chats), usageOf };
  }

  it("never lets concurrent reservations pass the limit, and keeps tenants apart", async () => {
    const { usage, usageOf } = await setup("chat-race");
    const attempts = Array.from({ length: 50 }, () => usage.reserve(chat, "2026-12-24", 10, 100));

    expect((await Promise.all(attempts)).filter(Boolean)).toHaveLength(10);
    expect(await usageOf("t")).toEqual({ period: "2026-12-24", consumed: 100 });
    expect(await usageOf("other")).toBeUndefined();
  });

  it("starts from zero in another period, and ignores a late correction of the old one", async () => {
    const { usage, usageOf } = await setup("chat-period");
    expect(await usage.reserve(chat, "2026-12-24", 101, 100)).toBe(false);
    await usage.reserve(chat, "2026-12-24", 100, 100);
    await usage.adjust(chat, "2026-12-24", -30);
    expect(await usageOf("t")).toEqual({ period: "2026-12-24", consumed: 70 });

    expect(await usage.reserve(chat, "2026-12-25", 40, 100)).toBe(true);
    await usage.adjust(chat, "2026-12-24", -40);
    expect(await usageOf("t")).toEqual({ period: "2026-12-25", consumed: 40 });
  });
});
