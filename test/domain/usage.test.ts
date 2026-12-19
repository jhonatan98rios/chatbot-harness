import { describe, expect, it } from "bun:test";
import { periodFor } from "../../src/domain/usage.ts";

describe("periodFor", () => {
  it("returns the UTC calendar month", () => {
    expect(periodFor(Date.parse("2026-12-19T12:00:00.000Z"))).toBe("2026-12");
  });

  it("uses UTC, so the last instant of a month still belongs to it", () => {
    expect(periodFor(Date.parse("2026-12-31T23:59:59.999Z"))).toBe("2026-12");
    expect(periodFor(Date.parse("2027-01-01T00:00:00.000Z"))).toBe("2027-01");
  });
});
