import { describe, expect, it } from "bun:test";
import { SqsMessageController } from "../../src/controllers/sqs-message-controller.ts";
import type { InboundMessage } from "../../src/domain/inbound-message.ts";
import type { InboundService } from "../../src/services/inbound-service.ts";

const validBody = JSON.stringify({
  tenantId: "tenant-a",
  chatId: "chat-1",
  messageId: "msg-1",
  timestamp: 1_700_000_000,
  text: "hello",
});

function setup(): { handled: InboundMessage[]; controller: SqsMessageController } {
  const handled: InboundMessage[] = [];
  const service: InboundService = {
    handle: async (message, acknowledge) => {
      handled.push(message);
      await acknowledge();
      return "scheduled";
    },
  };
  return { handled, controller: new SqsMessageController(service) };
}

const noAck = (): Promise<void> => Promise.resolve();

describe("SqsMessageController", () => {
  it("hands a valid message to the service and reports its outcome", async () => {
    const { handled, controller } = setup();
    let acknowledged = 0;

    const outcome = await controller.handle(validBody, () => {
      acknowledged += 1;
      return Promise.resolve();
    });

    expect(outcome).toEqual({ status: "scheduled" });
    expect(acknowledged).toBe(1);
    expect(handled).toEqual([
      {
        tenantId: "tenant-a",
        chatId: "chat-1",
        messageId: "msg-1",
        receivedAt: 1_700_000_000_000,
        text: "hello",
      },
    ]);
  });

  it("rejects a body that is not JSON and handles nothing", async () => {
    const { handled, controller } = setup();

    const outcome = await controller.handle("{not json", noAck);

    expect(outcome).toEqual({ status: "rejected", issues: ["body: not valid JSON"] });
    expect(handled).toEqual([]);
  });

  it("rejects valid JSON that breaks the contract and handles nothing", async () => {
    const { handled, controller } = setup();

    const outcome = await controller.handle(JSON.stringify({ tenantId: "tenant-a" }), noAck);

    expect(outcome.status).toBe("rejected");
    expect(handled).toEqual([]);
  });
});
