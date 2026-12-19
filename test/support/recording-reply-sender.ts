import type { OutboundReply, ReplySender } from "../../src/services/chat-message-service.ts";

/**
 * Test double of ReplySender. Keeps every sent reply in order.
 * `failures` makes the first sends reject, to simulate a send that fails.
 */
export class RecordingReplySender implements ReplySender {
  readonly sent: OutboundReply[] = [];
  private failuresLeft: number;

  constructor(failures = 0) {
    this.failuresLeft = failures;
  }

  send(reply: OutboundReply): Promise<void> {
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      return Promise.reject(new Error("send failed"));
    }
    this.sent.push(reply);
    return Promise.resolve();
  }
}
