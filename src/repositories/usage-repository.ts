/**
 * Port for the tenant's quota counter. One counter per tenant and period (tenants.md §3, D72).
 * Written only by the harness. Every call is scoped by `tenantId`.
 *
 * The adapter must make `reserve` atomic: the check and the increment happen in one
 * conditional write, so concurrent messages never pass the limit together (D58).
 */
export interface UsageRepository {
  /**
   * Adds `tokens` to the counter only if the result stays at or below `limit`.
   * Returns false and changes nothing when it would exceed the limit.
   */
  reserve(tenantId: string, period: string, tokens: number, limit: number): Promise<boolean>;
  /**
   * Adds a signed correction to the counter. Used to record actual tokens after a call
   * (positive or negative difference from the reserved amount) and to refund a failed one
   * (D62). Does not check the limit.
   */
  adjust(tenantId: string, period: string, delta: number): Promise<void>;
  /** Tokens consumed so far in the period. Zero when nothing was recorded. */
  consumed(tenantId: string, period: string): Promise<number>;
}
