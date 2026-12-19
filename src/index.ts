import { SqsMessageController } from "./controllers/sqs-message-controller.ts";
import type { ChatHistoryRepository } from "./repositories/chat-history-repository.ts";
import { ChatMessageService, type ThreadDispatcher } from "./services/chat-message-service.ts";

export const HARNESS_NAME = "bun-harness";

/** Quiet period per chat before its thread is dispatched (decisions.md, D23). */
const DEBOUNCE_MS = 10_000;
/** Unanswered messages per chat that dispatch at once (decisions.md, D23). */
const MAX_UNANSWERED = 10;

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
  const service = new ChatMessageService(ports.repository, ports.dispatcher, {
    debounceMs: DEBOUNCE_MS,
    maxUnanswered: MAX_UNANSWERED,
  });
  return { service, controller: new SqsMessageController(service) };
}
