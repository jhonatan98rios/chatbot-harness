import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** Port for the append-only log. One JSON object per line. */
export interface LogSink {
  write(entry: Readonly<Record<string, unknown>>): Promise<void>;
}

/** Appends JSON lines to a file, creating its directory when needed. */
export function createFileLogSink(path: string): LogSink {
  let ready: Promise<void> | undefined;
  return {
    async write(entry) {
      ready ??= mkdir(dirname(path), { recursive: true }).then(() => undefined);
      await ready;
      await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    },
  };
}

/**
 * A log whose failures (disk full, no permission) go to `onFailure` instead of the caller. Logging
 * must not stop the messages of any tenant.
 */
export function bestEffort(log: LogSink, onFailure: (error: unknown) => void): LogSink {
  return {
    async write(entry) {
      try {
        await log.write(entry);
      } catch (error: unknown) {
        onFailure(error);
      }
    },
  };
}
