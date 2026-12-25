import { expect, it } from "bun:test";
import { quotaEnv } from "../../src/infra/quota-env.ts";

it("has the owner's limits by default, and 20% of them per chat (D74)", () => {
  expect(quotaEnv({})).toEqual({
    limits: {
      day: { replies: 140, tokens: 4_100_000 },
      week: { replies: 700, tokens: 20_500_000 },
      month: { replies: 3_000, tokens: 88_000_000 },
    },
    chatLimits: {
      day: { replies: 28, tokens: 820_000 },
      week: { replies: 140, tokens: 4_100_000 },
      month: { replies: 600, tokens: 17_600_000 },
    },
  });
});

it("reads each limit from its own variable", () => {
  const { limits, chatLimits } = quotaEnv({
    QUOTA_REPLIES_PER_DAY: "10",
    QUOTA_REPLIES_PER_WEEK: "20",
    QUOTA_REPLIES_PER_MONTH: "30",
    QUOTA_TOKENS_PER_DAY: "100",
    QUOTA_TOKENS_PER_WEEK: "200",
    QUOTA_TOKENS_PER_MONTH: "300",
    QUOTA_CHAT_PERCENT: "50",
  });
  expect(limits).toEqual({
    day: { replies: 10, tokens: 100 },
    week: { replies: 20, tokens: 200 },
    month: { replies: 30, tokens: 300 },
  });
  expect(chatLimits.month).toEqual({ replies: 15, tokens: 150 });
});
