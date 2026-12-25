/**
 * Quota period of a timestamp: the calendar day in the tenant's time zone, e.g. "2026-12-24" (D72).
 * In UTC, the quota of a Brazilian business would reset at 21:00.
 */
export function periodFor(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(epochMs);
}

/** An output token costs five times an input token, in Haiku 5.5 and in the other current models. */
const OUTPUT_WEIGHT = 5;

/**
 * Tokens charged to the quota for one model call, in input tokens: output counts by its price (D72).
 * With every prompt under the 100,000 tokens where Haiku gets more expensive (D73), a number of
 * quota tokens is always the same amount of money.
 */
export function quotaTokens(inputTokens: number, outputTokens: number): number {
  return inputTokens + outputTokens * OUTPUT_WEIGHT;
}

/**
 * Estimate of the tokens in a text, used to reserve quota before a call: one token per three UTF-8
 * bytes. The reservation is corrected to the actual count after the call (tenants.md §3).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(utf8Length(text) / 3);
}

/** Size of a text in UTF-8 bytes. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}
