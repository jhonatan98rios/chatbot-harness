import { type QuotaLimits, shareOf } from "../domain/quota.ts";
import type { QuotaPolicy } from "../services/quota-guard.ts";
import { type Env, positiveIntegerEnv } from "./env.ts";

/**
 * Limits of a tenant, set by the owner (D74). The month of tokens is about R$50 of Haiku 5.5, and the
 * day and the week are the same part of it as in the replies.
 */
const DEFAULT_LIMITS: QuotaLimits = {
  day: { replies: 140, tokens: 4_100_000 },
  week: { replies: 700, tokens: 20_500_000 },
  month: { replies: 3_000, tokens: 88_000_000 },
};

/** Part of every limit of the tenant that one chat can use. */
const DEFAULT_CHAT_PERCENT = 20;

/** Reads the quota from `QUOTA_REPLIES_PER_*`, `QUOTA_TOKENS_PER_*` and `QUOTA_CHAT_PERCENT`. */
export function quotaEnv(env: Env): QuotaPolicy {
  const { day, week, month } = DEFAULT_LIMITS;
  const limits = {
    day: {
      replies: positiveIntegerEnv(env, "QUOTA_REPLIES_PER_DAY", day.replies),
      tokens: positiveIntegerEnv(env, "QUOTA_TOKENS_PER_DAY", day.tokens),
    },
    week: {
      replies: positiveIntegerEnv(env, "QUOTA_REPLIES_PER_WEEK", week.replies),
      tokens: positiveIntegerEnv(env, "QUOTA_TOKENS_PER_WEEK", week.tokens),
    },
    month: {
      replies: positiveIntegerEnv(env, "QUOTA_REPLIES_PER_MONTH", month.replies),
      tokens: positiveIntegerEnv(env, "QUOTA_TOKENS_PER_MONTH", month.tokens),
    },
  };
  const percent = positiveIntegerEnv(env, "QUOTA_CHAT_PERCENT", DEFAULT_CHAT_PERCENT);
  return { limits, chatLimits: shareOf(limits, percent) };
}
