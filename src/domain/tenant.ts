/** A tenant as the harness sees it. Written by the admin system, read here (tenants.md §2). */
export interface Tenant {
  readonly tenantId: string;
  /** Unique and immutable (D50). Used in the queue name. */
  readonly slug: string;
  readonly status: string;
  readonly billingStatus: string;
  readonly systemPrompt: string;
  readonly systemPromptVersion: number;
  /** Absent until the admin system has provisioned the tenant's queue. */
  readonly queueUrl?: string;
  readonly queueArn?: string;
  /** Epoch milliseconds. */
  readonly updatedAt: number;
}
