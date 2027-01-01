import Anthropic from "@anthropic-ai/sdk";
import { SQSClient } from "@aws-sdk/client-sqs";
import { MongoClient } from "mongodb";
import { AnthropicInference, AnthropicSummarizer } from "./infra/anthropic-inference.ts";
import { AwsSqsQueueClient } from "./infra/aws-sqs-queue-client.ts";
import { positiveIntegerEnv, requireEnv } from "./infra/env.ts";
import { quotaEnv } from "./infra/quota-env.ts";
import { bestEffort, createFileLogSink } from "./infra/file-log.ts";
import { FakeWhatsappSender } from "./infra/fake-whatsapp-sender.ts";
import { RejectionReporter } from "./infra/rejection-reporter.ts";
import { ReplyLoop } from "./infra/reply-loop.ts";
import { SqsPoller } from "./infra/sqs-poller.ts";
import { stopOnSignals } from "./infra/stop-signal.ts";
import { createHarness } from "./index.ts";
import { MongoChatHistoryRepository } from "./repositories/mongo-chat-history-repository.ts";
import { MongoErrorEventRepository } from "./repositories/mongo-error-event-repository.ts";
import { MongoReplyScheduleRepository } from "./repositories/mongo-reply-schedule-repository.ts";
import { LoggingMessageHandler } from "./infra/logging-message-handler.ts";
import { TenantBoundHandler } from "./infra/tenant-bound-handler.ts";
import { MongoTenantRepository } from "./repositories/mongo-tenant-repository.ts";
import { MongoUsageRepository } from "./repositories/mongo-usage-repository.ts";
import { ErrorReporter } from "./services/error-reporter.ts";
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

// Set by the owner (D73). Each one has an environment variable.
/** Size of a chat's older entries above which they are summarized. */
const DEFAULT_COMPACTION_THRESHOLD_BYTES = 40_000;
/**
 * Most bytes of a prompt. A token has at least about one byte, so this keeps every prompt under the
 * 100,000 tokens above which Haiku 5.5 costs five times more.
 */
const DEFAULT_PROMPT_MAX_BYTES = 90_000;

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

const logFile = createFileLogSink(Bun.env.WHATSAPP_LOG_FILE ?? "logs/whatsapp-outbox.log");
const log = bestEffort(logFile, (error) => {
  process.stderr.write(`log write failed: ${messageOf(error)}\n`);
});

const mongo = new MongoClient(requireEnv(Bun.env, "MONGO_URI"));
await mongo.connect();
const repository = new MongoChatHistoryRepository(mongo.db().collection("chats"));
await repository.ensureIndexes();
const schedule = new MongoReplyScheduleRepository(mongo.db().collection("chats"));
await schedule.ensureIndexes();
const errorEvents = new MongoErrorEventRepository(mongo.db().collection("error_events"));
await errorEvents.ensureIndexes();
const errors = new ErrorReporter(errorEvents, (error, event) =>
  log.write({ event: "error-event-not-recorded", ...event, message: messageOf(error) }),
);
const tenantRepository = new MongoTenantRepository(
  mongo.db().collection("tenants"),
  parseTenant,
  async (invalid) => {
    await log.write({ event: "invalid-tenant", ...invalid });
    const { tenantId } = invalid;
    if (typeof tenantId === "string") await errors.report({ tenantId, code: "invalid_tenant" });
  },
);
const tenants = await tenantRepository.listActiveWithQueue();
const queues = tenants.flatMap((tenant) =>
  tenant.queueUrl === undefined ? [] : [{ tenantId: tenant.tenantId, queueUrl: tenant.queueUrl }],
);
if (queues.length === 0) {
  throw new Error("no valid active tenant with a queue in the tenants collection");
}
const usage = new MongoUsageRepository({
  tenants: mongo.db().collection("tenant_usage"),
  chats: mongo.db().collection("chats"),
  history: mongo.db().collection("usage_history"),
});
await usage.ensureIndexes();
const quota = quotaEnv(Bun.env);
await Promise.all(
  queues.map(({ tenantId }) => usage.publishLimits(tenantId, quota.limits, quota.chatLimits)),
);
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
  quota,
  inference: new AnthropicInference(anthropic.messages, { model, maxTokens: MAX_OUTPUT_TOKENS }),
  sender: new FakeWhatsappSender(logFile),
  errors,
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

const stop = stopOnSignals(process);

await log.write({ event: "startup", queues });
await Promise.all(
  queues.flatMap(({ tenantId, queueUrl }) => [
    replyLoop.run(tenantId, stop.isRunning),
    new SqsPoller({
      client: queueClient,
      controller: new RejectionReporter(
        tenantId,
        new TenantBoundHandler(
          tenantId,
          new LoggingMessageHandler(harness.controller, repository, log),
        ),
        errors,
      ),
      onError,
      pause: stop.sleep,
    }).run(queueUrl, stop.isRunning),
  ]),
);
await mongo.close();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
