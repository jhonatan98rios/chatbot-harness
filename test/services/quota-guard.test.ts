import { describe, expect, it } from "bun:test";
import type { Usage } from "../../src/domain/quota.ts";
import { QuotaGuard } from "../../src/services/quota-guard.ts";
import { failureOf } from "../support/failure-of.ts";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";
import { RecordingErrorEvents } from "../support/recording-error-events.ts";
import { everyWindow } from "../support/quota-limits.ts";

const DAY = "2026-12-24";
const PERIODS = { day: DAY, week: "2026-12-21", month: "2026-12" };
const chat = { tenantId: "t", chatId: "c" };
const other = { tenantId: "t", chatId: "other" };
/** A reply that costs `inputTokens`. */
const replyOf = (inputTokens: number, text = "ok") => ({ text, inputTokens, outputTokens: 0 });

function setup(tenant: Partial<Usage>, perChat: Partial<Usage>) {
  const usage = new InMemoryUsageRepository();
  const limits = everyWindow(tenant);
  const errors = new RecordingErrorEvents();
  const policy = { limits, chatLimits: everyWindow(perChat) };
  const guard = new QuotaGuard(usage, policy, errors.reporter);
  /** Usage of the tenant and of the chat. */
  const used = () => [usage.used({ tenantId: "t" }, "day", DAY), usage.used(chat, "day", DAY)];
  const spend = (ref: typeof chat, tokens: number) =>
    guard.run(ref, PERIODS, { replies: 1, tokens }, () => Promise.resolve(replyOf(tokens)));
  return { usage, guard, used, spend };
}

describe("QuotaGuard limits (D74)", () => {
  it("holds both reservations during the call, then counts what was used", async () => {
    const { guard, used } = setup({ tokens: 100 }, { tokens: 60 });
    let during: Usage[] = [];

    await guard.run(chat, PERIODS, { replies: 1, tokens: 60 }, () => {
      during = used();
      return Promise.resolve({ text: "ok", inputTokens: 2, outputTokens: 1 });
    });

    const reserved = { replies: 1, tokens: 60 };
    expect(during).toEqual([reserved, reserved]);
    const actual = { replies: 1, tokens: 7 };
    expect(used()).toEqual([actual, actual]);
  });

  it.each([
    ["replies", { replies: 2 }],
    ["tokens", { tokens: 20 }],
  ])("refuses a chat above its own %s, and leaves the rest to the others", async (_what, limit) => {
    const { spend } = setup({}, limit);
    await spend(chat, 10);
    await spend(chat, 10);

    expect(await spend(chat, 10)).toBeUndefined();
    expect(await spend(other, 10)).toBeDefined();
  });

  it("refuses when the tenant has no quota, and does not charge the chat", async () => {
    const { spend, used } = setup({ replies: 1 }, {});
    await spend(other, 20);

    expect(await spend(chat, 20)).toBeUndefined();
    expect(used()[1]).toEqual({ replies: 0, tokens: 0 });
  });

  it("does not run the call without quota", async () => {
    const { guard } = setup({ tokens: 10 }, {});
    let ran = false;
    await guard.run(chat, PERIODS, { replies: 1, tokens: 11 }, () => {
      ran = true;
      return Promise.resolve(replyOf(1));
    });
    expect(ran).toBe(false);
  });
});

describe("QuotaGuard results", () => {
  it("returns both reservations when the call fails (D62)", async () => {
    const { usage, guard, used } = setup({}, {});
    const most = { replies: 1, tokens: 50 };

    const error = await failureOf(
      guard.run(chat, PERIODS, most, () => Promise.reject(new Error("boom"))),
    );

    expect(error).toEqual(new Error("boom"));
    const nothing = { replies: 0, tokens: 0 };
    expect(used()).toEqual([nothing, nothing]);
    expect(usage.history).toEqual([]);
  });

  it("charges the tokens, but no reply, of a billed call without text (D73)", async () => {
    const { guard, used } = setup({}, {});
    const most = { replies: 1, tokens: 50 };
    await guard.run(chat, PERIODS, most, () => Promise.resolve(replyOf(9, "")));
    expect(used()[0]).toEqual({ replies: 0, tokens: 9 });
  });

  it("records what each call used, and each reply refused", async () => {
    const { usage, guard } = setup({ tokens: 40 }, {});
    const call = () => Promise.resolve({ text: "ok", inputTokens: 5, outputTokens: 3 });

    await guard.run(chat, PERIODS, { replies: 1, tokens: 30 }, call);
    await guard.run(chat, PERIODS, { replies: 1, tokens: 30 }, call);
    await guard.run(chat, PERIODS, { replies: 0, tokens: 30 }, call);

    const nothing = { replies: 0, tokens: 0, inputTokens: 0, outputTokens: 0 };
    expect(usage.history).toEqual([
      { ...chat, day: DAY, replies: 1, refused: 0, tokens: 20, inputTokens: 5, outputTokens: 3 },
      { ...chat, day: DAY, ...nothing, refused: 1 },
    ]);
  });
});
