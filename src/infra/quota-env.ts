import { type QuotaLimits, shareOf } from "../domain/quota.ts";
import type { QuotaPolicy } from "../services/quota-guard.ts";
import { type Env, positiveIntegerEnv } from "./env.ts";

/**
 * Limits of a tenant, set by the owner (D74). The month costs at most about R$34.50: R$17 of
 * Haiku 5.5, and R$17.50 at Meta, whose first 1,000 replies of a number are free. The day and the week
 * of tokens are the same part of the month as in the replies.
 */
const DEFAULT_LIMITS: QuotaLimits = {
  day: { replies: 70, tokens: 1_400_000 },
  week: { replies: 350, tokens: 7_000_000 },
  month: { replies: 1_500, tokens: 30_000_000 },
};

/** Part of every limit of the tenant that one chat can use. */
const DEFAULT_CHAT_PERCENT = 30;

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
