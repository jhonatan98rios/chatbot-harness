import { describe, expect, it } from "bun:test";
import { InMemoryUsageRepository } from "../support/in-memory-usage-repository.ts";

describe("UsageRepository reserve/adjust contract", () => {
  it("accepts reservations up to the limit and rejects the one that would exceed it", async () => {
    const usage = new InMemoryUsageRepository();
    expect(await usage.reserve("t", "2026-12", 60, 100)).toBe(true);
    expect(await usage.reserve("t", "2026-12", 40, 100)).toBe(true);
    expect(await usage.reserve("t", "2026-12", 1, 100)).toBe(false);
    expect(await usage.consumed("t", "2026-12")).toBe(100);
  });

  it("rejects a single request larger than the whole limit without changing anything", async () => {
    const usage = new InMemoryUsageRepository();
    expect(await usage.reserve("t", "2026-12", 101, 100)).toBe(false);
    expect(await usage.consumed("t", "2026-12")).toBe(0);
  });

  it("keeps counters separate per tenant and per period", async () => {
    const usage = new InMemoryUsageRepository();
    await usage.reserve("tenant-a", "2026-12", 100, 100);
    expect(await usage.reserve("tenant-b", "2026-12", 100, 100)).toBe(true);
    expect(await usage.reserve("tenant-a", "2027-01", 100, 100)).toBe(true);
  });

  it("records the difference between reserved and actual tokens", async () => {
    const usage = new InMemoryUsageRepository();
    await usage.reserve("t", "2026-12", 500, 1000);
    await usage.adjust("t", "2026-12", 120 - 500);
    expect(await usage.consumed("t", "2026-12")).toBe(120);
  });

  it("refunds reserved tokens when the failure was ours (D62)", async () => {
    const usage = new InMemoryUsageRepository();
    await usage.reserve("t", "2026-12", 500, 1000);
    await usage.adjust("t", "2026-12", -500);
    expect(await usage.consumed("t", "2026-12")).toBe(0);
  });
});
