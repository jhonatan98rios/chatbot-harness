import { expect, it } from "bun:test";
import { estimateTokens } from "../../src/domain/text-size.ts";

it("estimates one token per three UTF-8 bytes, rounded up", () => {
  expect(estimateTokens("abcd")).toBe(2);
  expect(estimateTokens("ééé")).toBe(2);
});
