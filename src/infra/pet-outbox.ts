import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import helper from "./pet-outbox-files.py" with { type: "text" };
import { pythonProcess } from "./host-python";

/** The helper's refusals, by exit code, in the words the bot reads: never its output, which is not ours to vouch for. */
const REFUSALS: Record<number, string> = {
  10: "Invalid outbox path",
  11: "Outbox file must be a regular file, not a link or special file",
  12: "Outbox file exceeds the size limit",
  13: "Outbox file changed while reading; finish writing it before sending",
  14: "unsafe or unavailable outbox path",
};

/** Reads finished files in a pet's mounted home, without following guest-controlled links. */
export class PetOutboxFiles {
  constructor(private readonly homes: string) {}

  /** `path` is relative to ~/.household/outbox. Reading never deletes the original. */
  async read(volume: string, path: string, maxBytes: number): Promise<Uint8Array> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/.test(volume)) throw new Error("invalid Household home name");
    if (!path || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) {
      throw new HouseholdError("path must be relative to ~/.household/outbox, without . or .. components");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("invalid outbox size limit");
    const home = join(await realpath(this.homes), volume);
    const python = await pythonProcess(["-c", helper, JSON.stringify({ home, path, maxBytes })]);
    let data: ArrayBuffer, error: string, code: number;
    try {
      const proc = Bun.spawn(python.command, {
        cwd: python.cwd, env: python.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL",
      });
      [data, error, code] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited,
      ]);
    } finally { await python.done().catch(() => {}); }
    const refusal = REFUSALS[code];
    if (refusal) throw new HouseholdError(refusal);
    // Anything else (a traceback, a kill) is Household's own failure: for the log, never for the bot.
    if (code !== 0) throw new Error(error.trim() || "outbox storage unavailable");
    return new Uint8Array(data);
  }
}
