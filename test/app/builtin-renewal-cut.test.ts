import { expect, test } from "bun:test";
import { connect } from "node:net";
import { credentialRoot } from "../../src/app/credential-sources";
import { claudeSignin, SigninStore } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { credentialsFile } from "../../src/agent-adapters/claude-code-tmux/signin";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * A built-in Claude sign-in renewal already handed its refresh token in (its exchange under way) is never cut by what is
 * no removal of its key: turning its harness's plugin off, a reload that replaces its keeper, or Household's stop. Its
 * rotated tokens land, then its VM goes.
 */

const fresh = () => ({ accessToken: "sk-ant-oat01-renewed", refreshToken: "sk-ant-ort01-renewed", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] });

async function dueRenewal(f: HouseholdFixture) {
  await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).save("sub", { accessToken: "sk-ant-oat01-due", refreshToken: "sk-ant-ort01-due", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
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

const saved = async (f: HouseholdFixture) => (await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).credentials("sub")).accessToken;
const utilityRunning = (f: HouseholdFixture) => [...f.runtime.containers.keys()].some((name) => name.startsWith("household-utility-"));

for (const how of ["its harness's plugin turned off", "a reload that replaces its keeper"] as const) {
  test(`a built-in renewal whose exchange is under way finishes and saves through ${how}`, async () => {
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
      expect(await saved(f)).toBe("sk-ant-oat01-renewed");
    } finally {
      exchange.release();
      await daemon.stop().catch(() => {});
    }
  }, 60_000);
}
