import { describe, expect, it } from "bun:test";
import {
  AnthropicInference,
  AnthropicSummarizer,
  toTurns,
  type MessagesApi,
} from "../../src/infra/anthropic-inference.ts";
import { failureOf } from "../support/failure-of.ts";

interface Block {
  readonly type: string;
  readonly text?: string;
}

/** Records the params of each call and answers with `content`. */
class FakeMessagesApi implements MessagesApi {
  readonly calls: unknown[] = [];
  constructor(
    private readonly content: readonly Block[],
    private readonly stopReason = "end_turn",
  ) {}

  create(params: unknown): Promise<{
    readonly content: readonly Block[];
    readonly stop_reason: string;
    readonly usage: { readonly input_tokens: number; readonly output_tokens: number };
  }> {
    this.calls.push(params);
    return Promise.resolve({
      content: this.content,
      stop_reason: this.stopReason,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }
}

/** 2026-12-19 17:32 UTC, which is Saturday 14:32 in São Paulo (UTC-3). */
const SENT_AT = Date.UTC(2026, 11, 19, 17, 32);

const THREAD = [
  { role: "human", text: "oi" },
  { role: "assistant", text: "tudo bem?" },
  { role: "human", text: "sim" },
] as const;

const EXPECTED_CALL = {
  model: "claude-haiku-5-5",
  max_tokens: 64,
  thinking: { type: "disabled" },
  system: "sys\nCurrent date and time: Saturday, 2026-12-19 14:32 (America/Sao_Paulo).",
  messages: [
    { role: "user", content: "oi" },
    { role: "assistant", content: "tudo bem?" },
    { role: "user", content: "sim" },
  ],
};

describe("AnthropicInference", () => {
  it("sends system prompt, model, token limit and turns, and returns trimmed text", async () => {
    const api = new FakeMessagesApi([{ type: "text", text: " Olá! " }]);
    const inference = new AnthropicInference(api, { model: "claude-haiku-5-5", maxTokens: 64 });

    const reply = await inference.generateReply({
      systemPrompt: "sys",
      sentAt: SENT_AT,
      timeZone: "America/Sao_Paulo",
      messages: THREAD,
    });

    expect(reply).toEqual({ text: "Olá!", tokens: 15 });
    expect(api.calls).toEqual([EXPECTED_CALL]);
  });

  it("ignores non-text blocks and joins text blocks", async () => {
    const api = new FakeMessagesApi([
      { type: "thinking" },
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]);
    const inference = new AnthropicInference(api, { model: "m", maxTokens: 1 });

    expect(
      await inference.generateReply({
        systemPrompt: "s",
        sentAt: SENT_AT,
        timeZone: "America/Sao_Paulo",
        messages: [],
      }),
    ).toMatchObject({ text: "ab" });
  });

  it("rejects when the response has no text", async () => {
    const inference = new AnthropicInference(new FakeMessagesApi([{ type: "thinking" }]), {
      model: "m",
      maxTokens: 1,
    });

    const error = await failureOf(
      inference.generateReply({
        systemPrompt: "s",
        sentAt: SENT_AT,
        timeZone: "America/Sao_Paulo",
        messages: [],
      }),
    );

    expect(error instanceof Error ? error.message : "").toBe("Anthropic returned no text content");
  });
});

describe("toTurns", () => {
  it("joins consecutive entries of the same role", () => {
    expect(
      toTurns([
        { role: "human", text: "a" },
        { role: "human", text: "b" },
        { role: "assistant", text: "c" },
      ]),
    ).toEqual([
      { role: "user", content: "a\n\nb" },
      { role: "assistant", content: "c" },
    ]);
  });
});

describe("AnthropicSummarizer", () => {
  it("sends the thread with the summary prompt and returns trimmed text", async () => {
    const api = new FakeMessagesApi([{ type: "text", text: " Resumo. " }]);
    const summarizer = new AnthropicSummarizer(api, { model: "m", maxTokens: 256 });

    expect(await summarizer.summarize([{ role: "human", text: "oi" }])).toBe("Resumo.");
    expect(summarizer.maxSummaryTokens).toBe(256);
    expect(api.calls).toHaveLength(1);
    expect(JSON.stringify(api.calls)).toContain("Summarize");
  });

  it("sends one user turn, even when the chat starts or ends with a reply", async () => {
    const api = new FakeMessagesApi([{ type: "text", text: "Resumo." }]);
    const summarizer = new AnthropicSummarizer(api, { model: "m", maxTokens: 256 });

    await summarizer.summarize([
      { role: "assistant", text: "tudo bem?" },
      { role: "human", text: "sim" },
      { role: "assistant", text: "ok" },
    ]);

    expect(api.calls).toMatchObject([
      {
        thinking: { type: "disabled" },
        messages: [
          {
            role: "user",
            content:
              "<conversation>\nAssistant: tudo bem?\n\nCustomer: sim\n\nAssistant: ok\n</conversation>",
          },
        ],
      },
    ]);
  });

  it("rejects when the model returns no text", async () => {
    const summarizer = new AnthropicSummarizer(new FakeMessagesApi([]), {
      model: "m",
      maxTokens: 1,
    });
    const error = await failureOf(summarizer.summarize([{ role: "human", text: "oi" }]));
    expect(error instanceof Error ? error.message : "").toBe("Anthropic returned no summary text");
  });

  it.each(["max_tokens", "refusal"])("rejects a summary stopped by %s", async (stopReason) => {
    const api = new FakeMessagesApi([{ type: "text", text: "Resumo parc" }], stopReason);
    const summarizer = new AnthropicSummarizer(api, { model: "m", maxTokens: 1 });
    const error = await failureOf(summarizer.summarize([{ role: "human", text: "oi" }]));
    expect(error instanceof Error ? error.message : "").toContain(stopReason);
  });
});
