import { setTimeout as delay } from "node:timers/promises";

/** The part of `process` used here. Injected, so tests send no real signal. */
interface SignalSource {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

/** Tells the loops when to stop, so the work in progress ends before the process does. */
export interface StopSignal {
  readonly isRunning: () => boolean;
  /** Waits `ms`, or less when the stop comes first. */
  readonly sleep: (ms: number) => Promise<void>;
}

/** Stops on Ctrl+C (SIGINT) and on the signal of Docker, systemd and deploys (SIGTERM). */
export function stopOnSignals(source: SignalSource): StopSignal {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (): void => {
    controller.abort();
  };
  source.on("SIGINT", stop);
  source.on("SIGTERM", stop);
  return {
    isRunning: () => !signal.aborted,
    // The wait rejects only when it is aborted, and then there is nothing left to wait for.
    sleep: (ms) => delay(ms, undefined, { signal }).catch(() => undefined),
  };
}
