import type Anthropic from "@anthropic-ai/sdk";
import type {
  Inference,
  InferenceRequest,
  InferenceResult,
} from "../services/chat-reply-service.ts";
import type { ThreadMessage } from "../domain/thread-message.ts";
import type { Summarizer } from "../services/chat-compactor.ts";
import type { ModelCall } from "../services/quota-guard.ts";

/** The part of a Messages API response this adapter reads. */
interface MessageResponse {
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly stop_reason: string | null;
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number };
}

/** The part of the Anthropic SDK client this adapter uses. Injected, so tests need no network. */
export interface MessagesApi {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<MessageResponse>;
}

export interface AnthropicInferenceOptions {
  readonly model: string;
  readonly maxTokens: number;
}

/**
 * Haiku 5.5 thinks by default, and thinking tokens count toward `max_tokens`. With the short limits
 * used here, that could cut a reply or make a summary fail, so it is off (D70). Some larger models
 * reject this setting with a 400: check it before changing ANTHROPIC_MODEL.
 */
const NO_THINKING = { type: "disabled" } as const;

/** Text blocks joined and trimmed. Empty when there is none. */
function textOf(response: MessageResponse): string {
  return response.content
    .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
    .join("")
    .trim();
}

/** What the call was billed for. */
function billed({ usage }: MessageResponse): Pick<ModelCall, "inputTokens" | "outputTokens"> {
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
}

/** Current date, weekday and time in the given time zone, e.g. "Saturday, 2026-12-19 14:32 (America/Sao_Paulo)". */
function describeMoment(sentAt: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(sentAt));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")}, ${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} (${timeZone})`;
}

/**
 * Inference through the Anthropic Messages API (D2). The whole chat is sent on every call.
 * The Messages API requires alternating turns, so consecutive entries of one role are joined.
 */
export class AnthropicInference implements Inference {
  constructor(
    private readonly api: MessagesApi,
    private readonly options: AnthropicInferenceOptions,
  ) {}

  get maxOutputTokens(): number {
    return this.options.maxTokens;
  }

  async generateReply(request: InferenceRequest): Promise<InferenceResult> {
    const response = await this.api.create({
      model: this.options.model,
      max_tokens: this.options.maxTokens,
      thinking: NO_THINKING,
      system: `${request.systemPrompt}\nCurrent date and time: ${describeMoment(request.sentAt, request.timeZone)}.`,
      messages: toTurns(request.messages),
    });
    return { text: textOf(response), ...billed(response) };
  }
}

/** Maps thread entries to API turns: `human` becomes `user`, and same-role neighbours are merged. */
export function toTurns(messages: readonly ThreadMessage[]): Anthropic.MessageParam[] {
  const turns: { role: "user" | "assistant"; text: string }[] = [];
  for (const message of messages) {
    const role = message.role === "human" ? "user" : "assistant";
    const previous = turns.at(-1);
    if (previous?.role === role) {
      previous.text = `${previous.text}\n\n${message.text}`;
    } else {
      turns.push({ role, text: message.text });
    }
  }
  return turns.map((turn) => ({ role: turn.role, content: turn.text }));
}

const SUMMARY_SYSTEM_PROMPT =
  "Summarize this WhatsApp conversation between a customer and a business assistant. " +
  "Keep facts, names, orders, prices, dates, open requests and decisions. " +
  "Write the summary in the language of the conversation, in plain text, as short as possible.";

/**
 * The conversation as one user turn. Sent as real turns, a chat that ends with a reply would be
 * rejected by the Messages API, and one that ends with a question would invite an answer to it.
 */
function toTranscript(messages: readonly ThreadMessage[]): string {
  const lines = messages.map(
    ({ role, text }) => `${role === "human" ? "Customer" : "Assistant"}: ${text}`,
  );
  return `<conversation>\n${lines.join("\n\n")}\n</conversation>`;
}

export interface AnthropicSummarizerOptions {
  readonly model: string;
  readonly maxTokens: number;
}

/**
 * Compaction through the Messages API (architecture §8, D14). Charged to the quota (D73).
 */
export class AnthropicSummarizer implements Summarizer {
  constructor(
    private readonly api: MessagesApi,
    private readonly options: AnthropicSummarizerOptions,
  ) {}

  get maxSummaryTokens(): number {
    return this.options.maxTokens;
  }

  async summarize(messages: readonly ThreadMessage[]): Promise<ModelCall> {
    const response = await this.api.create({
      model: this.options.model,
      max_tokens: this.options.maxTokens,
      thinking: NO_THINKING,
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: toTranscript(messages) }],
    });
    // The summary replaces the chat for good. One cut at `max_tokens`, or a refusal, would lose
    // history, so it is not returned and the chat is kept (D14). The call was billed all the same.
    const text = response.stop_reason === "end_turn" ? textOf(response) : "";
    return { text: text === "" ? undefined : text, ...billed(response) };
  }
}
