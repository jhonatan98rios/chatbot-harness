import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { type QueueResolver, seedDevTenant } from "./infra/dev-tenant-seed.ts";

/** Development CLI: `bun run seed:dev`. Requires MONGO_URI, SQS_ENDPOINT and AWS_REGION. */
const DEFAULT_QUEUE_NAME = "harness-client-a.fifo";

function requireEnv(name: string): string {
  const value = Bun.env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing environment variable ${name}`);
  }
  return value;
}

function sqsResolver(sqs: SQSClient): QueueResolver {
  return {
    async resolve(queueName) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));
      if (QueueUrl === undefined) throw new Error(`queue ${queueName} has no URL`);
      const { Attributes } = await sqs.send(
        new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["QueueArn"] }),
      );
      const queueArn = Attributes?.QueueArn;
      if (queueArn === undefined) throw new Error(`queue ${queueName} has no ARN`);
      return { queueUrl: QueueUrl, queueArn };
    },
  };
}

const mongo = new MongoClient(requireEnv("MONGO_URI"));
await mongo.connect();
try {
  await seedDevTenant(
    mongo.db().collection("tenants"),
    sqsResolver(
      new SQSClient({ endpoint: requireEnv("SQS_ENDPOINT"), region: requireEnv("AWS_REGION") }),
    ),
    Bun.env.DEV_QUEUE_NAME ?? DEFAULT_QUEUE_NAME,
    Date.now(),
  );
  process.stdout.write("dev tenant seeded\n");
} finally {
  await mongo.close();
}
