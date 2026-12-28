import { expect, test } from "bun:test";
import type { DeviceLogin, DeviceSignin, SigninPhase } from "../../src/core/credential-source";
import { SourceSignins } from "../../src/app/source-signins";
import { HouseholdError } from "../../src/core/errors";

/*
 * Device sign-ins as every client asks for them (P6.4b M4): an id chosen before the start is awaited, the start's
 * phases while its VM comes up, a cancel by that id before the code is shown, a late result never standing for the next.
 */

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

/** A device flow whose starts the test settles by hand, each told its phases and signal. */
function manualFlow(opts: { ignoreSignal?: boolean } = {}) {
  const starts: { name: string; progress?: (phase: SigninPhase) => void; signal?: AbortSignal; resolve: (login: DeviceLogin) => void; reject: (error: Error) => void; cancelled: number }[] = [];
  const flow: DeviceSignin = {
    start: (name, _note, options) => new Promise<DeviceLogin>((resolve, reject) => {
      const entry = { name, ...(options?.progress ? { progress: options.progress } : {}), ...(options?.signal ? { signal: options.signal } : {}), resolve, reject, cancelled: 0 };
      starts.push(entry);
      if (!opts.ignoreSignal) options?.signal?.addEventListener("abort", () => reject(new HouseholdError("this ChatGPT sign-in was replaced or cancelled; no key was saved")), { once: true });
    }),
  };
  const login = (entry: (typeof starts)[number]): DeviceLogin => ({ url: "https://auth.openai.com/codex/device", code: "FRZT-9KQ2M", done: new Promise(() => {}), cancel: () => { entry.cancelled++; return true; } });
  return { flow, starts, login };
}
const signins = (flow: DeviceSignin, now = () => Date.now()) => new SourceSignins({ apply: async () => {}, flows: [{ source: { id: "codex-chatgpt", service: "ChatGPT", about: [] }, mint: { kind: "device", flow } }], now });

test("M4: a device start has its id (the caller's) before it answers: followed with its phases, then waiting", async () => {
  const { flow, starts, login } = manualFlow();
  const s = signins(flow);
  const starting = s.start("codex-chatgpt", "k", undefined, A);
  await Bun.sleep(0);
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ flow: "device", id: A, status: "starting", progress: null });
  starts[0]!.progress?.("queued");
  expect(s.state("codex-chatgpt", "k").progress?.phase).toBe("queued");
  starts[0]!.progress?.("image");
  expect(s.state("codex-chatgpt", "k").progress?.phase).toBe("image");
  starts[0]!.progress?.("booting");
  starts[0]!.progress?.("login");
  expect(s.state("codex-chatgpt", "k").progress?.phase).toBe("login");
  starts[0]!.resolve(login(starts[0]!));
  expect(await starting).toMatchObject({ id: A, flow: "device", url: "https://auth.openai.com/codex/device", code: "FRZT-9KQ2M" });
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: A, status: "waiting", progress: null });
  s.stopAll();
});

test("M4: a cancel by its id before it answers gives the start up (its VM's start aborted); the POST says so", async () => {
  const { flow, starts } = manualFlow();
  const s = signins(flow);
  const starting = s.start("codex-chatgpt", "k", undefined, A).then(() => "started", (error: Error) => error.message);
  await Bun.sleep(0);
  await s.cancelKey("codex-chatgpt", "k", A);
  expect(starts[0]!.signal?.aborted).toBe(true);
  expect(await starting).toContain("replaced or cancelled");
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: null, status: "none" });
  // Another id of that key does not cancel it.
  const other = s.start("codex-chatgpt", "k", undefined, B);
  await Bun.sleep(0);
  await s.cancelKey("codex-chatgpt", "k", A);
  expect(starts[1]!.signal?.aborted).toBe(false);
  s.stopAll();
  await other.catch(() => {});
});

