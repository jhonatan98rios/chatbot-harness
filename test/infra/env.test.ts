import { describe, expect, it } from "bun:test";
import { positiveIntegerEnv, requireEnv } from "../../src/infra/env.ts";

describe("requireEnv", () => {
  it("returns the value, and throws when it is missing or blank", () => {
    expect(requireEnv({ A: "x" }, "A")).toBe("x");
    expect(() => requireEnv({}, "A")).toThrow("missing environment variable A");
    expect(() => requireEnv({ A: "" }, "A")).toThrow("missing environment variable A");
  });
});

describe("positiveIntegerEnv", () => {
  it("returns the number, or the fallback when it is missing or blank", () => {
    expect(positiveIntegerEnv({ N: "7" }, "N", 1)).toBe(7);
    expect(positiveIntegerEnv({}, "N", 1)).toBe(1);
    expect(positiveIntegerEnv({ N: "" }, "N", 1)).toBe(1);
  });

  it.each(["0", "-1", "1.5", "abc"])("rejects %s", (value) => {
    expect(() => positiveIntegerEnv({ N: value }, "N", 1)).toThrow("N must be a positive integer");
  });
});
