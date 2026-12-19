import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
import type { TenantRepository } from "./repositories/tenant-repository.ts";
import type { UsageRepository } from "./repositories/usage-repository.ts";
import {
  ChatMessageService,
  type Inference,
  type ReplySender,
} from "./services/chat-message-service.ts";
import { type InboundService, TenantGatedService } from "./services/tenant-gated-service.ts";

export const HARNESS_NAME = "bun-harness";

/** Adapters supplied by the composition root: storage, inference, and the outbound channel. */
export interface HarnessPorts {
  readonly repository: ChatHistoryRepository;
  readonly tenants: TenantRepository;
  readonly usage: UsageRepository;
  /** Token quota per tenant and period. Values come from configuration (D12). */
  readonly quota: { readonly limitTokens: number; readonly reserveOutputTokens: number };
  readonly inference: Inference;
  readonly sender: ReplySender;
  /** Epoch milliseconds. Injected so tests do not depend on the real clock. */
  readonly now?: () => number;
}

export interface Harness {
  readonly controller: SqsMessageController;
  readonly service: InboundService;
}

/**
 * Composition root. Builds the service and the controller from their ports.
 * Does not start anything: the entrypoint (`src/main.ts`) starts the SQS pollers.
 */
export function createHarness(ports: HarnessPorts): Harness {
  const service = new TenantGatedService(
    ports.tenants,
    ports.repository,
    new ChatMessageService({
      repository: ports.repository,
      inference: ports.inference,
      sender: ports.sender,
      now: ports.now ?? Date.now,
      quota: {
        usage: ports.usage,
        limitTokens: ports.quota.limitTokens,
        reserveOutputTokens: ports.quota.reserveOutputTokens,
      },
    }),
  );
  return { service, controller: new SqsMessageController(service) };
}
