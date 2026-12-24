import { expect, it } from "bun:test";
import { ReplyLoop } from "../../src/infra/reply-loop.ts";

/** Runs a loop whose looks for due chats give `results`, in order, and records what it did. */
async function runWith(results: (boolean | Error)[]): Promise<string[]> {
  const events: string[] = [];
  const loop = new ReplyLoop({
    replier: {
      replyNext: (tenantId) => {
        const result = results.shift();
        events.push(`look ${tenantId}`);
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result === true);
      },
    },
    onError: (error, tenantId) => {
      events.push(`error ${tenantId} ${String(error)}`);
      return Promise.resolve();
    },
    idle: () => {
      events.push("idle");
      return Promise.resolve();
    },
  });
  await loop.run("t", () => results.length > 0);
  return events;
}

it("answers due chats without waiting between them, then waits", async () => {
  expect(await runWith([true, true, false])).toEqual(["look t", "look t", "look t", "idle"]);
});

it("reports a failed look, waits, and goes on", async () => {
  expect(await runWith([new Error("mongo down"), true])).toEqual([
    "look t",
    "error t Error: mongo down",
    "idle",
    "look t",
  ]);
});
