import { DONE_MARKER, RENEW_FOLDER } from "../../src/agent-adapters/codex-app-server/vm-renew";
import { LOGIN_FOLDER, LOGIN_LOG } from "../../src/agent-adapters/codex-app-server/vm-login";
import type { FakeRuntime } from "./fake-runtime";
import { storeText } from "../agent-adapters/codex-store-fixture";

/** What Codex 0.178.0's device sign-in prints (recorded), colours and all. */
export const CODEX_PROMPT = "Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mFRZT-9KQ2M\u001b[0m\n";

/**
 * The fake Codex in the fake Codex image: a renewal VM's driver (`bun -e …`, the store on stdin) rotates the store as
 * Codex does (unless `rotate` says otherwise), `cat` of the renewal folder gives what it wrote, `rm -rf` cleans it.
 * `gate`, when given, holds each exchange until it resolves. Nothing reaches OpenAI.
 */
export function fakeCodexUtility(runtime: FakeRuntime, options: {
  rotate?: (input: string) => string | undefined;
  status?: string;
  gate?: () => Promise<void>;
  /** A device sign-in's login: the prompt it prints (Codex's recorded one unless given), then the store it saves. */
  login?: { store: () => string; prompt?: string; finish?: () => Promise<void> };
} = {}) {
  const written = new Map<string, string>();
  /** By VM: a device login's prompt and, once it exited, the store it saved. */
  const logins = new Map<string, { prompt: string; store?: string }>();
  /** By VM: the completion marker the driver wrote once Codex was gone (its word, whether the store changed). */
  const markers = new Map<string, string>();
  const seen = { logins: 0, exchanges: 0, inputs: [] as string[], argv: [] as string[][], cleaned: 0, inExchange: false, signals: [] as (AbortSignal | undefined)[] };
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
    if (command[0] === "bun" && command[2]?.includes("--device-auth")) {
      seen.logins++;
      logins.set(container, { prompt: options.login?.prompt ?? CODEX_PROMPT });
      await (options.login?.finish?.() ?? new Promise((resolve) => setTimeout(resolve, 50)));
      if (options.login) logins.get(container)!.store = options.login.store();
      return { ok: options.login !== undefined, output: "" };
    }
    if (command[0] === "cat" && command[1] === LOGIN_LOG) {
      const login = logins.get(container);
      return login ? { ok: true, output: login.prompt } : { ok: false, output: "" };
    }
    if (command[0] === "cat" && command[1] === `${LOGIN_FOLDER}/auth.json`) {
      const store = logins.get(container)?.store;
      return store === undefined ? { ok: false, output: "" } : { ok: true, output: store };
    }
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
