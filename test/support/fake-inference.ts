import type {
  Inference,
  InferenceRequest,
  InferenceResult,
} from "../../src/services/chat-reply-service.ts";

/**
 * Test double of Inference. Records every request and answers with `reply`, for `tokens` of input.
 * `failures` makes the first calls reject, to simulate Haiku errors.
 */
export class FakeInference implements Inference {
  readonly requests: InferenceRequest[] = [];
  readonly maxOutputTokens = 10;
  private failuresLeft: number;

  constructor(
    private readonly reply = "reply",
    failures = 0,
    private readonly tokens = 100,
  ) {
    this.failuresLeft = failures;
  }

  generateReply(request: InferenceRequest): Promise<InferenceResult> {
    this.requests.push(request);
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      return Promise.reject(new Error("inference failed"));
    }
    return Promise.resolve({
      text: this.reply,
      inputTokens: this.tokens,
      outputTokens: 0,
    });
  }
}
