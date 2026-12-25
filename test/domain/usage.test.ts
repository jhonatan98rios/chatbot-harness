import { describe, expect, it } from "bun:test";
import { estimateTokens, periodFor, quotaTokens } from "../../src/domain/usage.ts";

describe("periodFor (D72)", () => {
  it("is the calendar day in the tenant's time zone", () => {
    const lastInstant = Date.parse("2026-12-24T23:59:59.999-03:00");
    expect(periodFor(lastInstant, "America/Sao_Paulo")).toBe("2026-12-24");
    expect(periodFor(lastInstant + 1, "America/Sao_Paulo")).toBe("2026-12-25");
    expect(periodFor(lastInstant, "UTC")).toBe("2026-12-25");
  });
});

it("counts an output token as five input tokens, as it is priced", () => {
  expect(quotaTokens(100, 10)).toBe(150);
});

it("estimates one token per three UTF-8 bytes, rounded up", () => {
  expect(estimateTokens("abcd")).toBe(2);
  expect(estimateTokens("ééé")).toBe(2);
});
