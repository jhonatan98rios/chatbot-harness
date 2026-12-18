import { describe, expect, it } from "bun:test";
import { HARNESS_NAME } from "../src/index.ts";

describe("entrypoint", () => {
  it("exporta o nome do harness", () => {
    expect(HARNESS_NAME).toBe("bun-harness");
  });
});
