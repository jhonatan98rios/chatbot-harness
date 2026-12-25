import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
import type { ChatUsageRepository } from "./repositories/chat-usage-repository.ts";
import type { ReplyScheduleRepository } from "./repositories/reply-schedule-repository.ts";
import type { TenantRepository } from "./repositories/tenant-repository.ts";
import type { UsageRepository } from "./repositories/usage-repository.ts";
import { ChatReplyService, type Inference } from "./services/chat-reply-service.ts";
import {
  DueChatReplier,
  type ReplyFailure,
  type ReplyRetryPolicy,
} from "./services/due-chat-replier.ts";
import { MessageIntakeService } from "./services/message-intake-service.ts";
import { QuotaGuard } from "./services/quota-guard.ts";
import type { ReplySender } from "./services/reply-delivery.ts";
import { ChatCompactor, type ForcedCut, type Summarizer } from "./services/chat-compactor.ts";

export const HARNESS_NAME = "bun-harness";

/** Adapters supplied by the composition root: storage, inference, and the outbound channel. */
export interface HarnessPorts {
  readonly repository: ChatHistoryRepository;
  /** Due replies, over the same chats as `repository` (D71). */
  readonly schedule: ReplyScheduleRepository;
  /** Quiet time after the last message of a chat before it is answered (D71). */
  readonly debounceMs: number;
  readonly retryPolicy: ReplyRetryPolicy;
  readonly onReplyFailure: (failure: ReplyFailure) => Promise<void>;
  readonly tenants: TenantRepository;
  readonly usage: UsageRepository;
  /** Quota used by each chat, over the same chats as `repository` (D72). */
  readonly chatUsage: ChatUsageRepository;
  /** Daily quota of a tenant, and the most one of its chats can use (D72). */
  readonly quota: { readonly limitTokens: number; readonly chatLimitTokens: number };
  /** Model used to summarize chats during compaction. Charged to the quota (D73). */
  readonly summarizer: Summarizer;
  /** Size in bytes of a chat's older entries above which they are summarized (D35). */
  readonly compactionThresholdBytes: number;
  /** Hard limit of a prompt. Must be above `compactionThresholdBytes` (D61, D73). */
  readonly forcedCut: ForcedCut;
  readonly inference: Inference;
  readonly sender: ReplySender;
  /** Epoch milliseconds. Injected so tests do not depend on the real clock. */
  readonly now?: () => number;
}

export interface Harness {
  readonly controller: SqsMessageController;
  /** Answers the chats whose debounce ended. */
  readonly replier: DueChatReplier;
}

/**
 * Composition root. Builds the two halves of the harness from their ports: the controller stores
 * inbound messages, and the replier answers the chats that are due.
 * Does not start anything: the entrypoint (`src/main.ts`) starts the SQS pollers and reply loops.
 */
export function createHarness(ports: HarnessPorts): Harness {
  const { repository, tenants, schedule } = ports;
  const now = ports.now ?? Date.now;
  const quota = new QuotaGuard({
    usage: ports.usage,
    chatUsage: ports.chatUsage,
    ...ports.quota,
  });
  const intake = new MessageIntakeService({
    tenants,
    repository,
    now,
    debounceMs: ports.debounceMs,
  });
  const replies = new ChatReplyService({
    repository,
    inference: ports.inference,
    sender: ports.sender,
    now,
    quota,
    compactor: new ChatCompactor({
      repository,
      summarizer: ports.summarizer,
      quota,
      thresholdBytes: ports.compactionThresholdBytes,
      forcedCut: ports.forcedCut,
    }),
  });
  const replier = new DueChatReplier({
    schedule,
    tenants,
    replies,
    now,
    policy: ports.retryPolicy,
    onFailure: ports.onReplyFailure,
  });
  return { controller: new SqsMessageController(intake), replier };
}
