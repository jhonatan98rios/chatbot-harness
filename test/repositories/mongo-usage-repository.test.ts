import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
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
