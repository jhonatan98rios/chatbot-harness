import Anthropic from "@anthropic-ai/sdk";
import { SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { AnthropicInference } from "./infra/anthropic-inference.ts";
import { AwsSqsQueueClient } from "./infra/aws-sqs-queue-client.ts";
import { createFileLogSink } from "./infra/file-log.ts";
import { parseQueueUrls } from "./infra/queue-urls.ts";
import { FakeWhatsappSender } from "./infra/fake-whatsapp-sender.ts";
import { SqsPoller } from "./infra/sqs-poller.ts";
import { createHarness } from "./index.ts";
import { MongoChatHistoryRepository } from "./repositories/mongo-chat-history-repository.ts";
import { LoggingMessageHandler } from "./infra/logging-message-handler.ts";

const MAX_OUTPUT_TOKENS = 1024;

function requireEnv(name: string): string {
  const value = Bun.env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing environment variable ${name}`);
  }
  return value;
}

const queueUrls = parseQueueUrls(Bun.env.SQS_QUEUE_URLS ?? "");
if (queueUrls.length === 0) {
  throw new Error("SQS_QUEUE_URLS lists no queue");
}
const log = createFileLogSink(Bun.env.WHATSAPP_LOG_FILE ?? "logs/whatsapp-outbox.log");

const mongo = new MongoClient(requireEnv("MONGO_URI"));
await mongo.connect();
const repository = new MongoChatHistoryRepository(mongo.db().collection("chats"));
await repository.ensureIndexes();
const harness = createHarness({
  repository,
  inference: new AnthropicInference(
    new Anthropic({ apiKey: requireEnv("ANTHROPIC_API_KEY") }).messages,
    { model: Bun.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5", maxTokens: MAX_OUTPUT_TOKENS },
  ),
  sender: new FakeWhatsappSender(log),
});

const poller = new SqsPoller({
  client: new AwsSqsQueueClient(
    new SQSClient({ endpoint: Bun.env.SQS_ENDPOINT, region: Bun.env.AWS_REGION ?? "us-east-1" }),
  ),
  controller: new LoggingMessageHandler(harness.controller, repository, log),
  onError: (error, queueUrl) =>
    log.write({
      event: "error",
      queueUrl,
      message: error instanceof Error ? error.message : String(error),
    }),
});

let running = true;
process.on("SIGINT", () => {
  running = false;
});

await log.write({ event: "startup", queues: queueUrls });
await Promise.all(queueUrls.map((url) => poller.run(url, () => running)));
await mongo.close();
