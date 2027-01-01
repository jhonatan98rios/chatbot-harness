import type { Usage } from "../../src/domain/quota.ts";
import type { Tenant } from "../../src/domain/tenant.ts";
import { createHarness, type Harness } from "../../src/index.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import type { ReplyFailure } from "../../src/services/due-chat-replier.ts";
import { FakeInference } from "./fake-inference.ts";
import { FakeSummarizer } from "./fake-summarizer.ts";
import { InMemoryTenantRepository } from "./in-memory-tenant-repository.ts";
import { InMemoryUsageRepository } from "./in-memory-usage-repository.ts";
import { everyWindow } from "./quota-limits.ts";
import { RecordingErrorEvents } from "./recording-error-events.ts";
import { RecordingReplySender } from "./recording-reply-sender.ts";

export const DEBOUNCE_MS = 10_000;
export const RETRY_POLICY = { lockMs: 300_000, retryMs: 60_000, maxAttempts: 5 };

export function tenantOf(tenantId: string, overrides: Partial<Tenant> = {}): Tenant {
  return {
    tenantId,
    slug: tenantId,
    status: "active",
    billingStatus: "active",
    systemPrompt: "prompt",
    systemPromptVersion: 1,
    queueUrl: `https://q/${tenantId}`,
    updatedAt: 1,
    ...overrides,
  };
}

/** The whole harness over in-memory storage and a clock the test moves. */
export class HarnessWorld {
  readonly repository = new InMemoryChatHistoryRepository();
  readonly usage = new InMemoryUsageRepository();
  readonly sender = new RecordingReplySender();
  readonly summarizer = new FakeSummarizer();
  readonly failures: ReplyFailure[] = [];
  readonly errors = new RecordingErrorEvents();
  now = 1_700_000_000_000;

  constructor(
    readonly tenants: Tenant[],
    readonly inference = new FakeInference("answer"),
  ) {}

  /** A harness over the shared state. Another call is another process, or a restart. */
  harness(limits: Partial<Usage> = {}, chatLimits: Partial<Usage> = {}): Harness {
    return createHarness({
      repository: this.repository,
      schedule: this.repository,
      tenants: new InMemoryTenantRepository(this.tenants),
      usage: this.usage,
      quota: { limits: everyWindow(limits), chatLimits: everyWindow(chatLimits) },
      summarizer: this.summarizer,
      compactionThresholdBytes: 1_000_000,
      forcedCut: { maxBytes: 2_000_000, onCut: () => undefined },
      inference: this.inference,
      sender: this.sender,
      errors: this.errors.reporter,
      debounceMs: DEBOUNCE_MS,
      retryPolicy: RETRY_POLICY,
      onReplyFailure: (failure) => {
        this.failures.push(failure);
        return Promise.resolve();
      },
      now: () => this.now,
    });
  }

  /** SQS body of a message sent now. */
  body(tenantId: string, chatId: string, messageId: string): string {
    const timestamp = Math.floor(this.now / 1000);
    return JSON.stringify({ tenantId, chatId, messageId, timestamp, text: `hi ${messageId}` });
  }

  /** Delivers a message through the controller. Resolves with its status. */
  async receive(harness: Harness, tenantId: string, chatId: string, id: string): Promise<string> {
    const body = this.body(tenantId, chatId, id);
    return (await harness.controller.handle(body, () => Promise.resolve())).status;
  }
}
