import { describe, expect, it } from "bun:test";
import { createHarness, HARNESS_NAME } from "../src/index.ts";
import { InMemoryChatHistoryRepository } from "../src/repositories/in-memory-chat-history-repository.ts";
import { MEDIA_NOTICE } from "../src/services/chat-reply-service.ts";
import { FakeInference } from "./support/fake-inference.ts";
import { FakeSummarizer } from "./support/fake-summarizer.ts";
import { DEBOUNCE_MS, HarnessWorld, RETRY_POLICY, tenantOf } from "./support/harness-world.ts";
import { InMemoryTenantRepository } from "./support/in-memory-tenant-repository.ts";
import { InMemoryUsageRepository } from "./support/in-memory-usage-repository.ts";
import { everyWindow } from "./support/quota-limits.ts";
import { RecordingErrorEvents } from "./support/recording-error-events.ts";
import { RecordingReplySender } from "./support/recording-reply-sender.ts";

const T = "tenant-a";
const C = "chat-1";

describe("entrypoint", () => {
  it("exports the harness name", () => {
    expect(HARNESS_NAME).toBe("bun-harness");
  });

  it("uses the real clock when none is injected", async () => {
    const repository = new InMemoryChatHistoryRepository();
    const { controller, replier } = createHarness({
      repository,
      schedule: repository,
      debounceMs: DEBOUNCE_MS,
      retryPolicy: RETRY_POLICY,
      onReplyFailure: () => Promise.resolve(),
      tenants: new InMemoryTenantRepository([tenantOf(T)]),
      usage: new InMemoryUsageRepository(),
      quota: { limits: everyWindow(), chatLimits: everyWindow() },
      summarizer: new FakeSummarizer(),
      compactionThresholdBytes: 1_000_000,
      forcedCut: { maxBytes: 2_000_000, onCut: () => undefined },
      inference: new FakeInference(),
      sender: new RecordingReplySender(),
      errors: new RecordingErrorEvents().reporter,
    });
    await controller.handle(new HarnessWorld([]).body(T, C, "m1"), () => Promise.resolve());

    expect(await replier.replyNext(T)).toBe(false);
    const claim = await repository.claimDue(T, Date.now() + DEBOUNCE_MS, Infinity);
    expect(claim?.chatId).toBe(C);
  });
});

describe("debounce end to end (D71)", () => {
  it("answers a burst once, 10 s after its last message", async () => {
    const world = new HarnessWorld([tenantOf(T)]);
    const harness = world.harness();

    expect(await world.receive(harness, T, C, "m1")).toBe("scheduled");
    world.now += 6_000;
    await world.receive(harness, T, C, "m2");
    world.now += 6_000;
    await world.receive(harness, T, C, "m3");
    world.now += DEBOUNCE_MS - 1;
    expect(await harness.replier.replyNext(T)).toBe(false);

    world.now += 1;
    expect(await harness.replier.replyNext(T)).toBe(true);
    expect(await harness.replier.replyNext(T)).toBe(false);

    expect(world.inference.requests).toHaveLength(1);
    expect(world.summarizer.calls).toHaveLength(0);
    expect(world.sender.sent).toEqual([{ tenantId: T, chatId: C, replyTo: "m3", text: "answer" }]);
    const stored = await world.repository.findChat(T, C);
    expect(stored.at(-1)).toMatchObject({ answers: ["m1", "m2", "m3"], delivery: "sent" });
  });

  it("does not postpone or repeat a reply because of a redelivered message", async () => {
    const world = new HarnessWorld([tenantOf(T)]);
    const harness = world.harness();
    await world.receive(harness, T, C, "m1");
    world.now += DEBOUNCE_MS;
    await world.receive(harness, T, C, "m1");

    expect(await harness.replier.replyNext(T)).toBe(true);
    await world.receive(harness, T, C, "m1");
    world.now += DEBOUNCE_MS;
    expect(await harness.replier.replyNext(T)).toBe(false);
    expect(world.sender.sent).toHaveLength(1);
  });
});

describe("debounce state (D71)", () => {
  it("answers after a restart, from what is stored", async () => {
    const world = new HarnessWorld([tenantOf(T)]);
    await world.receive(world.harness(), T, C, "m1");
    world.now += DEBOUNCE_MS;

    expect(await world.harness().replier.replyNext(T)).toBe(true);
    expect(world.sender.sent).toHaveLength(1);
  });

  it("answers each chat on its own schedule", async () => {
    const world = new HarnessWorld([tenantOf(T)]);
    const harness = world.harness();
    await world.receive(harness, T, "chat-1", "m1");
    world.now += 5_000;
    await world.receive(harness, T, "chat-2", "m2");
    world.now += 5_000;

    await harness.replier.replyNext(T);
    expect(await harness.replier.replyNext(T)).toBe(false);
    expect(world.sender.sent.map((reply) => reply.chatId)).toEqual(["chat-1"]);
    world.now += 5_000;
    await harness.replier.replyNext(T);
    expect(world.sender.sent.map((reply) => reply.chatId)).toEqual(["chat-1", "chat-2"]);
  });
});

describe("media end to end (D75)", () => {
  it("answers an audio from the queue with the notice, after the debounce", async () => {
    const world = new HarnessWorld([tenantOf(T)]);
    const harness = world.harness();
    const timestamp = Math.floor(world.now / 1000);
    const body = { tenantId: T, chatId: C, messageId: "m1", timestamp, type: "audio" };

    const outcome = await harness.controller.handle(JSON.stringify(body), () => Promise.resolve());
    expect(outcome.status).toBe("scheduled");
    world.now += DEBOUNCE_MS;
    expect(await harness.replier.replyNext(T)).toBe(true);

    expect(world.sender.sent.map((sent) => sent.text)).toEqual([MEDIA_NOTICE]);
  });
});
