import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DONE_MARKER, EXCHANGE, refreshDriver, RENEW_CODEX_ARGS, RENEW_FOLDER } from "../../src/plugins/codex-chatgpt/facts";
import { driverStatus, parseMarker, vmExchange } from "../../src/plugins/codex-chatgpt/keeper";
import type { Lease, PluginUtilityVm, UtilityExecOptions } from "../../src/plugin-api";
import { tempDir } from "../helpers";
import { storeText } from "./codex-chatgpt-kit";

/** A fake `codex app-server`: records what it got, answers as `mode` says, and rotates the store on a forced refresh. */
function fakeCodex(dir: string, mode: "chatgpt" | "apiKey" | "request" | "stall" | "exit" | "duplicate" | "stallAfterRead") {
  const script = join(dir, "fake-codex.ts");
  writeFileSync(script, `
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(dir, "argv"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(${JSON.stringify(join(dir, "env"))}, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME, OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null }) + "\\n");
const mode = ${JSON.stringify(mode)};
if (mode === "stall") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
if (mode === "exit") process.exit(3);
createInterface({ input: process.stdin }).on("line", (line) => {
  const packet = JSON.parse(line);
  appendFileSync(${JSON.stringify(join(dir, "packets"))}, line + "\\n");
  if (mode === "stall") return;
  if (mode === "request" && packet.id === 1) { console.log(JSON.stringify({ id: 99, method: "item/tool/requestUserInput", params: {} })); return; }
  if (mode === "duplicate" && packet.id === 1) { console.log(JSON.stringify({ id: 1, result: {} })); console.log(JSON.stringify({ id: 1, result: {} })); return; }
  if (mode === "stallAfterRead" && packet.id === 2) { process.on("SIGTERM", () => {}); return; }
  if (packet.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
  if (packet.id === 2) {
    const store = process.env.CODEX_HOME + "/auth.json";
    const auth = JSON.parse(readFileSync(store, "utf8"));
    auth.tokens.refresh_token = "refresh-rotated";
    writeFileSync(store, JSON.stringify(auth));
    console.log(JSON.stringify({ id: 2, result: { account: { type: mode === "apiKey" ? "apiKey" : "chatgpt" } } }));
  }
});
`);
  return [process.execPath, script];
}

/** The driver run on this machine, as the VM's `bun -e` runs it, against `command`, with `input` on stdin. */
async function drive(folder: string, command: string[], input: string, deadlineMs = 5000) {
  const child = Bun.spawn([process.execPath, "-e", refreshDriver(folder, deadlineMs, command)], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: folder, OPENAI_API_KEY: "unwanted-provider-secret" } });
  const [output] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return output;
}

