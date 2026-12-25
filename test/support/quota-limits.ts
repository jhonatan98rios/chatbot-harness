import type { QuotaLimits, Usage } from "../../src/domain/quota.ts";

/** The same limits in every window. Large unless given. */
export function everyWindow({ replies = 1_000_000, tokens = 1_000_000 }: Partial<Usage> = {}): {
  readonly [Window in keyof QuotaLimits]: Usage;
} {
  const usage = { replies, tokens };
  return { day: usage, week: usage, month: usage };
}
