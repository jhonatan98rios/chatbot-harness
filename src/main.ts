import Anthropic from "@anthropic-ai/sdk";
import { SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { AnthropicInference, AnthropicSummarizer } from "./infra/anthropic-inference.ts";
import { AwsSqsQueueClient } from "./infra/aws-sqs-queue-client.ts";
import { positiveIntegerEnv, requireEnv } from "./infra/env.ts";
import { createFileLogSink } from "./infra/file-log.ts";
import { FakeWhatsappSender } from "./infra/fake-whatsapp-sender.ts";
import { SqsPoller } from "./infra/sqs-poller.ts";
import { createHarness } from "./index.ts";
import { MongoChatHistoryRepository } from "./repositories/mongo-chat-history-repository.ts";
import { LoggingMessageHandler } from "./infra/logging-message-handler.ts";
import { TenantBoundHandler } from "./infra/tenant-bound-handler.ts";
import { MongoTenantRepository } from "./repositories/mongo-tenant-repository.ts";
import { MongoUsageRepository } from "./repositories/mongo-usage-repository.ts";
import { parseTenant } from "./dtos/tenant.dto.ts";

const MAX_OUTPUT_TOKENS = 1024;
const SUMMARY_MAX_TOKENS = 1024;

// Placeholders until the owner sets the real values. Each one has an environment variable.
/** Token quota per tenant and period (D12). */
const PLACEHOLDER_QUOTA_TOKENS = 1_000_000;
/** Chat size above which compaction runs (D35). */
const PLACEHOLDER_COMPACTION_THRESHOLD_BYTES = 200_000;
/** Messages kept by the forced cut (D61). */
const PLACEHOLDER_COMPACTION_MAX_ENTRIES = 500;

const log = createFileLogSink(Bun.env.WHATSAPP_LOG_FILE ?? "logs/whatsapp-outbox.log");

const mongo = new MongoClient(requireEnv(Bun.env, "MONGO_URI"));
await mongo.connect();
const repository = new MongoChatHistoryRepository(mongo.db().collection("chats"));
await repository.ensureIndexes();
const tenantRepository = new MongoTenantRepository(mongo.db().collection("tenants"), parseTenant);
const tenants = await tenantRepository.listActiveWithQueue();
const queues = tenants.flatMap((tenant) =>
  tenant.queueUrl === undefined ? [] : [{ tenantId: tenant.tenantId, queueUrl: tenant.queueUrl }],
);
if (queues.length === 0) {
  throw new Error("no active tenant with a queue in the tenants collection");
}
const usage = new MongoUsageRepository(mongo.db().collection("usage"));
await usage.ensureIndexes();
const anthropic = new Anthropic({ apiKey: requireEnv(Bun.env, "ANTHROPIC_API_KEY") });
const model = Bun.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5";
const harness = createHarness({
  repository,
  tenants: tenantRepository,
  usage,
  quota: {
    limitTokens: positiveIntegerEnv(Bun.env, "QUOTA_TOKENS_PER_PERIOD", PLACEHOLDER_QUOTA_TOKENS),
    reserveOutputTokens: MAX_OUTPUT_TOKENS,
  },
  inference: new AnthropicInference(anthropic.messages, { model, maxTokens: MAX_OUTPUT_TOKENS }),
  sender: new FakeWhatsappSender(log),
  summarizer: new AnthropicSummarizer(anthropic.messages, { model, maxTokens: SUMMARY_MAX_TOKENS }),
  compactionThresholdBytes: positiveIntegerEnv(
    Bun.env,
    "COMPACTION_THRESHOLD_BYTES",
    PLACEHOLDER_COMPACTION_THRESHOLD_BYTES,
  ),
  forcedCut: {
    maxEntries: positiveIntegerEnv(
      Bun.env,
      "COMPACTION_MAX_ENTRIES",
      PLACEHOLDER_COMPACTION_MAX_ENTRIES,
    ),
    onCut: (tenantId, chatId, dropped) => {
      void log.write({ event: "forced-cut", tenantId, chatId, dropped });
    },
  },
});

const queueClient = new AwsSqsQueueClient(
  new SQSClient({ endpoint: Bun.env.SQS_ENDPOINT, region: Bun.env.AWS_REGION ?? "us-east-1" }),
);
const onError = (error: unknown, queueUrl: string): Promise<void> =>
  log.write({
    event: "error",
    queueUrl,
    message: error instanceof Error ? error.message : String(error),
  });

let running = true;
process.on("SIGINT", () => {
  running = false;
});

await log.write({ event: "startup", queues });
await Promise.all(
  queues.map(({ tenantId, queueUrl }) =>
    new SqsPoller({
      client: queueClient,
      controller: new TenantBoundHandler(
        tenantId,
        new LoggingMessageHandler(harness.controller, repository, log),
      ),
      onError,
    }).run(queueUrl, () => running),
  ),
);
await mongo.close();
