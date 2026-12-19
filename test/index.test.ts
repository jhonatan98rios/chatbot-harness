import { describe, expect, it } from "bun:test";
import { createHarness, HARNESS_NAME } from "../src/index.ts";
import { InMemoryChatHistoryRepository } from "../src/repositories/in-memory-chat-history-repository.ts";
import { FakeInference } from "./support/fake-inference.ts";
import { InMemoryTenantRepository } from "./support/in-memory-tenant-repository.ts";
import { InMemoryUsageRepository } from "./support/in-memory-usage-repository.ts";
import { FakeSummarizer } from "./support/fake-summarizer.ts";
import type { Tenant } from "../src/domain/tenant.ts";
import { RecordingReplySender } from "./support/recording-reply-sender.ts";

const QUOTA = { limitTokens: 1_000_000, reserveOutputTokens: 1024 };

const activeTenant: Tenant = {
  tenantId: "tenant-a",
  slug: "client-a",
  status: "active",
  billingStatus: "active",
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  queueUrl: "https://q/a",
  updatedAt: 1,
};

describe("entrypoint", () => {
  it("exports the harness name", () => {
    expect(HARNESS_NAME).toBe("bun-harness");
  });
});

describe("createHarness", () => {
  it("wires the controller to a service that answers valid messages", async () => {
    const repository = new InMemoryChatHistoryRepository();
    const inference = new FakeInference("answer");
    const sender = new RecordingReplySender();
    const tenants = new InMemoryTenantRepository([activeTenant]);
    const { controller } = createHarness({
      repository,
      tenants,
      usage: new InMemoryUsageRepository(),
      quota: QUOTA,
      summarizer: new FakeSummarizer(),
      compactionThresholdBytes: 1_000_000,
      inference,
      sender,
      now: () => 5,
    });
    const body = JSON.stringify({
      tenantId: "tenant-a",
      chatId: "chat-1",
      messageId: "msg-1",
      timestamp: 1_700_000_000,
      text: "hello",
    });

    const outcome = await controller.handle(body, () => Promise.resolve());

    expect(outcome).toEqual({ status: "answered" });
    expect(sender.sent.map((reply) => reply.text)).toEqual(["answer"]);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
      { role: "human", messageId: "msg-1", text: "hello", receivedAt: 1_700_000_000_000 },
      { role: "assistant", replyTo: "msg-1", text: "answer", receivedAt: 5, delivery: "sent" },
    ]);
  });

  it("uses the real clock when none is injected", () => {
    const { service } = createHarness({
      repository: new InMemoryChatHistoryRepository(),
      tenants: new InMemoryTenantRepository(),
      usage: new InMemoryUsageRepository(),
      quota: QUOTA,
      summarizer: new FakeSummarizer(),
      compactionThresholdBytes: 1_000_000,
      inference: new FakeInference(),
      sender: new RecordingReplySender(),
    });
    expect(service).toBeDefined();
  });
});
