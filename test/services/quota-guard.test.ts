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

it("raises the reservation, and returns the raised amount when the work then fails", async () => {
  const { guard, consumed } = setup(100);
  let raised = 0;

  await failureOf(
    guard.run("t", AT, 20, async (raiseTo) => {
      expect(await raiseTo(80)).toBe(true);
      raised = await consumed();
      throw new Error("boom");
    }),
  );

  expect(raised).toBe(90);
  expect(await consumed()).toBe(0);
});

it("keeps the reservation when raising to an amount it already covers", async () => {
  const { guard, consumed } = setup(100);
  let during = 0;

  await guard.run("t", AT, 50, async (raiseTo) => {
    expect(await raiseTo(40)).toBe(true);
    during = await consumed();
    return { tokens: 1 };
  });

  expect(during).toBe(60);
});

it("refuses to raise past the limit, and returns the reservation when the work gives up", async () => {
  const { guard, consumed } = setup(100);

  const result = await guard.run("t", AT, 20, async (raiseTo) => {
    expect(await raiseTo(91)).toBe(false);
    return undefined;
  });

  expect(result).toBeUndefined();
  expect(await consumed()).toBe(0);
});
