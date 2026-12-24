/** The part of DueChatReplier the loop uses. */
interface DueReplier {
  replyNext(tenantId: string): Promise<boolean>;
}

export interface ReplyLoopDeps {
  readonly replier: DueReplier;
  /** Called when the due chats could not be read or updated. */
  readonly onError: (error: unknown, tenantId: string) => Promise<void>;
  /** Waits before looking for due chats again. */
  readonly idle: () => Promise<void>;
}

/** Answers the due chats of one tenant, one at a time, and waits when there is none (D71). */
export class ReplyLoop {
  constructor(private readonly deps: ReplyLoopDeps) {}

  /** Runs until `isRunning` returns false. Checked between chats. */
  async run(tenantId: string, isRunning: () => boolean): Promise<void> {
    while (isRunning()) {
      if (!(await this.replyNext(tenantId))) {
        await this.deps.idle();
      }
    }
  }

  private async replyNext(tenantId: string): Promise<boolean> {
    try {
      return await this.deps.replier.replyNext(tenantId);
    } catch (error: unknown) {
      await this.deps.onError(error, tenantId);
      return false;
    }
  }
}
