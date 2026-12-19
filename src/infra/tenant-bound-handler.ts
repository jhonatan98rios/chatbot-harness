import type { ProcessOutcome } from "../controllers/sqs-message-controller.ts";
import type { Acknowledge } from "../services/chat-message-service.ts";
import type { MessageHandler } from "./sqs-poller.ts";

/**
 * Binds a handler to the tenant that owns the queue the message arrived on (tenants.md §7).
 * A message whose `tenantId` names another tenant is rejected before any processing, so the
 * queue, not the message content, decides the tenant. A body that is not JSON is passed on,
 * and the controller rejects it.
 */
export class TenantBoundHandler implements MessageHandler {
  constructor(
    private readonly tenantId: string,
    private readonly inner: MessageHandler,
  ) {}

  async handle(body: string, acknowledge: Acknowledge): Promise<ProcessOutcome> {
    const claimed = claimedTenantId(body);
    if (claimed !== undefined && claimed !== this.tenantId) {
      return { status: "rejected", issues: ["tenantId: does not match the queue's tenant"] };
    }
    return this.inner.handle(body, acknowledge);
  }
}

function claimedTenantId(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && "tenantId" in parsed
      ? parsed.tenantId
      : undefined;
  } catch {
    return undefined;
  }
}
