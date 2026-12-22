import type { ThreadMessage } from "../../src/domain/thread-message.ts";
import type { Summarizer } from "../../src/services/chat-compactor.ts";

/** Test double of Summarizer. Records every call and answers with `summary`, or rejects. */
export class FakeSummarizer implements Summarizer {
  readonly calls: (readonly ThreadMessage[])[] = [];
  readonly maxSummaryTokens = 100;
  constructor(
    private readonly summary = "summary",
    private readonly fails = false,
  ) {}

  summarize(messages: readonly ThreadMessage[]): Promise<string> {
    this.calls.push(messages);
    return this.fails ? Promise.reject(new Error("model down")) : Promise.resolve(this.summary);
  }
}
