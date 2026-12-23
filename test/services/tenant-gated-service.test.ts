import { describe, expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import type { HumanEntry } from "../../src/domain/chat-entry.ts";
import type { Tenant } from "../../src/domain/tenant.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import { ChatMessageService } from "../../src/services/chat-message-service.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import { TenantGatedService } from "../../src/services/tenant-gated-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { FakeInference } from "../support/fake-inference.ts";
import { InMemoryTenantRepository } from "../support/in-memory-tenant-repository.ts";
import { RecordingReplySender } from "../support/recording-reply-sender.ts";
import { quotaPolicy } from "../support/quota-policy.ts";
import { noCompaction } from "../support/no-compaction.ts";

const tenant: Tenant = {
  tenantId: "tenant-a",
  slug: "client-a",
  status: "active",
  billingStatus: "active",
  systemPrompt: "prompt",
  systemPromptVersion: 1,
  updatedAt: 1,
};

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    tenantId: "tenant-a",
    chatId: "chat-1",
    messageId: "msg-1",
    receivedAt: 1_700_000_000_000,
    text: "hello",
    ...overrides,
  };
}

/** Acknowledge that counts its calls. */
function countingAck(): { ack: Acknowledge; count: () => number } {
  let calls = 0;
  return {
    ack: () => {
      calls += 1;
      return Promise.resolve();
    },
    count: () => calls,
  };
}

function setup(tenants: readonly Tenant[]) {
  const repository = new InMemoryChatHistoryRepository();
  const inference = new FakeInference("answer");
  const sender = new RecordingReplySender();
  const inner = new ChatMessageService({
    repository,
    inference,
    sender,
    now: () => 5,
    quota: quotaPolicy(),
    compactor: noCompaction,
  });
  const service = new TenantGatedService(new InMemoryTenantRepository(tenants), repository, inner);
  return { repository, inference, sender, service };
}

describe("TenantGatedService", () => {
  it("processes an active tenant with active billing, as before", async () => {
    const { inference, sender, service } = setup([tenant]);
    const { ack, count } = countingAck();
    expect(await service.handle(message(), ack)).toBe("answered");
    expect(inference.requests).toHaveLength(1);
    expect(sender.sent).toHaveLength(1);
    expect(count()).toBe(1);
  });

  it("discards a message of a tenant that is not active: acknowledged, nothing stored, no reply", async () => {
    const { repository, inference, sender, service } = setup([{ ...tenant, status: "suspended" }]);
    const { ack, count } = countingAck();
    expect(await service.handle(message(), ack)).toBe("discarded");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
    expect(inference.requests).toHaveLength(0);
    expect(sender.sent).toHaveLength(0);
  });

  it("discards a message of an unknown tenant", async () => {
    const { repository, service } = setup([]);
    expect(await service.handle(message(), () => Promise.resolve())).toBe("discarded");
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
  });

  it("stores only, with no inference and no reply, when billing is not active", async () => {
    const { repository, inference, sender, service } = setup([
      { ...tenant, billingStatus: "past_due" },
    ]);
    const { ack, count } = countingAck();
    expect(await service.handle(message(), ack)).toBe("stored-no-billing");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
      { role: "human", messageId: "msg-1", text: "hello", receivedAt: 1_700_000_000_000 },
    ]);
    expect(inference.requests).toHaveLength(0);
    expect(sender.sent).toHaveLength(0);
  });

  it("stores a redelivered message only once", async () => {
    const { repository, service } = setup([{ ...tenant, billingStatus: "past_due" }]);
    await service.handle(message(), () => Promise.resolve());
    await service.handle(message(), () => Promise.resolve());
    expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
  });
});

/** Gateway over a repository whose human append is `append`, with the inner service on `repository`. */
function gatedWithAppend(
  repository: InMemoryChatHistoryRepository,
  append: InMemoryChatHistoryRepository["appendHumanIfAbsent"],
): TenantGatedService {
  const inner = new ChatMessageService({
    repository,
    inference: new FakeInference(),
    sender: new RecordingReplySender(),
    now: () => 5,
    quota: quotaPolicy(),
    compactor: noCompaction,
  });
  return new TenantGatedService(
    new InMemoryTenantRepository([{ ...tenant, billingStatus: "past_due" }]),
    { appendHumanIfAbsent: append },
    inner,
  );
}

describe("TenantGatedService append failures", () => {
  it("does not acknowledge when the append fails, so the message is redelivered", async () => {
    const service = gatedWithAppend(new InMemoryChatHistoryRepository(), () =>
      Promise.reject(new Error("mongo down")),
    );
    const { ack, count } = countingAck();
    const error = await failureOf(service.handle(message(), ack));
    expect(error).toBeInstanceOf(Error);
    expect(count()).toBe(0);
  });

  it("stores the message on redelivery after an earlier failed append", async () => {
    const repository = new InMemoryChatHistoryRepository();
    let attempts = 0;
    const service = gatedWithAppend(
      repository,
      (tenantId: string, chatId: string, entry: HumanEntry) => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("mongo down"));
        return repository.appendHumanIfAbsent(tenantId, chatId, entry);
      },
    );
    const { ack, count } = countingAck();
    await failureOf(service.handle(message(), ack));
    expect(await service.handle(message(), ack)).toBe("stored-no-billing");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
  });
});
