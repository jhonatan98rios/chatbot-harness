import type { QuotaPolicy } from "../../src/services/chat-message-service.ts";
import { InMemoryUsageRepository } from "./in-memory-usage-repository.ts";

/** Quota policy for tests: a large limit unless given, and a fresh in-memory counter. */
export function quotaPolicy(limitTokens = 1_000_000): QuotaPolicy {
  return { usage: new InMemoryUsageRepository(), limitTokens, reserveOutputTokens: 1024 };
}
