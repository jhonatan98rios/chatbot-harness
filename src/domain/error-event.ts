/**
 * Something that went wrong for a tenant (D76). The admin panel reads the codes, so renaming one is a
 * change of format (tenants.md §3).
 */
export const ERROR_SEVERITY = {
  /** A chat got no reply because a limit of the quota was reached. */
  quota_exhausted: "warning",
  /** A reply may or may not have reached the customer. It is not sent again (D46). */
  reply_unconfirmed: "warning",
  /** A chat got no reply after every attempt (D30). */
  reply_attempts_exhausted: "error",
  /** A queue message failed validation and went to the dead-letter queue (D29). */
  invalid_message: "error",
  /** The tenant document failed validation, so the tenant is not served. */
  invalid_tenant: "error",
} as const;

type ErrorCode = keyof typeof ERROR_SEVERITY;

/**
 * It has no free text on purpose: an error message of an API, or a validation issue, can quote what
 * the customer wrote.
 */
export interface ErrorEvent {
  readonly tenantId: string;
  readonly code: ErrorCode;
  /** Absent when the error is not of one chat. */
  readonly chatId?: string;
}
