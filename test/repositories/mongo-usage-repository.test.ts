import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import type { Usage } from "../../src/domain/quota.ts";
import { MongoUsageRepository } from "../../src/repositories/mongo-usage-repository.ts";
import type { UsageOwner } from "../../src/repositories/usage-repository.ts";
import { everyWindow } from "../support/quota-limits.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// Runs only when MONGO_URI is set. Uses its own database, dropped at the end.
const uri = Bun.env.MONGO_URI;
const describeMongo = describe.skipIf(uri === undefined);

const THURSDAY = { day: "2026-12-24", week: "2026-12-21", month: "2026-12" };
const FRIDAY = { ...THURSDAY, day: "2026-12-25" };
const LIMITS = everyWindow({ replies: 100, tokens: 1_000 });
const one = (tokens: number): Usage => ({ replies: 1, tokens });

let client: MongoClient | undefined;
let db: Db;
let usage: MongoUsageRepository;

beforeAll(async () => {
  if (uri === undefined) return;
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(testDatabaseName());
  usage = new MongoUsageRepository({
    tenants: db.collection("tenant_usage"),
    chats: db.collection("chats"),
    history: db.collection("usage_history"),
  });
  await usage.ensureIndexes();
});

afterAll(async () => {
  if (client === undefined) return;
  await dropTestDatabase(db);
  await client.close();
});

/** The document the panel will read. A chat has its counters in `usage`. */
async function stored({ tenantId, chatId }: UsageOwner): Promise<unknown> {
  const projection = { _id: 0 };
  if (chatId === undefined)
    return db.collection("tenant_usage").findOne({ tenantId }, { projection });
  const chat = await db.collection("chats").findOne({ tenantId, chatId }, { projection });
  const counters: unknown = chat?.usage;
  return counters;
}

/** An owner of each kind. The chat already exists, as it does when it is answered. */
async function ownerOf(kind: string, tenantId: string): Promise<UsageOwner> {
  if (kind === "tenant") return { tenantId };
  await db.collection("chats").insertOne({ tenantId, chatId: "c", entries: [] });
  return { tenantId, chatId: "c" };
}

describeMongo.each(["tenant", "chat"])("MongoUsageRepository counters of a %s (D74)", (kind) => {
  it("never lets concurrent reservations pass a limit, from the first one", async () => {
    const owner = await ownerOf(kind, `${kind}-race`);
    const attempts = Array.from({ length: 40 }, () =>
      usage.reserve(owner, THURSDAY, one(100), LIMITS),
    );

    expect((await Promise.all(attempts)).filter(Boolean)).toHaveLength(10);

    const used = { replies: 10, tokens: 1_000 };
    expect(await stored(owner)).toMatchObject({
      limits: LIMITS,
      day: { period: "2026-12-24", ...used },
      week: { period: "2026-12-21", ...used },
      month: { period: "2026-12", ...used },
    });
  });

  it("refuses when any window is full, and starts only a new period from zero", async () => {
    const owner = await ownerOf(kind, `${kind}-windows`);
    const limits = { ...LIMITS, day: one(500), week: { replies: 2, tokens: 1_000 } };

    expect(await usage.reserve(owner, THURSDAY, one(501), limits)).toBe(false);
    expect(await usage.reserve(owner, THURSDAY, one(10), limits)).toBe(true);
    expect(await usage.reserve(owner, THURSDAY, one(10), limits)).toBe(false);
    expect(await usage.reserve(owner, FRIDAY, one(10), limits)).toBe(true);
    expect(await stored(owner)).toMatchObject({
      day: { period: "2026-12-25", replies: 1, tokens: 10 },
      week: { replies: 2, tokens: 20 },
    });
    expect(await usage.reserve(owner, { ...FRIDAY, day: "2026-12-26" }, one(10), limits)).toBe(
      false,
    );
  });

  it("corrects only the counters still in the period of the call", async () => {
    const owner = await ownerOf(kind, `${kind}-adjust`);
    await usage.reserve(owner, THURSDAY, one(100), LIMITS);
    await usage.reserve(owner, FRIDAY, one(100), LIMITS);

    await usage.adjust(owner, THURSDAY, { replies: -1, tokens: -30 });

    expect(await stored(owner)).toMatchObject({
      day: { period: "2026-12-25", replies: 1, tokens: 100 },
      week: { period: "2026-12-21", replies: 1, tokens: 170 },
      month: { period: "2026-12", replies: 1, tokens: 170 },
    });
  });
});

describeMongo("MongoUsageRepository limits", () => {
  it("publishes the limits before the first call, and changes them without losing usage", async () => {
    const tenant = { tenantId: "limits" };
    const chat = await ownerOf("chat", "limits");
    await db.collection("chats").insertOne({ ...tenant, chatId: "unused", entries: [] });
    await usage.publishLimits("limits", LIMITS, LIMITS);
    expect(await stored(tenant)).toMatchObject({ limits: LIMITS });

    await usage.reserve(tenant, THURSDAY, one(5), LIMITS);
    await usage.reserve(chat, THURSDAY, one(5), LIMITS);
    const [limits, chatLimits] = [everyWindow({ replies: 9 }), everyWindow({ replies: 3 })];
    await usage.publishLimits("limits", limits, chatLimits);

    expect(await stored(tenant)).toMatchObject({ limits, day: { replies: 1, tokens: 5 } });
    expect(await stored(chat)).toMatchObject({ limits: chatLimits, day: { replies: 1 } });
    expect(await stored({ ...tenant, chatId: "unused" })).toBeUndefined();
  });
});

describeMongo("MongoUsageRepository documents", () => {
  it("does not create a chat, and keeps the messages of the one it counts", async () => {
    expect(await usage.reserve({ tenantId: "x", chatId: "no" }, THURSDAY, one(1), LIMITS)).toBe(
      false,
    );
    expect(await db.collection("chats").countDocuments({ tenantId: "x" })).toBe(0);
    const owner = await ownerOf("chat", "keeps");
    await usage.reserve(owner, THURSDAY, one(1), LIMITS);
    expect(await db.collection("chats").findOne({ tenantId: "keeps" })).toMatchObject({
      entries: [],
    });
  });

  it("adds up the history of a chat by day, and keeps tenants apart", async () => {
    const record = { replies: 1, refused: 0, tokens: 20, inputTokens: 5, outputTokens: 3 };
    const chat = { tenantId: "h1", chatId: "c" };
    await Promise.all([
      usage.record(chat, "2026-12-24", record),
      usage.record(chat, "2026-12-24", { ...record, replies: 0, refused: 1 }),
      usage.record(chat, "2026-12-25", record),
      usage.record({ ...chat, tenantId: "h2" }, "2026-12-24", record),
    ]);

    const projection = { _id: 0, createdAt: 0 };
    const days = db.collection("usage_history").find({ tenantId: "h1" }, { projection });
    const sorted = (await days.toArray()).toSorted((a, b) =>
      String(a.day).localeCompare(String(b.day)),
    );
    expect(sorted).toMatchObject([
      {
        ...chat,
        day: "2026-12-24",
        ...record,
        refused: 1,
        tokens: 40,
        inputTokens: 10,
        outputTokens: 6,
      },
      { ...chat, day: "2026-12-25", ...record },
    ]);
  });
});
