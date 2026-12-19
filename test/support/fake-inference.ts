import type { Inference, InferenceRequest } from "../../src/services/chat-message-service.ts";

/**
 * Test double of Inference. Records every request and answers with `reply`.
 * `failures` makes the first calls reject, to simulate Haiku errors.
 */
export class FakeInference implements Inference {
  readonly requests: InferenceRequest[] = [];
  private failuresLeft: number;

  constructor(
    private readonly reply = "reply",
    failures = 0,
  ) {
    this.failuresLeft = failures;
  }

  generateReply(request: InferenceRequest): Promise<string> {
    this.requests.push(request);
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      return Promise.reject(new Error("inference failed"));
    }
    return Promise.resolve(this.reply);
  }
}
