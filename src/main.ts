import Anthropic from "@anthropic-ai/sdk";
import { SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { AnthropicInference, AnthropicSummarizer } from "./infra/anthropic-inference.ts";
import { AwsSqsQueueClient } from "./infra/aws-sqs-queue-client.ts";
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

/**
 * Token quota per tenant and period. The default is a placeholder until the owner sets the real
 * value (D12). Set QUOTA_TOKENS_PER_PERIOD to override it.
 */
const PLACEHOLDER_QUOTA_TOKENS = 1_000_000;

/**
 * Chat size above which compaction runs (D35). Placeholder until the owner sets it.
 * Set COMPACTION_THRESHOLD_BYTES to override it.
 */
const PLACEHOLDER_COMPACTION_THRESHOLD_BYTES = 200_000;

function compactionThresholdBytes(): number {
  const raw = Bun.env.COMPACTION_THRESHOLD_BYTES;
  if (raw === undefined || raw === "") return PLACEHOLDER_COMPACTION_THRESHOLD_BYTES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("COMPACTION_THRESHOLD_BYTES must be a positive integer");
  }
  return value;
}

/** Placeholder until the owner sets the real cap (D61). Override with COMPACTION_MAX_ENTRIES. */
const PLACEHOLDER_COMPACTION_MAX_ENTRIES = 500;

function compactionMaxEntries(): number {
  const raw = Bun.env.COMPACTION_MAX_ENTRIES;
  if (raw === undefined || raw === "") return PLACEHOLDER_COMPACTION_MAX_ENTRIES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("COMPACTION_MAX_ENTRIES must be a positive integer");
  }
  return value;
}

function quotaLimit(): number {
  const raw = Bun.env.QUOTA_TOKENS_PER_PERIOD;
  if (raw === undefined || raw === "") return PLACEHOLDER_QUOTA_TOKENS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("QUOTA_TOKENS_PER_PERIOD must be a positive integer");
  }
  return value;
}

function requireEnv(name: string): string {
  const value = Bun.env[name];
  if (value === undefined || value === "") {
    throw new Error(`missing environment variable ${name}`);
  }
  return value;
}

const log = createFileLogSink(Bun.env.WHATSAPP_LOG_FILE ?? "logs/whatsapp-outbox.log");

const mongo = new MongoClient(requireEnv("MONGO_URI"));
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
const harness = createHarness({
  repository,
  tenants: tenantRepository,
  usage,
  quota: { limitTokens: quotaLimit(), reserveOutputTokens: MAX_OUTPUT_TOKENS },
  inference: new AnthropicInference(
    new Anthropic({ apiKey: requireEnv("ANTHROPIC_API_KEY") }).messages,
    { model: Bun.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5", maxTokens: MAX_OUTPUT_TOKENS },
  ),
  sender: new FakeWhatsappSender(log),
  summarizer: new AnthropicSummarizer(
    new Anthropic({ apiKey: requireEnv("ANTHROPIC_API_KEY") }).messages,
    { model: Bun.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5", maxTokens: SUMMARY_MAX_TOKENS },
  ),
  compactionThresholdBytes: compactionThresholdBytes(),
  forcedCut: {
    maxEntries: compactionMaxEntries(),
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
