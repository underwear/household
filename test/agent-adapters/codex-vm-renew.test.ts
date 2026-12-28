import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driverStatus, refreshDriver, RENEW_CODEX_ARGS, RENEW_FOLDER, vmExchange } from "../../src/agent-adapters/codex-app-server/vm-renew";
import type { SigninExecGuard, SigninVm } from "../../src/core/credential-source";
import { tempDir } from "../helpers";
import { storeText } from "./codex-store-fixture";

/** A fake `codex app-server`: records what it got, answers as `mode` says, and rotates the store on a forced refresh. */
function fakeCodex(dir: string, mode: "chatgpt" | "apiKey" | "request" | "stall" | "exit") {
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
});

test("the driver's other words: failed (not a ChatGPT account, a request from Codex, Codex exiting), undispatched (no Codex, no store)", async () => {
  const input = storeText({ expiresAt: Date.now() + 3_600_000 });
  for (const mode of ["apiKey", "request", "exit"] as const) {
    const dir = tempDir();
    expect([mode, await drive(join(dir, "renew"), fakeCodex(dir, mode), input)]).toEqual([mode, "failed\n"]);
  }
  const dir = tempDir();
  expect(await drive(join(dir, "renew"), [join(dir, "missing-codex")], input)).toBe("undispatched\n");
  expect(await drive(join(dir, "renew2"), fakeCodex(dir, "chatgpt"), "")).toBe("undispatched\n");
  expect(existsSync(join(dir, "packets"))).toBe(false);
});

test("H9: at its inner deadline the driver stops and reaps Codex (one ignoring SIGTERM too) and says uncertain", async () => {
  const dir = tempDir();
  const start = Date.now();
  expect(await drive(join(dir, "renew"), fakeCodex(dir, "stall"), storeText({ expiresAt: Date.now() + 3_600_000 }), 500)).toBe("uncertain\n");
  expect(Date.now() - start).toBeLessThan(8000);
});

test("only exactly one status word counts", () => {
  expect([driverStatus("done\n"), driverStatus(" failed "), driverStatus("done done"), driverStatus("token: x")]).toEqual(["done", "failed", undefined, undefined]);
});

/** A VM whose execs answer as `answer` says, recorded with their guards. */
function scriptedVm(answer: (command: string[], call: number) => { ok: boolean; output: string; unrun?: true } | "throw") {
  const calls: { command: string[]; stdin?: string; guard?: SigninExecGuard }[] = [];
  const vm: SigninVm = {
    exec: async (command, stdin, _timeout, guard) => {
      calls.push({ command, ...(stdin === undefined ? {} : { stdin }), ...(guard ? { guard } : {}) });
      const said = answer(command, calls.length);
      if (said === "throw") throw new Error("msb went away");
      return said;
    },
    close: async () => {},
  };
  return { vm, calls };
}
const guard = (signal = new AbortController().signal) => ({ still: () => true, signal });

test("vmExchange: the store goes in by stdin only, the paths are absolute, the driver's output is capped", async () => {
  const input = storeText({ expiresAt: Date.now() + 3_600_000 });
  const rotated = storeText({ expiresAt: Date.now() + 9e8, refresh: "refresh-rotated" });
  const { vm, calls } = scriptedVm((command) => (command[0] === "cat" ? { ok: true, output: rotated } : { ok: true, output: "done\n" }));
  expect(await vmExchange(vm, input, guard())).toEqual({ dispatched: true, readBack: rotated });
  expect(calls[0]!.command.slice(0, 2)).toEqual(["bun", "-e"]);
  expect(calls[0]!.stdin).toBe(input);
  expect(calls[0]!.guard!.maxOutput).toBe(256);
  expect(calls[1]!.command).toEqual(["cat", `${RENEW_FOLDER}/auth.json`]);
  // Nothing of the store on any command line.
  const refresh = JSON.parse(input).tokens.refresh_token as string;
  expect(calls.some(({ command }) => command.join(" ").includes(refresh))).toBe(false);
});

test("vmExchange: refused before it ran, or Codex never started: nothing sent, nothing read back", async () => {
  const refused = scriptedVm(() => ({ ok: false, output: "", unrun: true }));
  expect(await vmExchange(refused.vm, "{}", guard())).toEqual({ dispatched: false, refused: true });
  const undispatched = scriptedVm(() => ({ ok: true, output: "undispatched\n" }));
  expect(await vmExchange(undispatched.vm, "{}", guard())).toEqual({ dispatched: false, refused: false });
  expect([refused.calls.length, undispatched.calls.length]).toEqual([1, 1]);
});

test("H9: after a possible dispatch (failed, uncertain, a thrown or garbled exec) the store is read back, retried, and the exchange never run twice", async () => {
  const rotated = storeText({ expiresAt: Date.now() + 9e8, refresh: "refresh-rotated" });
  for (const first of [{ ok: true, output: "failed\n" }, { ok: false, output: "" }, "throw" as const, { ok: true, output: "garbled" }]) {
    // The first read-back fails (the writer may still be finishing), the second has the store.
    const { vm, calls } = scriptedVm((command, call) => (command[0] === "cat" ? (call === 2 ? { ok: false, output: "" } : { ok: true, output: rotated }) : first));
    expect(await vmExchange(vm, "{}", guard())).toEqual({ dispatched: true, readBack: rotated });
    expect(calls.filter(({ command }) => command[0] === "bun")).toHaveLength(1);
  }
  // Nothing comes back at all: dispatched, nothing read (the worker says so in fixed words).
  const none = scriptedVm((command) => (command[0] === "cat" ? { ok: false, output: "" } : { ok: true, output: "uncertain\n" }));
  expect(await vmExchange(none.vm, "{}", guard())).toEqual({ dispatched: true });
  expect(none.calls.filter(({ command }) => command[0] === "cat")).toHaveLength(3);
}, 30_000);

test("M5: a removal's signal ends the read-back too", async () => {
  const controller = new AbortController();
  const { vm, calls } = scriptedVm((command) => { if (command[0] === "bun") controller.abort(); return { ok: false, output: "" }; });
  expect(await vmExchange(vm, "{}", guard(controller.signal))).toEqual({ dispatched: true });
  expect(calls.map(({ command }) => command[0])).toEqual(["bun"]);
  expect(calls[0]!.guard!.signal).toBe(controller.signal);
});
