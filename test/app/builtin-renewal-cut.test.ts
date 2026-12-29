import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { credentialsFile, parseCredentials } from "../../src/plugins/claude-signin/facts";
import { waitFor } from "../helpers";
import { seedLegacyPair } from "../plugins/claude-signin-kit";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * A Claude sign-in renewal already handed its refresh token in (its exchange dispatched, under its lease) is never cut by
 * what is no removal of its key: turning its plugin off (the narrow right, A6), turning its harness's off, a reload that
 * replaces its keeper, or Household's stop. Its rotated tokens land (candidate, status, promotion), then its VM goes.
 * Ported from the built-in source's suite (P6.8b).
 */

const fresh = () => ({ accessToken: "sk-ant-oat01-renewed-0123456789", refreshToken: "sk-ant-ort01-renewed-0123456789", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] });

async function dueRenewal(f: HouseholdFixture) {
  seedLegacyPair(dirname(f.paths.configFile), "sub", { accessToken: "sk-ant-oat01-due-0123456789", refreshToken: "sk-ant-ort01-due-0123456789", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" });
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
}

/** What the gateway's proxy answers a CONNECT through `proxy` (the VM's HTTPS_PROXY) to a host it does not allow. */
async function probe(proxy: string, port: number): Promise<string> {
  const url = new URL(proxy);
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`CONNECT denied.invalid:443 HTTP/1.1\r\nHost: denied.invalid:443\r\nProxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}\r\n\r\n`);
    });
    socket.once("data", (data) => { resolve(data.toString().split("\r\n")[0] ?? ""); socket.destroy(); });
    socket.once("error", (error) => resolve(`error ${error.message}`));
    socket.once("close", () => resolve("closed"));
  });
}

/** The renewal's exchange (`sh -c …` with the refresh token) waits until released; whether it was cut meanwhile. */
function holdExchange(f: HouseholdFixture) {
  let release!: () => void;
  const exchanging = new Promise<void>((resolve) => { release = resolve; });
  const seen = { inExchange: false, cut: false, answers: [] as string[] };
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (!container.startsWith("household-utility-")) return exec(container, command, stdin, timeoutMs, still, options);
    await exec(container, command, stdin, timeoutMs, still, options);
    const words = command.join(" ");
    if (words.startsWith("sh -c")) {
      seen.inExchange = true;
      const proxy = f.runtime.containers.get(container)?.env?.HTTPS_PROXY;
      let probing = true;
      void (async () => { while (probing && proxy) { seen.answers.push(await probe(proxy, f.gateway.proxyPort)); await Bun.sleep(100); } })();
      const abort = options?.signal ? new Promise<void>((resolve) => options.signal!.addEventListener("abort", () => resolve(), { once: true })) : new Promise<void>(() => {});
      await Promise.race([exchanging, abort]);
      probing = false;
      if (!f.runtime.containers.has(container) || options?.signal?.aborted) { seen.cut = true; return { ok: false, output: "" }; }
      return { ok: true, output: "" };
    }
    if (command[0] === "cat") return { ok: true, output: credentialsFile(fresh()) };
    if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", orgId: "org-1" }) };
    return { ok: true, output: "" };
  };
  return { release: () => release(), seen };
}

const saved = (f: HouseholdFixture) => parseCredentials(readFileSync(join(dirname(f.paths.configFile), "claude-auth", "sub", "credentials.json"), "utf8"))?.accessToken;
const utilityRunning = (f: HouseholdFixture) => [...f.runtime.containers.keys()].some((name) => name.startsWith("household-utility-"));

