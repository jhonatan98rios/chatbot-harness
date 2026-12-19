/**
 * Quota period of a timestamp: the UTC calendar month, e.g. "2026-12".
 * The period length is an open decision (D12). Changing it means changing this function only.
 */
export function periodFor(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 7);
}

/**
 * Upper-bound estimate of the tokens in a text, used to reserve quota before inference:
 * one token per three UTF-8 bytes. The reservation is corrected to the actual count after the
 * reply (tenants.md §3).
 */
export function estimateTokens(text: string): number {
  const bytes = new TextEncoder().encode(text).length;
  return Math.ceil(bytes / 3);
}