test("M4: a late result never stands for the next attempt: a replaced start that answers after is cancelled at once", async () => {
  // A flow that answers late whatever its signal said.
  const { flow, starts, login } = manualFlow({ ignoreSignal: true });
  const s = signins(flow);
  // A start whose flow ignores its signal and answers late anyway.
  const first = s.start("codex-chatgpt", "k", undefined, A).then(() => "started", (error: Error) => error.message);
  await Bun.sleep(0);
  const second = s.start("codex-chatgpt", "k", undefined, B);
  await Bun.sleep(0);
  starts[0]!.resolve(login(starts[0]!));
  expect(await first).not.toBe("started");
  expect(starts[0]!.cancelled).toBe(1);
  starts[1]!.resolve(login(starts[1]!));
  expect(await second).toMatchObject({ id: B });
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: B, status: "waiting" });
  // The same id is no new sign-in.
  await expect(s.start("codex-chatgpt", "k", undefined, B)).rejects.toThrow("started or cancelled already");
  s.stopAll();
});

test("M4: a start still coming up (an image's download) is never swept as left behind", async () => {
  let clock = 1_000_000;
  const { flow, starts, login } = manualFlow();
  const s = signins(flow, () => clock);
  const starting = s.start("codex-chatgpt", "k", undefined, A);
  await Bun.sleep(0);
  clock += 30 * 60_000;
  // Another start of another key sweeps the old entries.
  void s.start("codex-chatgpt", "other", undefined, B).catch(() => {});
  await Bun.sleep(0);
  expect(starts[0]!.signal?.aborted).toBe(false);
  starts[0]!.resolve(login(starts[0]!));
  expect(await starting).toMatchObject({ id: A });
  s.stopAll();
});

test("review H1: a note household.yaml would refuse is refused at the start, before any VM is asked for", async () => {
  const { flow, starts } = manualFlow();
  const s = signins(flow);
  const long = s.start("codex-chatgpt", "k", "n".repeat(201), A).then(() => "started", (error: Error) => error.message);
  const twoLines = s.start("codex-chatgpt", "k2", "two\nlines", B).then(() => "started", (error: Error) => error.message);
  await Bun.sleep(0);
  expect(starts).toHaveLength(0);
  expect(await long).toContain("200 characters at most");
  expect(await twoLines).toContain("one line");
  s.stopAll();
});

test("review M3 (GPT's repro): a sign-in being saved is neither replaced nor cancelled; the client is told too late; its outcome stays to be read", async () => {
  const { flow, starts } = manualFlow();
  const s = signins(flow);
  const finished = Promise.withResolvers<void>();
  const starting = s.start("codex-chatgpt", "k", undefined, A);
  await Bun.sleep(0);
  // Its login says it can't be cancelled any more (saving).
  starts[0]!.resolve({ url: "https://auth.openai.com/codex/device", code: "FRZT-9KQ2M", done: finished.promise, cancel: () => false });
  await starting;
  await expect(s.start("codex-chatgpt", "k", undefined, B)).rejects.toThrow("is being saved right now");
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: A, status: "waiting" });
  expect(await s.cancelKey("codex-chatgpt", "k", A)).toEqual({ tooLate: true });
  finished.resolve();
  await Bun.sleep(10);
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: A, status: "done" });
  s.stopAll();
});

test("review M5 (GPT's repros): an id once used or cancelled is never started again; a cancel that comes before its POST stops that POST", async () => {
  const { flow, starts, login } = manualFlow();
  const s = signins(flow);
  const first = s.start("codex-chatgpt", "k", undefined, A).catch(() => {});
  await Bun.sleep(0);
  const second = s.start("codex-chatgpt", "k", undefined, B);
  await Bun.sleep(0);
  await first;
  // A's id again, after its replacement: refused (a delayed DELETE of the first A could never reach a third).
  await expect(s.start("codex-chatgpt", "k", undefined, A)).rejects.toThrow("started or cancelled already");
  starts[1]!.resolve(login(starts[1]!));
  await second;
  // A DELETE that comes before its POST: the POST, once it comes, never starts, and the live one is left alone.
  const C = "33333333-3333-4333-8333-333333333333";
  await s.cancelKey("codex-chatgpt", "k", C);
  await expect(s.start("codex-chatgpt", "k", undefined, C)).rejects.toThrow("started or cancelled already");
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: B, status: "waiting" });
  s.stopAll();
});

