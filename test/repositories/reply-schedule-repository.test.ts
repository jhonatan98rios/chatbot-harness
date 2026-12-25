import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Collection, MongoClient } from "mongodb";
import type { ChatHistoryRepository } from "../../src/repositories/chat-history-repository.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import {
  MongoChatHistoryRepository,
  type StoredChat,
} from "../../src/repositories/mongo-chat-history-repository.ts";
import { MongoReplyScheduleRepository } from "../../src/repositories/mongo-reply-schedule-repository.ts";
import type { ReplyScheduleRepository } from "../../src/repositories/reply-schedule-repository.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// The Mongo half runs only when MONGO_URI is set. Uses its own database, dropped at the end.
const uri = Bun.env.MONGO_URI;
const database = testDatabaseName();
let client: MongoClient | undefined;
let collection: Collection<StoredChat> | undefined;

beforeAll(async () => {
  if (uri === undefined) return;
  client = await new MongoClient(uri).connect();
  collection = client.db(database).collection<StoredChat>("chats");
  await new MongoChatHistoryRepository(collection).ensureIndexes();
  await new MongoReplyScheduleRepository(collection).ensureIndexes();
});

afterAll(async () => {
  if (client !== undefined) await dropTestDatabase(client.db(database));
  await client?.close();
});

interface Ports {
  readonly chats: ChatHistoryRepository;
  readonly schedule: ReplyScheduleRepository;
}

function inMemory(): Ports {
  const repository = new InMemoryChatHistoryRepository();
  return { chats: repository, schedule: repository };
}

function inMongo(): Ports {
  if (collection === undefined) throw new Error("MONGO_URI is not set");
  return {
    chats: new MongoChatHistoryRepository(collection),
    schedule: new MongoReplyScheduleRepository(collection),
  };
}

const human = (messageId: string, receivedAt: number) => ({
  role: "human" as const,
  messageId,
  text: messageId,
  receivedAt,
});

/** The same behaviour is required of both. Each test uses its own tenant. */
const adapters = [
  ["in memory", inMemory, it],
  ["MongoDB", inMongo, it.skipIf(uri === undefined)],
] as const;

describe.each(adapters)("due chats: %s", (_name, open, test) => {
  test("claims a chat only once it is due, and only once while it is held", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t1", "c", human("m1", 7), 100);

    expect(await schedule.claimDue("t1", 99, 200)).toBeUndefined();
    expect(await schedule.claimDue("other", 100, 200)).toBeUndefined();
    const claims = await Promise.all([
      schedule.claimDue("t1", 100, 200),
      schedule.claimDue("t1", 100, 200),
    ]);
    expect(claims.filter((claim) => claim !== undefined)).toEqual([
      { tenantId: "t1", chatId: "c", replyAt: 100, pendingSince: 7, attempts: 1, lockedUntil: 200 },
    ]);
  });

  test("postpones the reply with each new message, and not with a repeated one", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t2", "c", human("m1", 7), 100);
    await chats.appendHumanIfAbsent("t2", "c", human("m2", 8), 150);
    await chats.appendHumanIfAbsent("t2", "c", human("m2", 8), 900);

    expect(await schedule.claimDue("t2", 149, 300)).toBeUndefined();
    expect(await schedule.claimDue("t2", 150, 300)).toMatchObject({ pendingSince: 7 });
  });

  test("claims the chat that has been due the longest first", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t3", "late", human("m1", 1), 50);
    await chats.appendHumanIfAbsent("t3", "early", human("m2", 2), 40);
    await chats.appendHumanIfAbsent("t3", "unscheduled", human("m3", 3));

    expect((await schedule.claimDue("t3", 60, 200))?.chatId).toBe("early");
    expect((await schedule.claimDue("t3", 60, 200))?.chatId).toBe("late");
    expect(await schedule.claimDue("t3", 60, 200)).toBeUndefined();
  });
});

describe.each(adapters)("end of a claim: %s", (_name, open, test) => {
  test("removes the schedule of a completed chat, and starts clean on the next message", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t4", "c", human("m1", 7), 100);
    const claim = await schedule.claimDue("t4", 100, 200);
    if (claim === undefined) throw new Error("not claimed");
    await schedule.complete(claim);

    expect(await schedule.claimDue("t4", 1_000, 2_000)).toBeUndefined();
    await chats.appendHumanIfAbsent("t4", "c", human("m2", 900), 1_000);
    expect(await schedule.claimDue("t4", 1_000, 2_000)).toMatchObject({
      attempts: 1,
      pendingSince: 900,
    });
  });

  test("keeps the schedule when a message arrives while the chat is held", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t5", "c", human("m1", 7), 100);
    const claim = await schedule.claimDue("t5", 100, 500);
    if (claim === undefined) throw new Error("not claimed");
    await chats.appendHumanIfAbsent("t5", "c", human("m2", 8), 120);

    expect(await schedule.claimDue("t5", 130, 500)).toBeUndefined();
    await schedule.complete(claim);
    expect(await schedule.claimDue("t5", 130, 500)).toMatchObject({ replyAt: 120, attempts: 1 });
  });

  test("counts attempts across retries and expired claims", async () => {
    const { chats, schedule } = open();
    await chats.appendHumanIfAbsent("t6", "c", human("m1", 7), 100);
    const first = await schedule.claimDue("t6", 100, 200);
    if (first === undefined) throw new Error("not claimed");
    await schedule.retry(first, 160);

    expect(await schedule.claimDue("t6", 159, 300)).toBeUndefined();
    expect(await schedule.claimDue("t6", 160, 300)).toMatchObject({ attempts: 2 });
    expect(await schedule.claimDue("t6", 300, 400)).toMatchObject({ attempts: 3 });

    // The first worker lost the chat: it can no longer change the schedule.
    await schedule.complete(first);
    await schedule.retry(first, 0);
    expect(await schedule.claimDue("t6", 399, 500)).toBeUndefined();
    expect(await schedule.claimDue("t6", 400, 500)).toMatchObject({ replyAt: 160, attempts: 4 });
  });
});
