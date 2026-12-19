import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
import { ChatMessageService, type ThreadDispatcher } from "./services/chat-message-service.ts";

export const HARNESS_NAME = "bun-harness";

/** Adapters supplied by the composition root: storage and inference/reply. */
export interface HarnessPorts {
  readonly repository: ChatHistoryRepository;
  readonly dispatcher: ThreadDispatcher;
}

export interface Harness {
  readonly controller: SqsMessageController;
  readonly service: ChatMessageService;
}

/**
 * Composition root. Builds the service and the controller from their ports.
 * Does not start anything: the SQS poller is not written yet (docs/architecture.md, section 3a).
 */
export function createHarness(ports: HarnessPorts): Harness {
  const service = new ChatMessageService(ports.repository, ports.dispatcher);
  return { service, controller: new SqsMessageController(service) };
}
