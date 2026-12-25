/** A chat whose reply is due, reserved for one worker until `lockedUntil`. */
export interface ClaimedChat {
  readonly tenantId: string;
  readonly chatId: string;
  /** Due time that was claimed. A later message changes the stored one. */
  readonly replyAt: number;
  /** Lambda time of the first message of the burst. Older unanswered messages are context. */
  readonly pendingSince: number;
  /** Times the chat was claimed since its last finished reply, this one included. */
  readonly attempts: number;
  /** Also identifies the claim: `complete` and `retry` do nothing once another worker has it. */
  readonly lockedUntil: number;
}

/**
 * Port for the debounce (D71): which chats have a reply due, and who is answering them.
 *
 * The schedule lives in the chat document. A reply is scheduled by
 * `ChatHistoryRepository.appendHumanIfAbsent`, in the write that stores the message.
 */
export interface ReplyScheduleRepository {
  /**
   * Reserves the tenant's chat that has been due the longest and is not reserved, in one atomic
   * write. Undefined when there is none.
   */
  claimDue(tenantId: string, now: number, lockedUntil: number): Promise<ClaimedChat | undefined>;
  /** Ends the claim. The chat stays scheduled only if a message arrived since it was claimed. */
  complete(claim: ClaimedChat): Promise<void>;
  /** Ends the claim and schedules another attempt at `replyAt`. */
  retry(claim: ClaimedChat, replyAt: number): Promise<void>;
}
