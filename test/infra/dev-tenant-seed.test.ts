import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Db, MongoClient } from "mongodb";
import {
  DEV_TENANT_ID,
  type QueueResolver,
  seedDevTenant,
} from "../../src/infra/dev-tenant-seed.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// Runs only when MONGO_URI is set. Uses its own database, dropped at the end.
const uri = Bun.env.MONGO_URI;
const describeMongo = describe.skipIf(uri === undefined);

const resolver = (queueUrl: string): QueueResolver => ({
  resolve: () => Promise.resolve({ queueUrl, queueArn: `arn:${queueUrl}` }),
});

let client: MongoClient | undefined;
let testDb: Db | undefined;

beforeAll(async () => {
  if (uri === undefined) return;
  client = new MongoClient(uri);
  await client.connect();
  testDb = client.db(testDatabaseName());
});

afterAll(async () => {
  if (testDb !== undefined) await dropTestDatabase(testDb);
  await client?.close();
});

describeMongo("seedDevTenant", () => {
  it("creates one active dev tenant that points at the queue", async () => {
    const tenants = testDb?.collection("tenants-create");
    if (tenants === undefined) throw new Error("db not initialised");
    await seedDevTenant(tenants, resolver("https://q/a"), "harness-client-a.fifo", 1000);
    const docs = await tenants.find({ tenantId: DEV_TENANT_ID }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      status: "active",
      billingStatus: "active",
      queueUrl: "https://q/a",
      queueArn: "arn:https://q/a",
    });
  });

  it("is idempotent: a second run updates the same document", async () => {
    const tenants = testDb?.collection("tenants-idempotent");
    if (tenants === undefined) throw new Error("db not initialised");
    await seedDevTenant(tenants, resolver("https://q/old"), "harness-client-a.fifo", 1000);
    await seedDevTenant(tenants, resolver("https://q/new"), "harness-client-a.fifo", 2000);
    const docs = await tenants.find({ tenantId: DEV_TENANT_ID }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.queueUrl).toBe("https://q/new");
  });
});
