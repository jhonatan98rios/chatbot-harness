import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { type QueueResolver, seedDevTenant } from "./infra/dev-tenant-seed.ts";
import { requireEnv } from "./infra/env.ts";

/** Development CLI: `bun run seed:dev`. Requires MONGO_URI, SQS_ENDPOINT and AWS_REGION. */
const DEFAULT_QUEUE_NAME = "harness-client-a.fifo";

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

const mongo = new MongoClient(requireEnv(Bun.env, "MONGO_URI"));
await mongo.connect();
try {
  await seedDevTenant(
    mongo.db().collection("tenants"),
    sqsResolver(
      new SQSClient({
        endpoint: requireEnv(Bun.env, "SQS_ENDPOINT"),
        region: requireEnv(Bun.env, "AWS_REGION"),
      }),
    ),
    Bun.env.DEV_QUEUE_NAME ?? DEFAULT_QUEUE_NAME,
    Date.now(),
  );
  process.stdout.write("dev tenant seeded\n");
} finally {
  await mongo.close();
}
