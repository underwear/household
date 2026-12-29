import { expect, test } from "bun:test";
import { join } from "node:path";
import { storeFields } from "../../src/plugins/codex-chatgpt/facts";
import { microsandboxSockets } from "../../src/app/doctor";
import { expectedMissLine, routeProxyLog } from "../../src/app/daemon";
import { OncePerVm } from "../../src/app/deny-folding";
import { formatLogLine, logLine } from "../../src/app/household-log";
import { HouseholdError } from "../../src/core/errors";
import { MicrosandboxStorageWatch, socketPathProblem } from "../../src/infra/microsandbox-paths";
import { MicrosandboxRuntime, type MicrosandboxRun } from "../../src/infra/microsandbox-runtime";
import type { ProxyLogEntry } from "../../src/infra/proxy-server";
import { storeText } from "../plugins/codex-chatgpt-kit";
import { tempDir } from "../helpers";

/*
 * The P6.4 live check's QA findings (F1, O1–O3): a sign-in VM that can't be made is said, and why when Household knows;
 * a sign-in VM's network lines are named as one; a ChatGPT sign-in's renewal shows; its known miss is one line a VM.
 */

/** A home of exactly `bytes` bytes. */
const homeOf = (bytes: number) => `/${"h".repeat(bytes - 1)}`;

test("F1: msb's home is held to the platform's socket limit as msb holds it: <home>/run/sandboxes/<24 hex>/control.sock shorter than sun_path", () => {
  // macOS: 104 bytes, so a home of 51 bytes fits (103) and one of 52 does not (104).
  expect(socketPathProblem(homeOf(51), "darwin")).toBeUndefined();
  const deep = socketPathProblem(homeOf(52), "darwin")!;
  expect(deep).toContain("would be 104 bytes, and this system takes fewer than 104");
  expect(deep).toContain("set MSB_HOME to a shorter folder (51 bytes long at most)");
  // Linux: 108.
  expect(socketPathProblem(homeOf(55), "linux")).toBeUndefined();
  expect(socketPathProblem(homeOf(56), "linux")).toContain("fewer than 108");
  // The QA run's home (65 bytes): 115-byte agent socket, refused; the runbook's (38 bytes) fits.
  expect(socketPathProblem("/Users/play_to/.bb/thread-storage/thr_sfa8akbiv8/qa-p64rb/p64/msb", "darwin")).toContain("117 bytes");
  expect(socketPathProblem("/Users/play_to/household-p64-check/msb", "darwin")).toBeUndefined();
});

test("F1: house doctor fails an MSB_HOME msb would refuse, and says nothing of one it takes", () => {
  const options = { managedFile: null, userHome: tempDir() };
  const [finding] = microsandboxSockets({ MSB_HOME: homeOf(80) }, options, "darwin");
  expect(finding).toMatchObject({ ok: false });
  expect(finding!.text).toStartWith("microsandbox: microsandbox's folder");
  expect(microsandboxSockets({ MSB_HOME: homeOf(40) }, options, "darwin")).toEqual([]);
});

test("F1: a VM is never asked of msb under a home it would refuse: Household's words instead, no msb create", async () => {
  const calls: string[][] = [];
  const run: MicrosandboxRun = async (command) => { calls.push(command); return { ok: true, stdout: "", stderr: "", code: 0 }; };
  const builder = { build: async () => {}, exportImage: async () => {}, imageDigest: async () => "sha256:x" };
  const runtime = new MicrosandboxRuntime({
    storage: new MicrosandboxStorageWatch({ env: { MSB_HOME: homeOf(70) }, options: { managedFile: null } }),
    msb: "msb", builder: builder as never, homesDir: join(tempDir(), "homes"), proxyPort: 3128, relayPort: 8080, run, socketPlatform: "darwin",
  });
  const refused = await runtime.runContainer({ name: "household-utility-u-0123456789", image: "img" }).then(() => undefined, (error: unknown) => error);
  expect(refused).toBeInstanceOf(HouseholdError);
  expect((refused as Error).message).toContain("is too deep");
  expect(calls.some((command) => command.includes("create"))).toBe(false);
});

test("O1: a sign-in VM's network line is named as one in house logs, never '-'", () => {
  const entry: ProxyLogEntry = { kind: "connect", ts: "2026-12-29T00:33:20.000Z", verdict: "ALLOW", subject: { kind: "agent", house: "household-auth", pet: "u-1", role: "utility" }, pet: "u-1", source: "s", method: "CONNECT", target: "auth.openai.com:443" };
  const line = logLine({ type: "proxy", ...entry } as never)!;
  const text = formatLogLine(line);
  expect(text).toContain("sign-in VM");
  expect(text).toContain("allow auth.openai.com:443");
  expect(text).not.toMatch(/network {2}- /);
  // A line of no one stays '-'.
  expect(formatLogLine({ at: entry.ts, kind: "daemon", level: "info", text: "ready" })).toMatch(/daemon {3}- /);
});

test("O2: a ChatGPT sign-in says when it was last renewed: its saved store's last refresh", () => {
  const lastRefreshAt = Date.parse("2026-12-29T00:43:22.000Z");
  const text = storeText({ expiresAt: lastRefreshAt + 10 * 86_400_000, account: "account-1", lastRefreshAt });
  // The fields core reads of the store (the owner's view, P6.9): its account and when Codex last refreshed it.
  expect(storeFields(text)).toMatchObject({ account: "account-1", renewedAt: lastRefreshAt });
  // None recorded: none said.
  expect(storeFields(storeText({ expiresAt: lastRefreshAt + 86_400_000, account: "account-1" }))!.renewedAt).toBeUndefined();
});

test("O3: a sign-in VM's known miss is said once per VM and host, however often it tries; another VM's is said again", () => {
  const said: string[] = [];
  const audit = expectedMissLine(new OncePerVm(), (text) => said.push(text));
  const to = {
    fact: () => {}, append: () => {}, fold: () => {}, audit,
    expected: (_pet: string | undefined, target: { host: string; port: number }) => target.host === "chatgpt.com",
  };
  const deny = (pet: string): ProxyLogEntry => ({ kind: "connect", ts: "t", verdict: "DENY", subject: { kind: "agent", house: "household-auth", pet, role: "utility" }, pet, source: "s", method: "CONNECT", target: "chatgpt.com:443", reason: "not allowed", policy: true });
  for (let n = 0; n < 7; n++) routeProxyLog(deny("u-1"), to);
  expect(said).toEqual(["a sign-in VM was refused chatgpt.com:443, as expected: its work needs only its declared hosts"]);
  routeProxyLog(deny("u-2"), to);
  expect(said).toHaveLength(2);
});
