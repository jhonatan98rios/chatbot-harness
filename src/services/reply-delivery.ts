import type { AssistantEntry } from "../domain/chat-entry.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { Acknowledge, HandleOutcome } from "./inbound-service.ts";

export interface OutboundReply {
  readonly tenantId: string;
  readonly chatId: string;
  readonly replyTo: string;
  readonly text: string;
}

/** Port for the outbound channel (WhatsApp). Resolves only when the send is accepted. */
export interface ReplySender {
  send(reply: OutboundReply): Promise<void>;
}

/** A reply already stored in its chat. */
export interface StoredReply {
  readonly tenantId: string;
  readonly chatId: string;
  readonly reply: AssistantEntry;
}

/**
 * Sends stored replies and moves their delivery state (D46). Every transition is conditional, so a
 * reply is never sent twice. Inference is never called here.
 */
export class ReplyDelivery {
  constructor(
    private readonly repository: Pick<ChatHistoryRepository, "moveDelivery">,
    private readonly sender: ReplySender,
  ) {}

  /** Resumes a stored reply from its delivery state. */
  async resume(stored: StoredReply, acknowledge: Acknowledge): Promise<HandleOutcome> {
    const { tenantId, chatId, reply } = stored;
    if (reply.delivery === "pending") {
      return this.send(stored, acknowledge);
    }
    if (reply.delivery === "sending") {
      // Outcome unknown: the previous attempt may have reached WhatsApp. Never send again (D46).
      const ref = { tenantId, chatId, replyTo: reply.replyTo };
      await this.repository.moveDelivery(ref, "sending", "unconfirmed");
      await acknowledge();
      return "unconfirmed";
    }
    await acknowledge();
    return "already-answered";
  }

  /** Sends a `pending` reply and acknowledges the message once it is sent. */
  async send(
    { tenantId, chatId, reply }: StoredReply,
    acknowledge: Acknowledge,
  ): Promise<HandleOutcome> {
    const ref = { tenantId, chatId, replyTo: reply.replyTo };
    const claimed = await this.repository.moveDelivery(ref, "pending", "sending");
    if (!claimed) {
      return "in-progress";
    }
    // If send rejects, the state stays `sending` and the message is not acknowledged.
    await this.sender.send({ ...ref, text: reply.text });
    await this.repository.moveDelivery(ref, "sending", "sent");
    await acknowledge();
    return "answered";
  }
}
