import { expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { stopOnSignals } from "../../src/infra/stop-signal.ts";

it.each(["SIGINT", "SIGTERM"])("runs until %s, and then ends a long wait at once", async (name) => {
  const source = new EventEmitter();
  const stop = stopOnSignals(source);
  expect(stop.isRunning()).toBe(true);

  const waiting = stop.sleep(3_600_000);
  source.emit(name);
  await waiting;

  expect(stop.isRunning()).toBe(false);
});

it("waits for the given time while running", async () => {
  const stop = stopOnSignals(new EventEmitter());
  const startedAt = performance.now();
  await stop.sleep(30);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(25);
  expect(stop.isRunning()).toBe(true);
});
