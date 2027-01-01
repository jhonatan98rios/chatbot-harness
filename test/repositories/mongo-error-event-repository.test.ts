import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import { MongoErrorEventRepository } from "../../src/repositories/mongo-error-event-repository.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// Runs only when MONGO_URI is set. Uses its own database, dropped at the end.
const uri = Bun.env.MONGO_URI;
const describeMongo = describe.skipIf(uri === undefined);

const DAY_MS = 24 * 3_600_000;
const START = Date.parse("2026-12-24T15:10:00Z");

let client: MongoClient | undefined;
let db: Db;
let now = START;
let events: MongoErrorEventRepository;

beforeAll(async () => {
  if (uri === undefined) return;
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(testDatabaseName());
  events = new MongoErrorEventRepository(db.collection("error_events"), () => now);
  await events.ensureIndexes();
});

afterAll(async () => {
  if (client === undefined) return;
  await dropTestDatabase(db);
  await client.close();
});

const stored = (tenantId: string): Promise<unknown[]> =>
  db
    .collection("error_events")
    .find({ tenantId }, { projection: { _id: 0 } })
    .sort({ hour: 1, chatId: 1 })
    .toArray();

describeMongo("MongoErrorEventRepository (D76)", () => {
  it("counts equal events of an hour in one document, kept 30 days after the last", async () => {
    const event = { tenantId: "repeat", chatId: "c", code: "quota_exhausted" } as const;
    now = START;
    await events.record(event);
    now = START + 60_000;
    await events.record(event);

    expect(await stored("repeat")).toEqual([
      {
        ...event,
        hour: "2026-12-24T15",
        severity: "warning",
        source: "harness",
        count: 2,
        firstSeenAt: new Date(START),
        lastSeenAt: new Date(START + 60_000),
        expiresAt: new Date(START + 60_000 + 30 * DAY_MS),
      },
    ]);
  });

  it("keeps hours, chats and tenants apart", async () => {
    const event = { tenantId: "apart", chatId: "a", code: "reply_unconfirmed" } as const;
    now = START;
    await events.record(event);
    await events.record({ ...event, chatId: "b" });
    await events.record({ ...event, tenantId: "apart-other" });
    now = START + 3_600_000;
    await events.record(event);

    expect(await stored("apart")).toMatchObject([
      { chatId: "a", hour: "2026-12-24T15", count: 1 },
      { chatId: "b", hour: "2026-12-24T15", count: 1 },
      { chatId: "a", hour: "2026-12-24T16", count: 1 },
    ]);
  });

  it("loses no count when copies of an event without a chat race", async () => {
    now = START;
    const event = { tenantId: "race", code: "invalid_message" } as const;
    await Promise.all(Array.from({ length: 10 }, () => events.record(event)));
    expect(await stored("race")).toMatchObject([{ chatId: null, count: 10 }]);
  });

  it("lets MongoDB delete each event when it expires", async () => {
    const indexes = await db.collection("error_events").indexes();
    const expiry = indexes.find(({ key }) => "expiresAt" in key);
    expect(expiry?.expireAfterSeconds).toBe(0);
  });
});
