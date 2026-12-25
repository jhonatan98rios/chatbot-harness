import type { ThreadMessage } from "../../src/domain/thread-message.ts";
import type { Summarizer } from "../../src/services/chat-compactor.ts";
import type { ModelCall } from "../../src/services/quota-guard.ts";

/**
 * Test double of Summarizer. Records every call and answers with `summary` and `tokens`. `cutShort`
 * makes every call cost its tokens and give no summary; `down` makes every call reject.
 */
export class FakeSummarizer implements Summarizer {
  readonly calls: (readonly ThreadMessage[])[] = [];
  readonly maxSummaryTokens = 10;
  cutShort = false;
  down = false;
  /** Runs while the summary is being generated. */
  meanwhile: () => Promise<unknown> = () => Promise.resolve();

  constructor(
    private readonly summary = "summary",
    private readonly tokens = 7,
  ) {}

  async summarize(messages: readonly ThreadMessage[]): Promise<ModelCall> {
    this.calls.push(messages);
    await this.meanwhile();
    if (this.down) throw new Error("model down");
    return {
      text: this.cutShort ? undefined : this.summary,
      inputTokens: this.tokens,
      outputTokens: 0,
    };
  }
}
