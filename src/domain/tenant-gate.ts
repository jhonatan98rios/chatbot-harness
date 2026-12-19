import type { Tenant } from "./tenant.ts";

/**
 * What the harness does with a message before any processing (tenants.md §6, D59).
 * - `discard`: tenant missing or not active. Acknowledge, store nothing, no reply.
 * - `store-only`: billing not active. Persist the human message, no reply, no inference.
 * - `process`: answer the message.
 */
export type GateDecision = "discard" | "store-only" | "process";

/** Value of `status` and `billingStatus` that lets the harness process a tenant. */
const ACTIVE = "active";

export function gateFor(tenant: Tenant | null): GateDecision {
  if (tenant?.status !== ACTIVE) return "discard";
  if (tenant.billingStatus !== ACTIVE) return "store-only";
  return "process";
}
