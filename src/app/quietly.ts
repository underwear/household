import { writeSync } from "node:fs";
/**
 * `line` to `log`, never throwing: for catch handlers and background callbacks, where a throw would escape as an
 * unhandled rejection. When the log cannot be written, stderr (the service's own log) gets the line, written
 * synchronously to its descriptor so a closed pipe fails here and not later as an unhandled error; when even that
 * fails, there is nowhere left to say it. `line` must already be fit for a log: no secret values.
 */
export function quietly(log: ((line: string) => void) | undefined, line: string): void {
  try { if (log) { log(line); return; } } catch { /* stderr below */ }
  try { writeSync(2, `${line}\n`); } catch { /* stderr itself is gone */ }
}
