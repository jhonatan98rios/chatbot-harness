import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Collection, type Db, MongoClient } from "mongodb";
import { parseTenant } from "../../src/dtos/tenant.dto.ts";
import { MongoTenantRepository } from "../../src/repositories/mongo-tenant-repository.ts";
import { dropTestDatabase, testDatabaseName } from "../support/test-database.ts";

// Runs only when MONGO_URI is set. Uses its own database, dropped at the end.
const uri = Bun.env.MONGO_URI;
const describeMongo = describe.skipIf(uri === undefined);

const doc = {
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  billingStatus: "active",
  updatedAt: new Date(1),
  queueArn: "arn:aws:sqs:us-east-1:000000000000:harness-client-a.fifo",
};

let client: MongoClient | undefined;
let testDb: Db | undefined;
let repository: MongoTenantRepository;
let tenants: Collection | undefined;

beforeAll(async () => {
  if (uri === undefined) return;
  client = new MongoClient(uri);
  await client.connect();
  testDb = client.db(testDatabaseName());
  const collection = testDb.collection("tenants");
  tenants = collection;
  await collection.insertMany([
    {
      ...doc,
      tenantId: "tenant-a",
      slug: "client-a",
      status: "active",
      queueUrl: "https://localstack.example.test/q/a.fifo",
    },
    {
      ...doc,
      tenantId: "tenant-b",
      slug: "client-b",
      status: "suspended",
      queueUrl: "https://localstack.example.test/q/b.fifo",
    },
    { ...doc, tenantId: "tenant-c", slug: "client-c", status: "active" },
  ]);
  repository = new MongoTenantRepository(collection, parseTenant);
});

afterAll(async () => {
  if (testDb !== undefined) await dropTestDatabase(testDb);
  await client?.close();
});

describeMongo("MongoTenantRepository", () => {
  it("finds one tenant by id and returns null for an unknown id", async () => {
    expect((await repository.findById("tenant-a"))?.slug).toBe("client-a");
    expect(await repository.findById("missing")).toBeNull();
  });

  it("lists only active tenants with a queue", async () => {
    const listed = await repository.listActiveWithQueue();
    expect(listed.map((tenant) => tenant.tenantId)).toEqual(["tenant-a"]);
  });

  it("throws when a stored document is invalid", async () => {
    if (tenants === undefined) throw new Error("tenants collection not initialised");
    await tenants.insertOne({ tenantId: "tenant-bad", slug: "Bad Slug" });
    const error = await repository.findById("tenant-bad").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("invalid tenant document");
  });
});
