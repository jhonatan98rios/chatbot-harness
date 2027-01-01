import { gateFor } from "../domain/tenant-gate.ts";
import type {
  ClaimedChat,
  ReplyScheduleRepository,
} from "../repositories/reply-schedule-repository.ts";
import type { TenantRepository } from "../repositories/tenant-repository.ts";
import type { DueChat, ReplyOutcome } from "./chat-reply-service.ts";
import type { ErrorReporter } from "./error-reporter.ts";

/** Limits of one attempt to answer a chat, and of its retries. */
export interface ReplyRetryPolicy {
  /** How long a claim lasts. Longer than the worst-case attempt (D48). */
  readonly lockMs: number;
  /** Wait before the next attempt after a failure. */
  readonly retryMs: number;
  /** Attempts before the reply is given up (D30). */
  readonly maxAttempts: number;
}

/** A failed attempt. `gaveUp`: no other attempt follows; the owner must be alerted (D30). */
export interface ReplyFailure {
  readonly tenantId: string;
  readonly chatId: string;
  readonly attempts: number;
  readonly gaveUp: boolean;
  readonly error: unknown;
}

export interface DueChatReplierDeps {
  readonly schedule: ReplyScheduleRepository;
  readonly tenants: TenantRepository;
  readonly replies: { reply(chat: DueChat): Promise<ReplyOutcome> };
  readonly now: () => number;
  readonly policy: ReplyRetryPolicy;
  readonly onFailure: (failure: ReplyFailure) => Promise<void>;
  readonly errors: ErrorReporter;
}

/**
 * Answers the chats whose debounce ended (D71). All state is in the chat document: if the process
 * dies while answering, the claim expires and the chat is claimed again.
 */
export class DueChatReplier {
  constructor(private readonly deps: DueChatReplierDeps) {}

  /** Answers one due chat of the tenant. False when there is none. */
  async replyNext(tenantId: string): Promise<boolean> {
    const { schedule, now, policy } = this.deps;
    const claimedAt = now();
    const claim = await schedule.claimDue(tenantId, claimedAt, claimedAt + policy.lockMs);
    if (claim === undefined) {
      return false;
    }
    try {
      if (await this.answer(claim)) {
        await schedule.complete(claim);
      } else {
        await schedule.retry(claim, now() + policy.retryMs);
      }
    } catch (error: unknown) {
      await this.fail(claim, error);
    }
    return true;
  }

  /** False when another worker is still on the chat, so it must be checked again. */
  private async answer(claim: ClaimedChat): Promise<boolean> {
    if (claim.attempts > this.deps.policy.maxAttempts) {
      throw new Error("earlier attempts did not finish");
    }
    // Checked again here: the tenant can change after its message was stored (D58).
    const tenant = await this.deps.tenants.findById(claim.tenantId);
    if (tenant === null || gateFor(tenant) !== "process") {
      return true;
    }
    const { systemPrompt } = tenant;
    if (systemPrompt.trim() === "") {
      // Without it, the model would speak for the business knowing nothing about it.
      throw new Error("tenant has no system prompt");
    }
    const { tenantId, chatId, pendingSince } = claim;
    const outcome = await this.deps.replies.reply({ tenantId, chatId, pendingSince, systemPrompt });
    return outcome !== "in-progress";
  }

  private async fail(claim: ClaimedChat, error: unknown): Promise<void> {
    const { schedule, now, policy, onFailure, errors } = this.deps;
    const { tenantId, chatId, attempts } = claim;
    const gaveUp = attempts >= policy.maxAttempts;
    await onFailure({ tenantId, chatId, attempts, gaveUp, error });
    if (gaveUp) await errors.report({ tenantId, chatId, code: "reply_attempts_exhausted" });
    // Given up, the messages stay stored. The next one of the chat schedules a reply to all (D60).
    await (gaveUp ? schedule.complete(claim) : schedule.retry(claim, now() + policy.retryMs));
  }
}
