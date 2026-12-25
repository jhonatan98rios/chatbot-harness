import { expect, it } from "bun:test";
import { QuotaGuard } from "../../src/services/quota-guard.ts";
import { failureOf } from "../support/failure-of.ts";
import { InMemoryChatUsageRepository } from "../support/in-memory-chat-usage-repository.ts";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";

const DAY = "2026-12-24";
const chat = { tenantId: "t", chatId: "c" };
const other = { tenantId: "t", chatId: "other" };

function setup(limitTokens: number, chatLimitTokens: number) {
  const usage = new InMemoryUsageRepository();
  const chatUsage = new InMemoryChatUsageRepository();
  const guard = new QuotaGuard({ usage, chatUsage, limitTokens, chatLimitTokens });
  /** Tokens used by the tenant and by the chat. */
  const used = async () => [await usage.consumed("t", DAY), chatUsage.consumed(chat, DAY)];
  const spend = (ref: typeof chat, tokens: number) =>
    guard.run(ref, DAY, tokens, () => Promise.resolve({ tokens }));
  return { guard, used, spend };
}

it("holds both reservations during the call, then records the actual tokens", async () => {
  const { guard, used } = setup(100, 60);
  let during: number[] = [];

  const result = await guard.run(chat, DAY, 60, async () => {
    during = await used();
    return { tokens: 7 };
  });

  expect(result).toEqual({ tokens: 7 });
  expect(during).toEqual([60, 60]);
  expect(await used()).toEqual([7, 7]);
});

it("refuses a chat above its own limit, and leaves the rest to the other chats (D72)", async () => {
  const { spend, used } = setup(100, 20);

  expect(await spend(chat, 20)).toEqual({ tokens: 20 });
  expect(await spend(chat, 1)).toBeUndefined();
  expect(await used()).toEqual([20, 20]);
  expect(await spend(other, 20)).toEqual({ tokens: 20 });
});

it("refuses when the tenant has no quota, and does not charge the chat", async () => {
  const { spend, used } = setup(30, 20);
  await spend(other, 20);

  expect(await spend(chat, 20)).toBeUndefined();
  expect(await used()).toEqual([20, 0]);
});

it("does not run the call without quota", async () => {
  const { guard } = setup(10, 10);
  let ran = false;

  await guard.run(chat, DAY, 11, () => {
    ran = true;
    return Promise.resolve({ tokens: 1 });
  });

  expect(ran).toBe(false);
});

it("returns both reservations when the call fails (D62)", async () => {
  const { guard, used } = setup(100, 100);

  const error = await failureOf(guard.run(chat, DAY, 50, () => Promise.reject(new Error("boom"))));

  expect(error).toEqual(new Error("boom"));
  expect(await used()).toEqual([0, 0]);
});
