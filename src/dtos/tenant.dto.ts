import { z } from "zod";
import type { Tenant } from "../domain/tenant.ts";

/**
 * The slug becomes part of the queue name `harness-<slug>.fifo`, so it is limited to
 * lowercase letters, digits and hyphens (D50).
 */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,49}$/;

/** Shape of a tenant document in the `tenants` collection (tenants.md §2). */
const tenantDto = z.object({
  tenantId: z.string().min(1).max(128),
  slug: z.string().regex(SLUG_PATTERN, "must be 1-50 lowercase letters, digits or hyphens"),
  status: z.string().min(1).max(64),
  billingStatus: z.string().min(1).max(64),
  systemPrompt: z.string(),
  systemPromptVersion: z.number().int().nonnegative(),
  queueUrl: z.string().min(1).optional(),
  queueArn: z.string().min(1).optional(),
  updatedAt: z.date(),
});

export type TenantParseResult =
  | { readonly ok: true; readonly value: Tenant }
  | { readonly ok: false; readonly issues: readonly string[] };

function accepted(value: Tenant): TenantParseResult {
  return { ok: true, value };
}

function rejected(issues: readonly string[]): TenantParseResult {
  return { ok: false, issues };
}

export function parseTenant(raw: unknown): TenantParseResult {
  const result = tenantDto.safeParse(raw);
  if (!result.success) {
    return rejected(
      result.error.issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`),
    );
  }
  const { updatedAt, ...fields } = result.data;
  return accepted({ ...fields, updatedAt: updatedAt.getTime() });
}
