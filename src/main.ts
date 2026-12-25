import Anthropic from "@anthropic-ai/sdk";
import { SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { AnthropicInference, AnthropicSummarizer } from "./infra/anthropic-inference.ts";
import { AwsSqsQueueClient } from "./infra/aws-sqs-queue-client.ts";
import { positiveIntegerEnv, requireEnv } from "./infra/env.ts";
import { createFileLogSink } from "./infra/file-log.ts";
import { FakeWhatsappSender } from "./infra/fake-whatsapp-sender.ts";
import { ReplyLoop } from "./infra/reply-loop.ts";
import { SqsPoller } from "./infra/sqs-poller.ts";
import { createHarness } from "./index.ts";
import { MongoChatHistoryRepository } from "./repositories/mongo-chat-history-repository.ts";
import { MongoChatUsageRepository } from "./repositories/mongo-chat-usage-repository.ts";
import { MongoReplyScheduleRepository } from "./repositories/mongo-reply-schedule-repository.ts";
import { LoggingMessageHandler } from "./infra/logging-message-handler.ts";
import { TenantBoundHandler } from "./infra/tenant-bound-handler.ts";
import { MongoTenantRepository } from "./repositories/mongo-tenant-repository.ts";
import { MongoUsageRepository } from "./repositories/mongo-usage-repository.ts";
import { parseTenant } from "./dtos/tenant.dto.ts";

const MAX_OUTPUT_TOKENS = 1024;
const SUMMARY_MAX_TOKENS = 1024;
/** Quiet time after the last message of a chat before it is answered (D71). */
const DEFAULT_DEBOUNCE_SECONDS = 10;
/** Wait between two looks for due chats. */
const REPLY_IDLE_MS = 1000;
/**
 * Limits of each Anthropic call. An attempt makes at most two (reply and summary), so it ends within
 * about two minutes, plus any wait the API asks for. `lockMs` must stay above that (D48).
 */
const ANTHROPIC_LIMITS = { timeout: 30_000, maxRetries: 1 };
const RETRY_POLICY = { lockMs: 300_000, retryMs: 60_000, maxAttempts: 5 };

// Set by the owner (D72, D73). Each one has an environment variable.
/** Daily quota of a tenant, in input tokens of Haiku 5.5: about R$1.67, or R$50 a month. */
const DEFAULT_QUOTA_TOKENS_PER_DAY = 2_900_000;
/** Most of the daily quota that one chat can use, in percent. */
const DEFAULT_QUOTA_CHAT_PERCENT = 20;
/** Size of a chat's older entries above which they are summarized. */
const DEFAULT_COMPACTION_THRESHOLD_BYTES = 40_000;
/**
 * Most bytes of a prompt. A token has at least about one byte, so this keeps every prompt under the
 * 100,000 tokens above which Haiku 5.5 costs five times more.
 */
const DEFAULT_PROMPT_MAX_BYTES = 90_000;

const limitTokens = positiveIntegerEnv(
  Bun.env,
  "QUOTA_TOKENS_PER_DAY",
  DEFAULT_QUOTA_TOKENS_PER_DAY,
);
const chatPercent = positiveIntegerEnv(Bun.env, "QUOTA_CHAT_PERCENT", DEFAULT_QUOTA_CHAT_PERCENT);
const compactionThresholdBytes = positiveIntegerEnv(
  Bun.env,
  "COMPACTION_THRESHOLD_BYTES",
  DEFAULT_COMPACTION_THRESHOLD_BYTES,
);
const promptMaxBytes = positiveIntegerEnv(Bun.env, "PROMPT_MAX_BYTES", DEFAULT_PROMPT_MAX_BYTES);
if (compactionThresholdBytes >= promptMaxBytes) {
  // Chats would be cut before they are ever summarized, and lose their oldest messages.
  throw new Error("COMPACTION_THRESHOLD_BYTES must be below PROMPT_MAX_BYTES");
}

const log = createFileLogSink(Bun.env.WHATSAPP_LOG_FILE ?? "logs/whatsapp-outbox.log");

const mongo = new MongoClient(requireEnv(Bun.env, "MONGO_URI"));
await mongo.connect();
const repository = new MongoChatHistoryRepository(mongo.db().collection("chats"));
await repository.ensureIndexes();
const schedule = new MongoReplyScheduleRepository(mongo.db().collection("chats"));
await schedule.ensureIndexes();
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
const anthropic = new Anthropic({
  apiKey: requireEnv(Bun.env, "ANTHROPIC_API_KEY"),
  ...ANTHROPIC_LIMITS,
});
const model = Bun.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5";
const harness = createHarness({
  repository,
  schedule,
  debounceMs:
    positiveIntegerEnv(Bun.env, "REPLY_DEBOUNCE_SECONDS", DEFAULT_DEBOUNCE_SECONDS) * 1000,
  retryPolicy: RETRY_POLICY,
  onReplyFailure: ({ error, ...failure }) =>
    log.write({ event: "reply-failed", ...failure, message: messageOf(error) }),
  tenants: tenantRepository,
  usage,
  chatUsage: new MongoChatUsageRepository(mongo.db().collection("chats")),
  quota: { limitTokens, chatLimitTokens: Math.floor((limitTokens * chatPercent) / 100) },
  inference: new AnthropicInference(anthropic.messages, { model, maxTokens: MAX_OUTPUT_TOKENS }),
  sender: new FakeWhatsappSender(log),
  summarizer: new AnthropicSummarizer(anthropic.messages, { model, maxTokens: SUMMARY_MAX_TOKENS }),
  compactionThresholdBytes,
  forcedCut: {
    maxBytes: promptMaxBytes,
    onCut: ({ tenantId, chatId }, dropped) => {
      void log.write({ event: "forced-cut", tenantId, chatId, dropped });
    },
  },
});

const queueClient = new AwsSqsQueueClient(
  new SQSClient({ endpoint: Bun.env.SQS_ENDPOINT, region: Bun.env.AWS_REGION ?? "us-east-1" }),
);
const onError = (error: unknown, queueUrl: string): Promise<void> =>
  log.write({ event: "error", queueUrl, message: messageOf(error) });
const replyLoop = new ReplyLoop({
  replier: harness.replier,
  onError: (error, tenantId) => log.write({ event: "error", tenantId, message: messageOf(error) }),
  idle: () => Bun.sleep(REPLY_IDLE_MS),
});

let running = true;
process.on("SIGINT", () => {
  running = false;
});

await log.write({ event: "startup", queues });
await Promise.all(
  queues.flatMap(({ tenantId, queueUrl }) => [
    replyLoop.run(tenantId, () => running),
    new SqsPoller({
      client: queueClient,
      controller: new TenantBoundHandler(
        tenantId,
        new LoggingMessageHandler(harness.controller, repository, log),
      ),
      onError,
    }).run(queueUrl, () => running),
  ]),
);
await mongo.close();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
