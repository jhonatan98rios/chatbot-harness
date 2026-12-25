import type { Collection } from "mongodb";
import { DEV_SYSTEM_PROMPT } from "./dev-system-prompt.ts";

/** Tenant id of the development seed. Its slug follows the LocalStack queue naming (D57). */
export const DEV_TENANT_ID = "tenant-a";
const DEV_TENANT_SLUG = "client-a";

/** Resolves a queue name to its URL and ARN. The AWS SDK adapter lives in the CLI entrypoint. */
export interface QueueResolver {
  resolve(queueName: string): Promise<{ readonly queueUrl: string; readonly queueArn: string }>;
}

/**
 * Creates or refreshes the development tenant that points at an existing LocalStack queue (D57).
 * Development only: in production the admin system writes tenant documents (tenants.md §5).
 * Idempotent: running it again updates the same document.
 */
export async function seedDevTenant(
  tenants: Collection,
  resolver: QueueResolver,
  queueName: string,
  now: number,
): Promise<void> {
  const queue = await resolver.resolve(queueName);
  await tenants.updateOne(
    { tenantId: DEV_TENANT_ID },
    {
      $set: {
        tenantId: DEV_TENANT_ID,
        slug: DEV_TENANT_SLUG,
        status: "active",
        billingStatus: "active",
        systemPrompt: DEV_SYSTEM_PROMPT,
        systemPromptVersion: 1,
        queueUrl: queue.queueUrl,
        queueArn: queue.queueArn,
        updatedAt: new Date(now),
      },
    },
    { upsert: true },
  );
}
