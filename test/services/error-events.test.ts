import { describe, expect, it } from "bun:test";
import { RejectionReporter } from "../../src/infra/rejection-reporter.ts";
import { ErrorReporter } from "../../src/services/error-reporter.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { DEBOUNCE_MS, HarnessWorld, RETRY_POLICY, tenantOf } from "../support/harness-world.ts";
import { DUE, human, ReplyWorld } from "../support/reply-world.ts";
import { RecordingErrorEvents } from "../support/recording-error-events.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";

const CHAT = { tenantId: DUE.tenantId, chatId: DUE.chatId };
const ack = (): Promise<void> => Promise.resolve();

describe("error events (D76)", () => {
  it("reports a chat left without a reply for lack of quota", async () => {
    const world = new ReplyWorld({ limits: { replies: 0 } });
    await world.replyTo([human("m1", 1)], 1);
    expect(world.errors.recorded).toEqual([{ ...CHAT, code: "quota_exhausted" }]);
  });

  it("does not report a summary that had no quota: the customer got the reply", async () => {
    const world = new ReplyWorld({
      inference: new FakeInference("answer", 0, 10),
      limits: { tokens: 6_000 },
      thresholdBytes: 1,
    });
    await world.replyTo([human("m0", 1, "a".repeat(2_000)), human("m1", 2)], 2);
    expect(world.sender.sent).toHaveLength(1);
    expect(world.errors.recorded).toEqual([]);
  });

  it("reports an unconfirmed reply once", async () => {
    const world = new ReplyWorld({ sender: new RecordingReplySender(1) });
    await failureOf(world.replyTo([human("m1", 1)], 1));
    expect(world.errors.recorded).toEqual([]);

    await world.service.reply({ ...DUE, pendingSince: 1 });
    await world.service.reply({ ...DUE, pendingSince: 1 });
    expect(world.errors.recorded).toEqual([{ ...CHAT, code: "reply_unconfirmed" }]);
  });

  it("reports only the last of the failed attempts", async () => {
    const inference = new FakeInference("answer", RETRY_POLICY.maxAttempts);
    const world = new HarnessWorld([tenantOf("t")], inference);
    const harness = world.harness();
    await world.receive(harness, "t", "c", "m1");
    world.now += DEBOUNCE_MS;
    for (let attempt = 1; attempt < RETRY_POLICY.maxAttempts; attempt++) {
      await harness.replier.replyNext("t");
      world.now += RETRY_POLICY.retryMs;
    }
    expect(world.errors.recorded).toEqual([]);
    await harness.replier.replyNext("t");
    expect(world.errors.recorded).toEqual([{ ...CHAT, code: "reply_attempts_exhausted" }]);
  });
});

describe("RejectionReporter (D76)", () => {
  it("reports a rejected message for the owner of the queue, without its content", async () => {
    const errors = new RecordingErrorEvents();
    const { controller } = new HarnessWorld([tenantOf("t")]).harness();
    const handler = new RejectionReporter("t", controller, errors.reporter);

    await handler.handle(JSON.stringify({ tenantId: "other", chatId: "c", text: "secret" }), ack);
    expect(errors.recorded).toEqual([{ tenantId: "t", code: "invalid_message" }]);
  });

  it("does not report an accepted message", async () => {
    const errors = new RecordingErrorEvents();
    const world = new HarnessWorld([tenantOf("t")]);
    const handler = new RejectionReporter("t", world.harness().controller, errors.reporter);

    expect(await handler.handle(world.body("t", "c", "m1"), ack)).toEqual({ status: "scheduled" });
    expect(errors.recorded).toEqual([]);
  });
});

describe("ErrorReporter failures", () => {
  it("does not fail what was being done, and hands the error over", async () => {
    const events = new RecordingErrorEvents();
    events.failure = new Error("mongo down");
    const failures: unknown[] = [];
    const reporter = new ErrorReporter(events, (error, event) => {
      failures.push([error, event]);
      return Promise.resolve();
    });
    const event = { ...CHAT, code: "quota_exhausted" } as const;

    await reporter.report(event);
    expect(failures).toEqual([[new Error("mongo down"), event]]);
  });

  it("keeps the outcome of the reply when the event cannot be recorded", async () => {
    const world = new ReplyWorld({ limits: { replies: 0 } });
    world.errors.failure = new Error("mongo down");
    expect(await world.replyTo([human("m1", 1)], 1)).toBe("no-quota");
  });
});
