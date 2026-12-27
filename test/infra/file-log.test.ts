import { expect, it } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bestEffort, createFileLogSink } from "../../src/infra/file-log.ts";

it("appends one JSON line per entry, creating the directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-log-"));
  const path = join(dir, "nested", "out.log");
  const sink = createFileLogSink(path);

  await sink.write({ event: "first" });
  await sink.write({ event: "second" });

  const lines = (await readFile(path, "utf8")).trim().split("\n");
  const parsed = lines.map((line): unknown => JSON.parse(line));
  expect(parsed).toMatchObject([{ event: "first" }, { event: "second" }]);
});

it("reports a failed write and does not fail the caller", async () => {
  const failures: unknown[] = [];
  const broken = { write: () => Promise.reject(new Error("disk full")) };
  const log = bestEffort(broken, (error) => failures.push(error));

  await log.write({ event: "any" });

  expect(failures.map(String)).toEqual(["Error: disk full"]);
});
