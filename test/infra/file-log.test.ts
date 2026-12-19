import { expect, it } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileLogSink } from "../../src/infra/file-log.ts";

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
