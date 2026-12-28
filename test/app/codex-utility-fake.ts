import { DONE_MARKER, RENEW_FOLDER } from "../../src/agent-adapters/codex-app-server/vm-renew";
import type { FakeRuntime } from "./fake-runtime";
import { storeText } from "../agent-adapters/codex-store-fixture";

/**
 * The fake Codex in the fake Codex image: a renewal VM's driver (`bun -e …`, the store on stdin) rotates the store as
 * Codex does (unless `rotate` says otherwise), `cat` of the renewal folder gives what it wrote, `rm -rf` cleans it.
 * `gate`, when given, holds each exchange until it resolves. Nothing reaches OpenAI.
 */
export function fakeCodexUtility(runtime: FakeRuntime, options: {
  rotate?: (input: string) => string | undefined;
  status?: string;
  gate?: () => Promise<void>;
} = {}) {
  const written = new Map<string, string>();
  /** By VM: the completion marker the driver wrote once Codex was gone (its word, whether the store changed). */
  const markers = new Map<string, string>();
  const seen = { exchanges: 0, inputs: [] as string[], argv: [] as string[][], cleaned: 0, inExchange: false, signals: [] as (AbortSignal | undefined)[] };
  const exec = runtime.exec.bind(runtime);
  const rotate = options.rotate ?? ((input: string) => {
    const account = JSON.parse(input).tokens.account_id as string;
    const now = Date.now();
    return storeText({ expiresAt: now + 10 * 86_400_000, issuedAt: now, lastRefreshAt: now, account, refresh: `refresh-rotated-${now}` });
  });
  runtime.exec = async (container, command, stdin, timeoutMs, still, execOptions) => {
    if (!container.startsWith("household-utility-") || (command[0] !== "bun" && command[0] !== "cat" && command[0] !== "rm")) return exec(container, command, stdin, timeoutMs, still, execOptions);
    const ran = await exec(container, command, stdin, timeoutMs, still, execOptions);
    if ((ran as { fenced?: true }).fenced) return ran;
    if (command[0] === "bun") {
      seen.exchanges++;
      seen.argv.push(command);
      seen.inputs.push(stdin ?? "");
      seen.signals.push(execOptions?.signal);
      seen.inExchange = true;
      await options.gate?.();
      seen.inExchange = false;
      const out = rotate(stdin ?? "");
      if (out !== undefined) written.set(container, out);
      else written.set(container, stdin ?? "");
      const word = options.status ?? "done";
      markers.set(container, JSON.stringify({ word, changed: written.get(container) !== stdin }));
      return { ok: true, output: `${word}\n` };
    }
    if (command[0] === "cat" && command[1] === `${RENEW_FOLDER}/${DONE_MARKER}`) {
      const marker = markers.get(container);
      return marker === undefined ? { ok: false, output: "" } : { ok: true, output: marker };
    }
    if (command[0] === "cat" && command[1] === `${RENEW_FOLDER}/auth.json`) {
      const store = written.get(container);
      return store === undefined ? { ok: false, output: "" } : { ok: true, output: store };
    }
    if (command[0] === "rm") { seen.cleaned++; written.delete(container); return { ok: true, output: "" }; }
    return ran;
  };
  return seen;
}
