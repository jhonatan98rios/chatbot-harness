import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
import type { TenantRepository } from "./repositories/tenant-repository.ts";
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
    new ChatMessageService(ports.repository, ports.inference, ports.sender, ports.now ?? Date.now),
  );
  return { service, controller: new SqsMessageController(service) };
}