for (const how of ["its harness's plugin turned off", "its own plugin turned off", "a reload that replaces its keeper"] as const) {
  test(`a renewal whose exchange is under way finishes and saves through ${how}`, async () => {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    await dueRenewal(f);
    const exchange = holdExchange(f);
    const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
    try {
      await waitFor(() => exchange.seen.inExchange, 10_000);
      if (how === "its harness's plugin turned off") {
        await f.api("POST", "/api/plugins/claude-code/disable");
        await waitFor(() => f.lines.some((line) => line.includes("plugin Claude Code turned off")), 10_000);
      } else if (how === "its own plugin turned off") {
        // Turning off waits for the renewal under its lease, said so.
        void f.api("POST", "/api/plugins/claude-signin/disable");
        const reason = async () => (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; reason?: string }[] }).plugins.find((each) => each.id === "claude-signin")?.reason ?? "");
        for (const until = Date.now() + 10_000; !(await reason()).includes("a sign-in renewal is finishing"); await Bun.sleep(50)) if (Date.now() > until) throw new Error(`never said finishing: ${await reason()}`);
      }
      else { await f.config.addPet(FIXTURE.house, "other", { title: "Other", agent: "claude-code-tmux", key: "sub" }); await f.reload(); }
      await Bun.sleep(500);
      // Its way out stays open: the gateway still takes its token (a host it may not reach is refused, never its token).
      expect(exchange.seen.answers.slice(-3)).toEqual(Array(3).fill("HTTP/1.1 403 Forbidden"));
      // Still under way: its VM there, nothing cut.
      expect([exchange.seen.cut, utilityRunning(f)]).toEqual([false, true]);
      exchange.release();
      await waitFor(() => !utilityRunning(f), 10_000);
      expect(exchange.seen.cut).toBe(false);
      await waitFor(() => saved(f) === "sk-ant-oat01-renewed-0123456789", 10_000);
    } finally {
      exchange.release();
      await daemon.stop().catch(() => {});
    }
  }, 60_000);
}

/** Every exchange fails (Claude refusing, unreachable); the first one waits for `first` before it does. Counted. */
function failingExchanges(f: HouseholdFixture, first: Promise<void> = Promise.resolve()) {
  const seen = { exchanges: 0 };
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (!container.startsWith("household-utility-")) return exec(container, command, stdin, timeoutMs, still, options);
    await exec(container, command, stdin, timeoutMs, still, options);
    if (!command.join(" ").startsWith("sh -c")) return { ok: true, output: "" };
    if (++seen.exchanges === 1) await first;
    return { ok: false, output: "" };
  };
  return seen;
}

const failureLines = (f: HouseholdFixture) => f.lines.filter((line) => line.includes("Claude sign-in 'sub': renewal failed"));

test("a renewal that fails at once is not tried again before its backoff ends, whichever keeper is in force (one login, one line)", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await dueRenewal(f);
  const seen = failingExchanges(f);
  const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
  try {
    await waitFor(() => failureLines(f).length > 0, 10_000);
    // Its own VM's network reload replaced its keeper meanwhile: the successor waited for it, then honours its backoff.
    await Bun.sleep(3_000);
    expect([seen.exchanges, failureLines(f).length, utilityRunning(f)]).toEqual([1, 1, false]);
  } finally {
    await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a renewal that fails after its harness's plugin was turned off starts no other login", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await dueRenewal(f);
  let fail!: () => void;
  const seen = failingExchanges(f, new Promise<void>((resolve) => { fail = resolve; }));
  const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
  try {
    await waitFor(() => seen.exchanges === 1, 10_000);
    // Long enough for the keeper its own VM's reload started to be waiting on it.
    await Bun.sleep(2_000);
    await f.api("POST", "/api/plugins/claude-code/disable");
    await waitFor(() => f.lines.some((line) => line.includes("plugin Claude Code turned off")), 10_000);
    fail();
    await waitFor(() => failureLines(f).length > 0 && !utilityRunning(f), 10_000);
    await Bun.sleep(1_500);
    expect([seen.exchanges, utilityRunning(f)]).toEqual([1, false]);
  } finally {
    fail();
    await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a renewal failing during the stop has its line logged before the stop returns", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await dueRenewal(f);
  let fail!: () => void;
  const seen = failingExchanges(f, new Promise<void>((resolve) => { fail = resolve; }));
  const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
  try {
    await waitFor(() => seen.exchanges === 1, 10_000);
    const stopping = daemon.stop();
    fail();
    await stopping;
    expect(failureLines(f)).toHaveLength(1);
  } finally {
    fail();
    await daemon.stop().catch(() => {});
  }
}, 60_000);