test("the driver writes the store from stdin (0600), asks for one forced refresh, and says done; Codex gets no inherited key", async () => {
  const dir = tempDir();
  const folder = join(dir, "renew");
  const input = storeText({ expiresAt: Date.now() + 3_600_000 });
  expect(await drive(folder, fakeCodex(dir, "chatgpt"), input)).toBe("done\n");
  const sent = readFileSync(join(dir, "packets"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(sent.map((packet) => packet.method)).toEqual(["initialize", "initialized", "account/read"]);
  expect(sent[2].params).toEqual({ refreshToken: true });
  expect(JSON.parse(readFileSync(join(dir, "argv"), "utf8"))).toEqual([...RENEW_CODEX_ARGS]);
  expect(JSON.parse(readFileSync(join(dir, "env"), "utf8"))).toEqual({ CODEX_HOME: folder, OPENAI_API_KEY: null });
  expect(JSON.parse(readFileSync(join(folder, "auth.json"), "utf8")).tokens.refresh_token).toBe("refresh-rotated");
  expect(statSync(join(folder, "auth.json")).mode & 0o777).toBe(0o600);
  // Its completion marker, written once Codex was gone: the word, and that the store changed.
  expect(parseMarker(readFileSync(join(folder, DONE_MARKER), "utf8"))).toEqual({ word: "done", changed: true });
});

test("the driver's other words: failed (not a ChatGPT account, a request from Codex, Codex exiting), undispatched (no Codex, no store)", async () => {
  const input = storeText({ expiresAt: Date.now() + 3_600_000 });
  for (const [mode, changed] of [["apiKey", true], ["request", false], ["exit", false]] as const) {
    const dir = tempDir();
    expect([mode, await drive(join(dir, "renew"), fakeCodex(dir, mode), input)]).toEqual([mode, "failed\n"]);
    expect([mode, parseMarker(readFileSync(join(dir, "renew", DONE_MARKER), "utf8"))]).toEqual([mode, { word: "failed", changed }]);
  }
  const dir = tempDir();
  expect(await drive(join(dir, "renew"), [join(dir, "missing-codex")], input)).toBe("undispatched\n");
  expect(parseMarker(readFileSync(join(dir, "renew", DONE_MARKER), "utf8"))).toEqual({ word: "undispatched", changed: false });
  expect(await drive(join(dir, "renew2"), fakeCodex(dir, "chatgpt"), "")).toBe("undispatched\n");
  expect(existsSync(join(dir, "packets"))).toBe(false);
});

test("H9: at its inner deadline the driver stops and reaps Codex (one ignoring SIGTERM too) and says uncertain", async () => {
  const dir = tempDir();
  const start = Date.now();
  expect(await drive(join(dir, "renew"), fakeCodex(dir, "stall"), storeText({ expiresAt: Date.now() + 3_600_000 }), 500)).toBe("uncertain\n");
  expect(Date.now() - start).toBeLessThan(8000);
  // Reaped (SIGKILL to the group): its marker says so, the store unchanged.
  expect(parseMarker(readFileSync(join(dir, "renew", DONE_MARKER), "utf8"))).toEqual({ word: "uncertain", changed: false });
});

test("only exactly one status word counts", () => {
  expect([driverStatus("done\n"), driverStatus(" failed "), driverStatus("done done"), driverStatus("token: x")]).toEqual(["done", "failed", undefined, undefined]);
});

/** A plugin's sign-in VM whose execs answer as `answer` says (by command and call number), recorded with their timeouts, leases and options. */
function scriptedVm(answer: (command: string[], call: number) => { ok: boolean; output: string; unrun?: true } | "throw") {
  const calls: { command: string[]; stdin?: string; timeout?: number; lease?: Lease; options?: UtilityExecOptions }[] = [];
  const vm: PluginUtilityVm = {
    exec: async (command, stdin, timeout, lease, options) => {
      calls.push({ command, ...(stdin === undefined ? {} : { stdin }), ...(timeout === undefined ? {} : { timeout }), ...(lease ? { lease } : {}), ...(options ? { options } : {}) });
      const said = answer(command, calls.length);
      // As core says it once the lease has ended (a removal's cut, its cap): the command refused.
      if (said === "throw") throw new Error("that renewal's lease has ended");
      return said;
    },
    close: async () => {},
  };
  return { vm, calls };
}
/** The renewal's lease, as the plugin holds it. */
const guard = (): Lease => ({ end: () => {} });
const input = storeText({ expiresAt: Date.now() + 3_600_000 });
const rotated = storeText({ expiresAt: Date.now() + 9e8, refresh: "refresh-rotated" });
/** The worker's acceptance: a valid store of account-1, not the input. */
const accept = (candidate: string) => { try { return candidate !== input && JSON.parse(candidate).tokens.account_id === "account-1" && candidate.endsWith("\n"); } catch { return false; } };
const opts = { accept, pollMs: 1, sleep: async () => {} };
const marker = (word: string, changed: boolean) => ({ ok: true, output: JSON.stringify({ word, changed }) });
const isMarker = (command: string[]) => command[0] === "cat" && command[1]!.endsWith(DONE_MARKER);
const isStore = (command: string[]) => command[0] === "cat" && command[1]!.endsWith("/auth.json");

test("vmExchange: the store goes in by stdin only, the paths are absolute, the driver's word capped; a done driver's changed store is read back", async () => {
  const { vm, calls } = scriptedVm((command) => (isMarker(command) ? marker("done", true) : isStore(command) ? { ok: true, output: rotated } : { ok: true, output: "done\n" }));
  expect(await vmExchange(vm, input, guard(), opts)).toEqual({ dispatched: true, readBack: rotated, uncertain: false });
  // The pinned exchange, dispatched under the lease (core checks it at spawn: P6.8a's guard); every read-back under it too.
  expect(calls[0]!.command).toEqual([...EXCHANGE]);
  expect(calls[0]!.options).toEqual({ dispatch: true });
  expect(calls.every((call) => call.lease !== undefined)).toBe(true);
  expect(calls.slice(1).every((call) => call.options === undefined)).toBe(true);
  expect(calls[0]!.stdin).toBe(input);
  expect(calls[1]!.command).toEqual(["cat", `${RENEW_FOLDER}/${DONE_MARKER}`]);
  expect(calls[2]!.command).toEqual(["cat", `${RENEW_FOLDER}/auth.json`]);
  const refresh = JSON.parse(input).tokens.refresh_token as string;
  expect(calls.some(({ command }) => command.join(" ").includes(refresh))).toBe(false);
});

test("vmExchange: refused before it ran, or a driver that completed saying Codex never started: nothing sent; a partial 'undispatched' is not trusted", async () => {
  const refused = scriptedVm(() => ({ ok: false, output: "", unrun: true }));
  expect(await vmExchange(refused.vm, input, guard(), opts)).toEqual({ dispatched: false, refused: true, ran: false });
  const undispatched = scriptedVm(() => ({ ok: true, output: "undispatched\n" }));
  expect(await vmExchange(undispatched.vm, input, guard(), opts)).toEqual({ dispatched: false, refused: false, ran: true });
  expect([refused.calls.length, undispatched.calls.length]).toEqual([1, 1]);
  // GPT H1: a failed exec whose partial output reads "undispatched": recovery, which finds the rotation.
  const partial = scriptedVm((command) => (isMarker(command) ? { ok: false, output: "" } : isStore(command) ? { ok: true, output: rotated } : { ok: false, output: "undispatched" }));
  let partialClock = 0;
  expect(await vmExchange(partial.vm, input, guard(), { ...opts, now: () => (partialClock += 1000), deadline: 85_000 })).toEqual({ dispatched: true, readBack: rotated, uncertain: false });
  // Its marker, when it is there, may say so too: nothing was sent.
  const marked = scriptedVm((command) => (isMarker(command) ? marker("undispatched", false) : { ok: false, output: "" }));
  expect(await vmExchange(marked.vm, input, guard(), opts)).toEqual({ dispatched: false, refused: false, ran: true });
});

test("review H1: a complete driver that left the store as it was: a certain outcome, nothing read back", async () => {
  const { vm, calls } = scriptedVm((command) => (isMarker(command) ? marker("failed", false) : { ok: true, output: "failed\n" }));
  expect(await vmExchange(vm, input, guard(), opts)).toEqual({ dispatched: true, uncertain: false });
  expect(calls.filter(({ command }) => isStore(command))).toHaveLength(0);
});

test("review H1 (GPT's repros): with completion uncertain, the old file, a truncated one or another account's is read again until the rotation comes", async () => {
  const wrongAccount = storeText({ expiresAt: Date.now() + 9e8, account: "account-2" });
  for (const first of [input, rotated.slice(0, 40), wrongAccount]) {
    // The exec ends early (msb lost), no marker yet: the writer may still be at work.
    // A clock of the test's own: each exec takes a second (no real time spent waiting for the marker).
    let clock = 0;
    const { vm, calls } = scriptedVm((command, call) => {
      clock += 1000;
      if (isMarker(command)) return { ok: false, output: "" };
      if (isStore(command)) return calls.filter((each) => isStore(each.command)).length <= 1 ? { ok: true, output: first } : { ok: true, output: rotated };
      return call === 1 ? { ok: false, output: "" } : { ok: false, output: "" };
    });
    expect(await vmExchange(vm, input, guard(), { ...opts, now: () => clock, deadline: 85_000 })).toEqual({ dispatched: true, readBack: rotated, uncertain: false });
    expect(calls.filter(({ command }) => command[0] === "bun")).toHaveLength(1);
  }
});

test("review H1: nothing acceptable by the deadline is uncertain (the worker says so); a complete driver whose store changed into no rotation is not read again", async () => {
  let clock = 0;
  const none = scriptedVm((command) => { clock += 1000; return isStore(command) ? { ok: true, output: input } : { ok: false, output: "" }; });
  expect(await vmExchange(none.vm, input, guard(), { ...opts, now: () => clock, deadline: 60_000 })).toEqual({ dispatched: true, uncertain: true });
  const broken = scriptedVm((command) => (isMarker(command) ? marker("done", true) : isStore(command) ? { ok: true, output: "{\"half\":" } : { ok: true, output: "done\n" }));
  expect(await vmExchange(broken.vm, input, guard(), opts)).toEqual({ dispatched: true, uncertain: true });
  expect(broken.calls.filter(({ command }) => isStore(command))).toHaveLength(1);
});

test("review H1 budget: every exec's timeout is cut to what is left of the renewal's deadline less msb's margin; none starts with less than a second", async () => {
  let clock = 0;
  const { vm, calls } = scriptedVm((command) => { clock += 7000; return command[0] === "bun" ? { ok: false, output: "" } : { ok: false, output: "" }; });
  expect(await vmExchange(vm, input, guard(), { ...opts, now: () => clock, deadline: 85_000 })).toEqual({ dispatched: true, uncertain: true });
  // The driver's own cap, then each read within what was left when it started (6 s of msb's margin kept).
  expect(calls[0]!.timeout).toBe(45_000);
  let at = 7000;
  for (const call of calls.slice(1)) {
    expect(call.timeout!).toBeLessThanOrEqual(85_000 - at - 6000);
    expect(call.timeout!).toBeGreaterThanOrEqual(1000);
    at += 7000;
  }
  expect(at).toBeLessThanOrEqual(85_000 + 7000);
});

test("M5: a lease that has surely ended (a removal's cut, its cap) ends the recovery: nothing more is tried", async () => {
  let cut = false;
  const { vm, calls } = scriptedVm((command) => { if (command[0] === "bun") { cut = true; return { ok: false, output: "" }; } return "throw"; });
  expect(await vmExchange(vm, input, guard(), { ...opts, alive: () => !cut })).toEqual({ dispatched: true, uncertain: true });
  expect(calls.map(({ command }) => command[0])).toEqual(["bun"]);
});

test("H2: a refused or lost read while the lease may still run commands is tried again within the deadline; a lost exchange answer is possibly dispatched, recovered, never sent again", async () => {
  for (const lose of ["marker", "store", "exchange"] as const) {
    let clock = 0;
    let lost = false;
    const { vm, calls } = scriptedVm((command) => {
      clock += 1000;
      const which = command[0] === "bun" ? "exchange" : isMarker(command) ? "marker" : "store";
      if (which === lose && !lost) { lost = true; return "throw"; }
      return isMarker(command) ? marker("done", true) : isStore(command) ? { ok: true, output: rotated } : { ok: true, output: "done\n" };
    });
    expect([lose, await vmExchange(vm, input, guard(), { ...opts, now: () => clock, deadline: 85_000 })]).toEqual([lose, { dispatched: true, readBack: rotated, uncertain: false }]);
    expect(calls.filter(({ command }) => command[0] === "bun")).toHaveLength(1);
  }
});

test("round 3 (GPT's repro): two answers to initialize send the forced refresh once; packets after the shutdown are ignored", async () => {
  const dir = tempDir();
  expect(await drive(join(dir, "renew"), fakeCodex(dir, "duplicate"), storeText({ expiresAt: Date.now() + 3_600_000 }))).toBe("done\n");
  const sent = readFileSync(join(dir, "packets"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(sent.filter((packet) => packet.method === "account/read")).toHaveLength(1);
});

test("round 3 (GPT's repro): a writer reaped after a timed-out forced read leaves an unchanged marker, and that stays uncertain unless a rotation is read back", async () => {
  const dir = tempDir();
  expect(await drive(join(dir, "renew"), fakeCodex(dir, "stallAfterRead"), storeText({ expiresAt: Date.now() + 3_600_000 }), 500)).toBe("uncertain\n");
  expect(parseMarker(readFileSync(join(dir, "renew", DONE_MARKER), "utf8"))).toEqual({ word: "uncertain", changed: false });
  // As the host sees it: the unchanged store read once more, then the warning.
  const none = scriptedVm((command) => (isMarker(command) ? marker("uncertain", false) : isStore(command) ? { ok: true, output: input } : { ok: true, output: "uncertain\n" }));
  expect(await vmExchange(none.vm, input, guard(), opts)).toEqual({ dispatched: true, uncertain: true });
  expect(none.calls.filter(({ command }) => isStore(command))).toHaveLength(1);
  const found = scriptedVm((command) => (isMarker(command) ? marker("uncertain", false) : isStore(command) ? { ok: true, output: rotated } : { ok: true, output: "uncertain\n" }));
  expect(await vmExchange(found.vm, input, guard(), opts)).toEqual({ dispatched: true, readBack: rotated, uncertain: false });
});

test("round 3 (GPT's false-marker check): a marker that contradicts the driver (unchanged after a done, undispatched after a done) gets one checked read; still one exchange", async () => {
  for (const word of ["done", "undispatched"] as const) {
    const { vm, calls } = scriptedVm((command) => (isMarker(command) ? marker(word, false) : isStore(command) ? { ok: true, output: rotated } : { ok: true, output: "done\n" }));
    expect([word, await vmExchange(vm, input, guard(), opts)]).toEqual([word, { dispatched: true, readBack: rotated, uncertain: false }]);
    expect(calls.filter(({ command }) => command[0] === "bun")).toHaveLength(1);
  }
  // A failed exchange whose marker agrees and says unchanged: certain, nothing read.
  const agreed = scriptedVm((command) => (isMarker(command) ? marker("failed", false) : { ok: true, output: "failed\n" }));
  expect(await vmExchange(agreed.vm, input, guard(), opts)).toEqual({ dispatched: true, uncertain: false });
  expect(agreed.calls.filter(({ command }) => isStore(command))).toHaveLength(0);
});

test("H2: with an unchanged marker that contradicts the driver, a refused read of the store is tried again: the rotation found", async () => {
  let clock = 0;
  let refused = false;
  const { vm, calls } = scriptedVm((command) => {
    clock += 1000;
    if (isStore(command) && !refused) { refused = true; return "throw"; }
    return isMarker(command) ? marker("done", false) : isStore(command) ? { ok: true, output: rotated } : { ok: true, output: "done\n" };
  });
  expect(await vmExchange(vm, input, guard(), { ...opts, now: () => clock, deadline: 85_000 })).toEqual({ dispatched: true, readBack: rotated, uncertain: false });
  expect(calls.filter(({ command }) => isStore(command))).toHaveLength(2);
});
