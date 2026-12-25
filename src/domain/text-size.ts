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
