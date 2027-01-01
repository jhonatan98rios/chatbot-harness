import { quotaTokens, type QuotaLimits, type QuotaPeriods, type Usage } from "../domain/quota.ts";
import type { ChatRef } from "../repositories/chat-history-repository.ts";
import type { UsageRepository } from "../repositories/usage-repository.ts";
import type { ErrorReporter } from "./error-reporter.ts";

/** Quota of a tenant, and the part of it that each of its chats can use (D74). */
export interface QuotaPolicy {
  readonly limits: QuotaLimits;
  readonly chatLimits: QuotaLimits;
}

/** Result of a billed model call. */
export interface ModelCall {
  /** Empty or undefined when the call gave nothing that can be used. */
  readonly text: string | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Runs a model call that consumes the quota of a tenant and of one of its chats (D58, D62, D74), and
 * records what it used.
 *
 * The reservation lives only inside `run`, so no caller can forget to return it.
 */
export class QuotaGuard {
  constructor(
    private readonly usage: UsageRepository,
    private readonly policy: QuotaPolicy,
    private readonly errors: ErrorReporter,
  ) {}

  /**
   * Reserves `most` for the chat and the tenant, runs `call`, and corrects the reservation to what
   * was used. Resolves with undefined, without running `call`, when a limit does not allow it.
   *
   * A call that rejects reported no usage, so its reservation is returned (D62). A call that was
   * billed but has no usable text keeps its tokens charged, and only its reply is returned: whoever
   * caused it can repeat it, and uncharged it would have no limit (D73).
   */
  async run<T extends ModelCall>(
    chat: ChatRef,
    periods: QuotaPeriods,
    most: Usage,
    call: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!(await this.reserve(chat, periods, most))) {
      // A summary that does not run is not a missing reply.
      if (most.replies > 0) await this.refuse(chat, periods);
      return undefined;
    }
    let result: T;
    try {
      result = await call();
    } catch (error: unknown) {
      await this.correct(chat, periods, most, NOTHING);
      throw error;
    }
    // Outside the try: if this write fails, the reservation must not be returned on top of it.
    const { text, inputTokens, outputTokens } = result;
    const replies = text === undefined || text === "" ? 0 : most.replies;
    const used = { replies, tokens: quotaTokens(inputTokens, outputTokens) };
    // The history first: if the process stops here, the real usage is kept, and the quota only has
    // more reserved than used.
    await this.usage.record(chat, periods.day, { ...used, refused: 0, inputTokens, outputTokens });
    await this.correct(chat, periods, most, used);
    return result;
  }

  private async refuse({ tenantId, chatId }: ChatRef, periods: QuotaPeriods): Promise<void> {
    await this.usage.record({ tenantId, chatId }, periods.day, { ...NOTHING, refused: 1 });
    await this.errors.report({ tenantId, chatId, code: "quota_exhausted" });
  }

  private async reserve(chat: ChatRef, periods: QuotaPeriods, most: Usage): Promise<boolean> {
    const { limits, chatLimits } = this.policy;
    if (!(await this.usage.reserve(chat, periods, most, chatLimits))) {
      return false;
    }
    if (await this.usage.reserve({ tenantId: chat.tenantId }, periods, most, limits)) {
      return true;
    }
    await this.usage.adjust(chat, periods, difference(NOTHING, most));
    return false;
  }

  private async correct(
    chat: ChatRef,
    periods: QuotaPeriods,
    reserved: Usage,
    used: Usage,
  ): Promise<void> {
    const delta = difference(used, reserved);
    await this.usage.adjust({ tenantId: chat.tenantId }, periods, delta);
    await this.usage.adjust(chat, periods, delta);
  }
}

const NOTHING = { replies: 0, refused: 0, tokens: 0, inputTokens: 0, outputTokens: 0 };

function difference(a: Usage, b: Usage): Usage {
  return { replies: a.replies - b.replies, tokens: a.tokens - b.tokens };
}
