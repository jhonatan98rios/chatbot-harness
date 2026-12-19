import { expect, it } from "bun:test";
import { parseQueueUrls } from "../../src/infra/queue-urls.ts";

it("splits a comma-separated list and drops blank entries", () => {
  expect(parseQueueUrls(" a.fifo, b.fifo ,, ")).toEqual(["a.fifo", "b.fifo"]);
  expect(parseQueueUrls("")).toEqual([]);
});
