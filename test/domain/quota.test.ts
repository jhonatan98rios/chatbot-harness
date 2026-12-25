import { describe, expect, it } from "bun:test";
import { periodsFor, quotaTokens, shareOf } from "../../src/domain/quota.ts";

const at = (iso: string) => periodsFor(Date.parse(iso), "America/Sao_Paulo");

describe("periodsFor (D74)", () => {
  it("follows the calendar of the tenant's time zone", () => {
    expect(at("2026-12-24T23:59:59.999-03:00")).toEqual({
      day: "2026-12-24",
      week: "2026-12-21",
      month: "2026-12",
    });
    expect(at("2026-12-25T00:00:00-03:00").day).toBe("2026-12-25");
    expect(periodsFor(Date.parse("2026-12-24T23:00:00-03:00"), "UTC").day).toBe("2026-12-25");
  });

  it("starts the week on Monday, also across months and years", () => {
    expect(at("2026-12-27T23:59:59-03:00").week).toBe("2026-12-21");
    expect(at("2026-12-28T00:00:00-03:00").week).toBe("2026-12-28");
    expect(at("2027-01-01T12:00:00-03:00")).toEqual({
      day: "2027-01-01",
      week: "2026-12-28",
      month: "2027-01",
    });
  });
});

it("shareOf takes a part of every limit, rounded down", () => {
  const limits = {
    day: { replies: 140, tokens: 99 },
    week: { replies: 700, tokens: 200 },
    month: { replies: 3_000, tokens: 1_000 },
  };
  expect(shareOf(limits, 20)).toEqual({
    day: { replies: 28, tokens: 19 },
    week: { replies: 140, tokens: 40 },
    month: { replies: 600, tokens: 200 },
  });
});

it("counts an output token as five input tokens, as it is priced (D72)", () => {
  expect(quotaTokens(100, 10)).toBe(150);
});
