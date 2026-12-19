import { gateFor } from "../domain/tenant-gate.ts";
import { toHumanEntry } from "../domain/chat-entry.ts";
import type { InboundMessage } from "../domain/inbound-message.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { TenantRepository } from "../repositories/tenant-repository.ts";
import type { Acknowledge, HandleOutcome } from "./chat-message-service.ts";

/** Anything that handles one inbound message. ChatMessageService satisfies it. */
export interface InboundService {
  handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome>;
}

/**
 * Gateway that runs before the message service (tenants.md §6, D59).
 * Decides from the tenant's status and billing state whether to discard, store only, or process.
 * Storing is an atomic append (D42). The message is acknowledged only after the append.
 */
export class TenantGatedService implements InboundService {
  constructor(
    private readonly tenants: TenantRepository,
    private readonly repository: Pick<ChatHistoryRepository, "appendHumanIfAbsent">,
    private readonly inner: InboundService,
  ) {}

  async handle(message: InboundMessage, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const decision = gateFor(await this.tenants.findById(message.tenantId));
    if (decision === "discard") {
      await acknowledge();
      return "discarded";
    }
    if (decision === "store-only") {
      const entry = toHumanEntry(message);
      await this.repository.appendHumanIfAbsent(message.tenantId, message.chatId, entry);
      await acknowledge();
      return "stored";
    }
    return this.inner.handle(message, acknowledge);
  }
}
