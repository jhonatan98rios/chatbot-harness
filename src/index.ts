import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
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
  /** Token quota per tenant and period. Values come from configuration (D12). */
  readonly quota: { readonly limitTokens: number; readonly reserveOutputTokens: number };
  /** Model used to summarize chats during compaction. Not charged to quota (D63). */
  readonly summarizer: Summarizer;
  /** Chat size in bytes above which compaction runs (D35). Configuration; the owner sets it. */
  readonly compactionThresholdBytes: number;
  /** Hard cap on backlog entries kept by compaction (D61). Optional. */
  readonly forcedCut?: ForcedCut;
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
    quota: { usage: ports.usage, ...ports.quota },
    compactor: new ChatCompactor(
      repository,
      ports.summarizer,
      ports.compactionThresholdBytes,
      ports.forcedCut,
    ),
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
