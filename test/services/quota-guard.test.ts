import { expect, it } from "bun:test";
import { periodFor } from "../../src/domain/usage.ts";
import { QuotaGuard } from "../../src/services/quota-guard.ts";
import { failureOf } from "../support/failure-of.ts";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";

const AT = 1_700_000_000_000;

function setup(limitTokens: number) {
  const usage = new InMemoryUsageRepository();
  const guard = new QuotaGuard({ usage, limitTokens, reserveOutputTokens: 10 });
  const consumed = () => usage.consumed("t", periodFor(AT));
  return { guard, consumed };
}

it("holds the reservation while the work runs, then records the actual tokens", async () => {
  const { guard, consumed } = setup(100);
  let during = 0;

  const result = await guard.run("t", AT, 50, async () => {
    during = await consumed();
    return { tokens: 7 };
  });

  expect(result).toEqual({ tokens: 7 });
  expect(during).toBe(60);
  expect(await consumed()).toBe(7);
});

it("does not run the work without quota", async () => {
  const { guard, consumed } = setup(59);
  let ran = false;

  const result = await guard.run("t", AT, 50, () => {
    ran = true;
    return Promise.resolve({ tokens: 1 });
  });

  expect(result).toBeUndefined();
  expect(ran).toBe(false);
  expect(await consumed()).toBe(0);
});

it("returns the whole reservation when the work fails (D62)", async () => {
  const { guard, consumed } = setup(100);

  const error = await failureOf(guard.run("t", AT, 50, () => Promise.reject(new Error("boom"))));

  expect(error).toBeInstanceOf(Error);
  expect(await consumed()).toBe(0);
});
