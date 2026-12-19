import { describe, expect, it } from "bun:test";
import type { ProcessOutcome } from "../../src/controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../../src/services/chat-message-service.ts";
import { TenantBoundHandler } from "../../src/infra/tenant-bound-handler.ts";
import type { MessageHandler } from "../../src/infra/sqs-poller.ts";

class RecordingHandler implements MessageHandler {
  readonly bodies: string[] = [];
  handle(body: string): Promise<ProcessOutcome> {
    this.bodies.push(body);
    return Promise.resolve({ status: "answered" });
  }
}

const ack: Acknowledge = () => Promise.resolve();

describe("TenantBoundHandler", () => {
  it("passes a message of its own tenant to the inner handler", async () => {
    const inner = new RecordingHandler();
    const handler = new TenantBoundHandler("tenant-a", inner);
    await handler.handle(JSON.stringify({ tenantId: "tenant-a" }), ack);
    expect(inner.bodies).toHaveLength(1);
  });

  it("rejects a message that names another tenant without processing it", async () => {
    const inner = new RecordingHandler();
    const handler = new TenantBoundHandler("tenant-a", inner);
    const outcome = await handler.handle(JSON.stringify({ tenantId: "tenant-b" }), ack);
    expect(outcome.status).toBe("rejected");
    expect(inner.bodies).toHaveLength(0);
  });

  it("passes a body that is not JSON to the inner handler, which rejects it", async () => {
    const inner = new RecordingHandler();
    const handler = new TenantBoundHandler("tenant-a", inner);
    await handler.handle("not json", ack);
    expect(inner.bodies).toEqual(["not json"]);
  });

  it("passes a body without tenantId to the inner handler, which validates it", async () => {
    const inner = new RecordingHandler();
    const handler = new TenantBoundHandler("tenant-a", inner);
    await handler.handle(JSON.stringify({ chatId: "c" }), ack);
    expect(inner.bodies).toHaveLength(1);
  });
});
