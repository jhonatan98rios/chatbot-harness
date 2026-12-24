import { describe, expect, it } from "bun:test";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import { InMemoryChatHistoryRepository } from "../../src/repositories/in-memory-chat-history-repository.ts";
import type { Acknowledge } from "../../src/services/inbound-service.ts";
import { MessageIntakeService } from "../../src/services/message-intake-service.ts";
import { failureOf } from "../support/failure-of.ts";
import { tenantOf } from "../support/harness-world.ts";
import { InMemoryTenantRepository } from "../support/in-memory-tenant-repository.ts";

const tenant = tenantOf("tenant-a");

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

const NOW = 50_000;
const DEBOUNCE_MS = 10_000;

function setup(tenants = [tenant], repository = new InMemoryChatHistoryRepository()) {
  const service = new MessageIntakeService({
    tenants: new InMemoryTenantRepository(tenants),
    repository,
    now: () => NOW,
    debounceMs: DEBOUNCE_MS,
  });
  return { repository, service, ...countingAck() };
}

describe("MessageIntakeService", () => {
  it("stores the message, schedules the reply and acknowledges", async () => {
    const { repository, service, ack, count } = setup();

    expect(await service.handle(message(), ack)).toBe("scheduled");

    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([
      { role: "human", messageId: "msg-1", text: "hello", receivedAt: 1_700_000_000_000 },
    ]);
    const due = NOW + DEBOUNCE_MS;
    expect(await repository.claimDue("tenant-a", due - 1, due * 2)).toBeUndefined();
    expect(await repository.claimDue("tenant-a", due, due * 2)).toMatchObject({
      chatId: "chat-1",
      pendingSince: 1_700_000_000_000,
    });
  });

  it.each([
    ["is not active", [{ ...tenant, status: "suspended" }]],
    ["is unknown", []],
  ])("discards a message whose tenant %s: acknowledged, nothing stored", async (_, tenants) => {
    const { repository, service, ack, count } = setup(tenants);
    expect(await service.handle(message(), ack)).toBe("discarded");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toEqual([]);
  });

  it("stores only, with no reply scheduled, when billing is not active", async () => {
    const { repository, service, ack, count } = setup([{ ...tenant, billingStatus: "past_due" }]);
    expect(await service.handle(message(), ack)).toBe("stored-no-billing");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
    expect(await repository.claimDue("tenant-a", Infinity, Infinity)).toBeUndefined();
  });

  it("stores a redelivered message only once, and acknowledges both copies", async () => {
    const { repository, service, ack, count } = setup();
    await service.handle(message(), ack);
    expect(await service.handle(message(), ack)).toBe("scheduled");
    expect(count()).toBe(2);
    expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
  });

  it("does not acknowledge when the append fails, and stores the redelivered copy", async () => {
    const { repository, service, ack, count } = setup();
    const original = repository.appendHumanIfAbsent.bind(repository);
    repository.appendHumanIfAbsent = () => Promise.reject(new Error("mongo down"));
    expect(await failureOf(service.handle(message(), ack))).toEqual(new Error("mongo down"));
    expect(count()).toBe(0);

    repository.appendHumanIfAbsent = original;
    expect(await service.handle(message(), ack)).toBe("scheduled");
    expect(count()).toBe(1);
    expect(await repository.findChat("tenant-a", "chat-1")).toHaveLength(1);
  });
});
