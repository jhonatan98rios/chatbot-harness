import type { ChatThread, ThreadDispatcher } from "../../src/services/chat-message-service.ts";

/**
 * Test double. Keeps every dispatched thread in arrival order.
 * `failures` makes the first dispatches reject; `hold` delays them until released.
 */
export class RecordingThreadDispatcher implements ThreadDispatcher {
  readonly threads: ChatThread[] = [];
  private failuresLeft: number;
  private gate: Promise<void> = Promise.resolve();

  constructor(failures = 0) {
    this.failuresLeft = failures;
  }

  /** Holds the following dispatches until the returned function is called. */
  hold(): () => void {
    let release: () => void = () => undefined;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  async dispatch(thread: ChatThread): Promise<void> {
    this.threads.push(thread);
    await this.gate;
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      throw new Error("dispatch failed");
    }
  }
}
