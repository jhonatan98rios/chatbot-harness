import { describe, expect, it } from "bun:test";
import { createHarness } from "../src/index.ts";
import type { Tenant } from "../src/domain/tenant.ts";
import { InMemoryChatHistoryRepository } from "../src/repositories/in-memory-chat-history-repository.ts";
import { FakeInference } from "./support/fake-inference.ts";
import { FakeSummarizer } from "./support/fake-summarizer.ts";
import { InMemoryTenantRepository } from "./support/in-memory-tenant-repository.ts";
import { InMemoryUsageRepository } from "./support/in-memory-usage-repository.ts";
import { RecordingReplySender } from "./support/recording-reply-sender.ts";

const tenantOf = (tenantId: string, overrides: Partial<Tenant> = {}): Tenant => ({
  tenantId,
  slug: tenantId,
  status: "active",
  billingStatus: "active",
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  queueUrl: `https://q/${tenantId}`,
  updatedAt: 1,
  ...overrides,
});

const body = (tenantId: string, chatId: string, messageId: string) =>
  JSON.stringify({
    tenantId,
    chatId,
    messageId,
    timestamp: 1_700_000_000,
    text: `hi ${messageId}`,
  });

/** Shared state across harness instances, so a test can change the quota between deliveries. */
function world(tenants: Tenant[], limitTokens = 1_000_000) {
  const state = {
    repository: new InMemoryChatHistoryRepository(),
    tenants: new InMemoryTenantRepository(tenants),
    usage: new InMemoryUsageRepository(),
    inference: new FakeInference("answer"),
    sender: new RecordingReplySender(),
  };
  const harness = (limit = limitTokens) =>
    createHarness({
      ...state,
      quota: { limitTokens: limit, reserveOutputTokens: 10 },
      summarizer: new FakeSummarizer(),
      compactionThresholdBytes: 1_000_000,
      now: () => 5,
    });
  return { state, harness };
}

const ack = () => Promise.resolve();

describe("tenant isolation", () => {
  it("keeps the same chatId separate between tenants", async () => {
    const { state, harness } = world([tenantOf("tenant-a"), tenantOf("tenant-b")]);
    const { controller } = harness();

    await controller.handle(body("tenant-a", "chat-1", "m1"), ack);

    expect(await state.repository.findChat("tenant-b", "chat-1")).toEqual([]);
    expect(state.sender.sent.map((reply) => reply.tenantId)).toEqual(["tenant-a"]);
  });
});

describe("gateway end-to-end", () => {
  it("discards messages from an inactive tenant", async () => {
    const { state, harness } = world([tenantOf("tenant-a", { status: "suspended" })]);

    await harness().controller.handle(body("tenant-a", "chat-1", "m1"), ack);

    expect(await state.repository.findChat("tenant-a", "chat-1")).toEqual([]);
    expect(state.sender.sent).toEqual([]);
    expect(state.inference.requests).toEqual([]);
  });

  it("stores only, without reply, when billing is not active", async () => {
    const { state, harness } = world([tenantOf("tenant-a", { billingStatus: "past_due" })]);

    await harness().controller.handle(body("tenant-a", "chat-1", "m1"), ack);

    expect(await state.repository.findChat("tenant-a", "chat-1")).toEqual([
      { role: "human", messageId: "m1", text: "hi m1", receivedAt: 1_700_000_000_000 },
    ]);
    expect(state.sender.sent).toEqual([]);
    expect(state.inference.requests).toEqual([]);
  });

  it("sends no reply on redelivery without quota", async () => {
    const { state, harness } = world([tenantOf("tenant-a")], 0);
    const { controller } = harness();

    await controller.handle(body("tenant-a", "chat-1", "m1"), ack);
    await controller.handle(body("tenant-a", "chat-1", "m1"), ack);

    expect(state.sender.sent).toEqual([]);
    expect(state.inference.requests).toEqual([]);
  });

  it("answers the whole backlog once quota returns", async () => {
    const { state, harness } = world([tenantOf("tenant-a")], 0);
    await harness(0).controller.handle(body("tenant-a", "chat-1", "m1"), ack);
    await harness(0).controller.handle(body("tenant-a", "chat-1", "m2"), ack);

    await harness(1_000_000).controller.handle(body("tenant-a", "chat-1", "m3"), ack);

    const last = state.inference.requests.at(-1);
    const texts = last?.messages.map((message) => message.text) ?? [];
    expect(texts).toHaveLength(2);
    expect(texts[0]).toStartWith("Summary of the earlier conversation:");
    expect(texts[1]).toBe("hi m3");
    expect(state.sender.sent.map((reply) => reply.replyTo)).toEqual(["m3"]);
  });
});
