import type { ErrorEvent } from "../../src/domain/error-event.ts";
import type { ErrorEventRepository } from "../../src/repositories/error-event-repository.ts";
import { ErrorReporter } from "../../src/services/error-reporter.ts";

/** Test double of ErrorEventRepository. Keeps every event, in order. */
export class RecordingErrorEvents implements ErrorEventRepository {
  readonly recorded: ErrorEvent[] = [];
  readonly reporter = new ErrorReporter(this, () => Promise.resolve());
  /** Set to make every write fail. */
  failure: Error | undefined;

  record(event: ErrorEvent): Promise<void> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    this.recorded.push(event);
    return Promise.resolve();
  }
}
