import type { ErrorEvent } from "../domain/error-event.ts";

/** Port for the error events that the admin panel shows (D76). */
export interface ErrorEventRepository {
  /** Counts the event. Equal events of the same hour are one document. */
  record(event: ErrorEvent): Promise<void>;
}
