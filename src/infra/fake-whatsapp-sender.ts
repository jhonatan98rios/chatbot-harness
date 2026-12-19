import type { OutboundReply, ReplySender } from "../services/chat-message-service.ts";
import type { LogSink } from "./file-log.ts";

/**
 * Fake WhatsApp connector: "sends" the reply by writing it to the log sink.
 * Replace with the WhatsApp Cloud API adapter (D16, D49).
 */
export class FakeWhatsappSender implements ReplySender {
  constructor(private readonly log: LogSink) {}

  async send(reply: OutboundReply): Promise<void> {
    await this.log.write({
      event: "whatsapp.send",
      tenantId: reply.tenantId,
      chatId: reply.chatId,
      replyTo: reply.replyTo,
      text: reply.text,
    });
  }
}