test("review M5 round 2 (GPT's repro): 256 cancels for another key never evict an earlier cancel; past a key's bound a cancel is refused (try again), never one forgotten", async () => {
  let clock = 1_000_000;
  const { flow, starts, login } = manualFlow();
  const s = signins(flow, () => clock);
  // A's DELETE before its POST; then B starts for the same key and waits.
  await s.cancelKey("codex-chatgpt", "k", A);
  const second = s.start("codex-chatgpt", "k", undefined, B);
  await Bun.sleep(0);
  starts[0]!.resolve(login(starts[0]!));
  await second;
  // A burst of 256 DELETEs with distinct ids, for another key.
  const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
  for (let n = 0; n < 256; n++) await s.cancelKey("codex-chatgpt", "other", id(n));
  // A's delayed POST: still refused; B untouched, no second login.
  await expect(s.start("codex-chatgpt", "k", undefined, A)).rejects.toThrow("started or cancelled already");
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: B, status: "waiting" });
  expect(starts).toHaveLength(1);
  expect(starts[0]!.cancelled).toBe(0);
  // One more for that key is refused, said as worth trying again; every earlier one still stands.
  await expect(s.cancelKey("codex-chatgpt", "other", id(256))).rejects.toThrow("try again in a few minutes");
  await expect(s.start("codex-chatgpt", "other", undefined, id(0))).rejects.toThrow("started or cancelled already");
  // Past their time (any request with them long gone), they make room again.
  clock += 21 * 60_000;
  expect(await s.cancelKey("codex-chatgpt", "other", id(256))).toEqual({ tooLate: false });
  s.stopAll();
});

test("review M6 (GPT's repro): a code issued after a long start is not swept before anyone could ask about it", async () => {
  let clock = 1_000_000;
  const { flow, starts, login } = manualFlow();
  const s = signins(flow, () => clock);
  const starting = s.start("codex-chatgpt", "k", undefined, A);
  await Bun.sleep(0);
  clock += 21 * 60_000;
  starts[0]!.resolve(login(starts[0]!));
  await starting;
  // Another key's start sweeps right after the code went out: this one stays.
  void s.start("codex-chatgpt", "other", undefined, B).catch(() => {});
  await Bun.sleep(0);
  expect(starts[0]!.cancelled).toBe(0);
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ id: A, status: "waiting" });
  s.stopAll();
});

test("review Opus m4: no 'waiting for a place' until the start really waits: no phase at first", async () => {
  const { flow, starts } = manualFlow();
  const s = signins(flow);
  void s.start("codex-chatgpt", "k", undefined, A).catch(() => {});
  await Bun.sleep(0);
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ status: "starting", progress: null });
  starts[0]!.progress?.("queued");
  expect(s.state("codex-chatgpt", "k").progress?.phase).toBe("queued");
  s.stopAll();
});

test("review: a failed start or sign-in tells only Household's own words, never another error's text", async () => {
  const { flow, starts, login } = manualFlow();
  const s = signins(flow);
  const starting = s.start("codex-chatgpt", "k", undefined, A).then(() => "started", (error: Error) => error.message);
  await Bun.sleep(0);
  starts[0]!.reject(new Error("EACCES /Users/someone/.config/household/household.yaml"));
  expect(await starting).toBe("the sign-in did not finish; no key was saved");
  const done = Promise.withResolvers<void>();
  const again = s.start("codex-chatgpt", "k", undefined, B);
  await Bun.sleep(0);
  starts[1]!.resolve({ ...login(starts[1]!), done: done.promise });
  await again;
  done.reject(new Error("ENOENT /Users/someone/.config/household/household.yaml.lock"));
  await Bun.sleep(10);
  expect(s.state("codex-chatgpt", "k")).toMatchObject({ status: "failed", error: "the sign-in did not finish; no key was saved" });
  s.stopAll();
});
