/**
 * Quota period of a timestamp: the UTC calendar month, e.g. "2026-12".
 * The period length is an open decision (D12). Changing it means changing this function only.
 */
export function periodFor(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 7);
}
