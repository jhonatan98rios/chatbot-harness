import { gateFor } from "../domain/tenant-gate.ts";
import { toHumanEntry } from "../domain/chat-entry.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { TenantRepository } from "../repositories/tenant-repository.ts";
import type { Acknowledge, HandleOutcome, InboundService } from "./inbound-service.ts";

/** Ports and settings of the intake. */
export interface MessageIntakeDeps {
  readonly tenants: TenantRepository;
  readonly repository: Pick<ChatHistoryRepository, "appendHumanIfAbsent">;
  readonly now: () => number;
  /** Quiet time after the last message of a chat before it is answered. */
  readonly debounceMs: number;
}

/**
 * Takes one message from the queue into MongoDB (D25, D71). It never answers.
 *
 * The tenant's status and billing state decide whether to discard the message, only store it, or
 * store it and schedule the chat's reply (tenants.md §6, D59). Storing and scheduling are one atomic
 * append (D42), and each new message postpones the reply. The message is acknowledged only after
 * the append. A redelivered message changes nothing.
 */
export class MessageIntakeService implements InboundService {
  constructor(private readonly deps: MessageIntakeDeps) {}

  async handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const { tenantId, chatId } = message;
    const decision = gateFor(await this.deps.tenants.findById(tenantId));
    if (decision === "discard") {
      await acknowledge();
      return "discarded";
    }
    const answer = decision === "process";
    const replyAt = answer ? this.deps.now() + this.deps.debounceMs : undefined;
    const entry = toHumanEntry(message);
    await this.deps.repository.appendHumanIfAbsent(tenantId, chatId, entry, replyAt);
    await acknowledge();
    return answer ? "scheduled" : "stored-no-billing";
  }
}
