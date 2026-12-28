import type { SigninVm } from "../../src/core/credential-source";
import { CodexRenewals, type CodexRenewalDeps, type ExchangeOutcome } from "../../src/agent-adapters/codex-app-server/renewals";

/** A fake JWT with `claims` (never a real token). */
export const fakeJwt = (claims: Record<string, unknown>) =>
  `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;

/** A ChatGPT store as Codex writes it, with fake tokens: its access token expires at `expiresAt` (epoch ms). */
export function storeText({ expiresAt, account = "account-1", refresh = "refresh-fake-1", issuedAt, lastRefreshAt, email = "owner@example.invalid" }: { expiresAt: number; account?: string; refresh?: string; issuedAt?: number; lastRefreshAt?: number; email?: string }): string {
  const auth = { chatgpt_account_id: account, chatgpt_plan_type: "plus" };
  return `${JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: fakeJwt({ email, "https://api.openai.com/auth": auth }),
      access_token: fakeJwt({ exp: Math.floor(expiresAt / 1000), ...(issuedAt !== undefined ? { iat: Math.floor(issuedAt / 1000) } : {}), "https://api.openai.com/auth": auth }),
      refresh_token: refresh,
      account_id: account,
    },
    ...(lastRefreshAt !== undefined ? { last_refresh: new Date(lastRefreshAt).toISOString() } : {}),
  }, null, 2)}\n`;
}

/** A clock of the test's own and the timers set on it: `advance` runs each one that comes due, in order. */
export function fakeClock(start: number) {
  let clock = start;
  const timers: { at: number; run: () => Promise<void> }[] = [];
  return {
    now: () => clock,
    set: (at: number) => { clock = at; },
    after: (ms: number, run: () => Promise<void>) => {
      const timer = { at: clock + ms, run };
      timers.push(timer);
      return () => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); };
    },
    async advance(ms: number, settle?: () => Promise<void>) {
      const until = clock + ms;
      for (;;) {
        await settle?.();
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > until) break;
        timers.shift();
        clock = next.at;
        await next.run();
      }
      clock = until;
      await settle?.();
    },
  };
}

/** A VM that records what ran in it, its close counted. */
export function fakeVm(): SigninVm & { closed: number } {
  const vm = { closed: 0, exec: async () => ({ ok: true, output: "" }), close: async () => { vm.closed++; } };
  return vm;
}

/**
 * Renewals over an in-memory store map, a fake VM and an exchange the test decides (`rotate`: what Codex writes from
 * the input; undefined writes nothing). Counts launches and exchanges.
 */
export function memoryRenewals(stores: Map<string, string>, options: Partial<CodexRenewalDeps> & { rotate?: (input: string, name: string) => string | undefined; outcome?: (input: string) => ExchangeOutcome | undefined } = {}) {
  const counts = { launches: 0, exchanges: 0, inputs: [] as string[], vms: [] as ReturnType<typeof fakeVm>[] };
  const logs: string[] = [];
  const renewals = new CodexRenewals({
    readStore: async (name) => stores.get(name),
    writeStore: async (name, text) => { stores.set(name, text); },
    launch: async () => { counts.launches++; const vm = fakeVm(); counts.vms.push(vm); return vm; },
    exchange: async (_vm, input, guard, accept) => {
      if (!guard.still()) return { dispatched: false, refused: true, ran: false };
      counts.exchanges++;
      counts.inputs.push(input);
      const decided = options.outcome?.(input);
      if (decided) return decided;
      const name = [...stores].find(([, text]) => text === input)?.[0] ?? "";
      const rotated = options.rotate?.(input, name);
      // As vmExchange does: Codex left the store as it was (certain, nothing to save), or the rotated one, accepted.
      if (rotated === undefined || rotated === input) return { dispatched: true, uncertain: false };
      return accept(rotated) ? { dispatched: true, readBack: rotated, uncertain: false } : { dispatched: true, uncertain: true };
    },
    log: (text) => { logs.push(text); },
    ...options,
  });
  return { renewals, counts, logs };
}
