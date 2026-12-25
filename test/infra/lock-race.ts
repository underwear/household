// A race of takers of one state-dir lock, each a process of its own (lock-taker.ts).
import { join } from "node:path";

const taker = join(import.meta.dir, "lock-taker.ts");

/** The first line `stream` gives ("" when it ends first). */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return text.split("\n")[0]!.trim();
}

/**
 * `count` takers of `kind`'s lock in `dir` at once: what each said (won, or its refusal). A winner holds the lock until
 * every taker has said, then all are let go and waited for. Never a hold of a fixed time: a taker that starts after a
 * winner let go (seconds late, on a loaded machine) would find no lock and win as well, rightly, one after the other.
 */
export async function raceTakers(kind: "daemon" | "backup", dir: string, count = 8): Promise<string[]> {
  const runs = Array.from({ length: count }, () => Bun.spawn(["bun", taker, kind, dir], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  try {
    return await Promise.all(runs.map((run) => firstLine(run.stdout)));
  } finally {
    // Let go whatever happened (a read that failed too): no winner is left holding its lock.
    for (const run of runs) {
      try { await run.stdin.end(); } catch { /* a refused taker has exited already */ }
    }
    await Promise.all(runs.map((run) => run.exited));
  }
}
