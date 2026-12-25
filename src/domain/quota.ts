/** What a quota counts: replies cost money at Meta, and tokens at Anthropic (D74). */
export interface Usage {
  /** Replies generated to be sent. */
  readonly replies: number;
  /** Quota tokens, see `quotaTokens`. */
  readonly tokens: number;
}

/** A quota is limited in every window at the same time. */
export const QUOTA_WINDOWS = ["day", "week", "month"] as const;
type QuotaWindow = (typeof QUOTA_WINDOWS)[number];

/** Most usage allowed in each window. */
export type QuotaLimits = Readonly<Record<QuotaWindow, Usage>>;

/** The current period of each window. A counter of another period counts as zero. */
export type QuotaPeriods = Readonly<Record<QuotaWindow, string>>;

/**
 * Periods of a timestamp on the calendar of the tenant's time zone (D74): the day ("2026-12-24"),
 * the Monday its week starts on ("2026-12-21"), and the month ("2026-12"). In UTC, the day of a
 * Brazilian business would end at 21:00.
 */
export function periodsFor(epochMs: number, timeZone: string): QuotaPeriods {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(epochMs);
  const date = new Date(`${day}T00:00:00Z`);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  const monday = new Date(date.getTime() - sinceMonday * 24 * 3_600_000);
  return { day, week: monday.toISOString().slice(0, 10), month: date.toISOString().slice(0, 7) };
}

/** `percent` of every limit, rounded down. The part of a tenant's quota that one chat can use. */
export function shareOf(limits: QuotaLimits, percent: number): QuotaLimits {
  const share = ({ replies, tokens }: Usage): Usage => ({
    replies: Math.floor((replies * percent) / 100),
    tokens: Math.floor((tokens * percent) / 100),
  });
  return { day: share(limits.day), week: share(limits.week), month: share(limits.month) };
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
