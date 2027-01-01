import type { ErrorEvent } from "../domain/error-event.ts";
import type { ErrorEventRepository } from "../repositories/error-event-repository.ts";

/**
 * Records error events for the admin panel (D76). `report` never rejects: a failure to record an
 * error must not stop a reply, or turn a handled failure into a new one.
 */
export class ErrorReporter {
  constructor(
    private readonly events: ErrorEventRepository,
    private readonly onFailure: (error: unknown, event: ErrorEvent) => Promise<void>,
  ) {}

  async report(event: ErrorEvent): Promise<void> {
    try {
      await this.events.record(event);
    } catch (error: unknown) {
      await this.onFailure(error, event);
    }
  }
}
