import type { AssistantEntry } from "../domain/chat-entry.ts";
import type { ChatHistoryRepository } from "../repositories/chat-history-repository.ts";
import type { ErrorReporter } from "./error-reporter.ts";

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
    private readonly errors: ErrorReporter,
  ) {}

  /**
   * Finishes a reply left by an attempt that did not end. False when another worker has it.
   * A reply in a final state is left as it is.
   */
  async resume(stored: StoredReply): Promise<boolean> {
    const { tenantId, chatId, reply } = stored;
    if (reply.delivery === "pending") {
      return this.send(stored);
    }
    if (reply.delivery === "sending") {
      // Outcome unknown: the previous attempt may have reached WhatsApp. Never send again (D46).
      const ref = { tenantId, chatId, replyTo: reply.replyTo };
      if (await this.repository.moveDelivery(ref, "sending", "unconfirmed")) {
        await this.errors.report({ tenantId, chatId, code: "reply_unconfirmed" });
      }
    }
    return true;
  }

  /** Sends a `pending` reply. False, with nothing sent, when another worker claimed it first. */
  async send({ tenantId, chatId, reply }: StoredReply): Promise<boolean> {
    const ref = { tenantId, chatId, replyTo: reply.replyTo };
    if (!(await this.repository.moveDelivery(ref, "pending", "sending"))) {
      return false;
    }
    // If send rejects, the state stays `sending` and the next attempt marks it `unconfirmed`.
    await this.sender.send({ ...ref, text: reply.text });
    await this.repository.moveDelivery(ref, "sending", "sent");
    return true;
  }
}
