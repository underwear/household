import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { DEVICE_PAGE, LOGIN_ARGS, LOGIN_FOLDER, LOGIN_LOG } from "../../src/agent-adapters/codex-app-server/vm-login";
import { configKeys, credentialRoot } from "../../src/app/credential-sources";
import { knownChannelKinds } from "../../src/app/kinds";
import { HouseholdError } from "../../src/core/errors";
import { KeyEditRefused, type CredentialKeys, type SigninPhase, type SigninVm } from "../../src/core/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { readKeyFile, removeKeyFile, removeKeyFolder, writeKeyFile } from "../../src/infra/key-folders";
import { tempDir, waitFor } from "../helpers";
import { storeText } from "./codex-store-fixture";

/*
 * ChatGPT device sign-ins in a throwaway VM (P6.4b), at the source: a scripted VM stands in for the Codex image (its
 * login's exec, its log, the store it saves); the stores and household.yaml are real, in a temp folder.
 */

const PROMPT = "Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mFRZT-9KQ2M\u001b[0m\n";
const fresh = (refresh: string, account = "own-account") => storeText({ expiresAt: Date.now() + 3_600_000, issuedAt: Date.now(), account, refresh });

/** A VM of the Codex image as a sign-in sees it: its login exits once `finish` is called (ok or not), the store it saved. */
function loginVm(options: { prompt?: string; store?: string } = {}) {
  const exited = Promise.withResolvers<boolean>();
  const vm = {
    calls: [] as string[][], closed: 0, store: options.store, prompt: options.prompt ?? PROMPT,
    finish: (ok = true) => exited.resolve(ok),
    exec: async (command: string[]) => {
      vm.calls.push(command);
      if (command[0] === "bun") return { ok: await exited.promise, output: "" };
      if (command[0] === "cat" && command[1] === LOGIN_LOG) return { ok: true, output: vm.prompt };
      if (command[0] === "cat" && command[1] === `${LOGIN_FOLDER}/auth.json`) return vm.store === undefined ? { ok: false, output: "" } : { ok: true, output: vm.store };
      return { ok: false, output: "" };
    },
    close: async () => { vm.closed++; exited.resolve(false); },
  };
  return vm;
}

/** The source as the daemon starts it, its sign-in VMs `vms` in order; `keys` may stand in for the config's. */
function rig(options: { removing?: (name: string) => string | undefined; keys?: (config: ConfigStore) => CredentialKeys; launch?: (signal: AbortSignal, progress?: (phase: SigninPhase) => void) => Promise<SigninVm>; write?: (real: () => Promise<void>) => Promise<void> } = {}) {
  const configFile = join(tempDir(), "household.yaml");
  const config = new ConfigStore(configFile, knownChannelKinds, []);
  const root = credentialRoot(configFile, codexSubscription);
  const vms: ReturnType<typeof loginVm>[] = [];
  let launches = 0;
  const live = codexSubscription.start!({
    root, keys: options.keys ? options.keys(config) : configKeys(config),
    launch: async (mode, progress, signal) => {
      expect(mode).toBe("signin");
      launches++;
      if (options.launch) return options.launch(signal!, progress);
      const vm = vms.shift();
      if (!vm) throw new HouseholdError("no VM");
      return vm;
    },
    readKeyFile: (key, file, max) => readKeyFile(root, key, file, max),
    writeKeyFile: (key, file, text) => (options.write ? options.write(() => writeKeyFile(root, key, file, text)) : writeKeyFile(root, key, file, text)),
    removeKey: async (key) => { await removeKeyFolder(root, key); },
    removeKeyFile: async (key, file) => { await removeKeyFile(root, key, file); },
    ...(options.removing ? { removing: options.removing } : {}),
  });
  if (live.mint?.kind !== "device") throw new Error("not a device sign-in");
  const flow = live.mint.flow;
  return { config, root, live, flow, vms, launches: () => launches, store: (name: string) => join(root, name, "auth.json") };
}

test("a device sign-in in a VM: the pinned page and its code; Codex's own login, as always, in the VM; the store saved as Codex wrote it, private; only a marker in the config", async () => {
  const r = rig();
  const text = fresh("refresh-one");
  const vm = loginVm({ store: text });
  r.vms.push(vm);
  const bunSpawn = spyOn(Bun, "spawn");
  const nodeSpawn = spyOn(childProcess, "spawn");
  try {
    const login = await r.flow.start("subscription", "family plan");
    expect({ url: login.url, code: login.code }).toEqual({ url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
    vm.finish();
    await login.done;
    // Nothing of Codex ran on this computer.
    expect([...bunSpawn.mock.calls, ...nodeSpawn.mock.calls].map((call) => JSON.stringify(call[0]))).toEqual([]);
  } finally { bunSpawn.mockRestore(); nodeSpawn.mockRestore(); }
  // The login's driver carries Codex's arguments exactly (TOML quotes and all), nothing of a store on any command line.
  const driver = vm.calls.find((command) => command[0] === "bun")!;
  expect(driver[2]).toContain(JSON.stringify(LOGIN_ARGS));
  expect(readFileSync(r.store("subscription"), "utf8")).toBe(text);
  expect(statSync(r.store("subscription")).mode & 0o777).toBe(0o600);
  const written = readFileSync(join(r.root, "..", "household.yaml"), "utf8");
  expect(written).toContain("codex-chatgpt:own-account");
  expect(written).toContain("family plan");
  expect(written).not.toContain("refresh-one");
  expect(vm.closed).toBeGreaterThan(0);
});

test("unsafe names and existing API keys are refused before any VM boots", async () => {
  const r = rig();
  await expect(r.flow.start("../outside")).rejects.toThrow("invalid key name");
  await r.config.addKey("subscription", { provider: "openai", value: "sk-api-existing-key-of-the-test" });
  await expect(r.flow.start("subscription")).rejects.toThrow("choose another name");
  expect(r.launches()).toBe(0);
});

test("H3: a prompt with an unexpected link is refused in fixed words: nothing is shown, the VM closed, the attempt let go", async () => {
  const r = rig();
  const vm = loginVm({ prompt: PROMPT.replace("Follow these steps", "Visit https://evil.example/device. Follow these steps") });
  r.vms.push(vm);
  const failed = await r.flow.start("subscription").then(() => "started", (error: Error) => error.message);
  expect(failed).toBe("Codex showed a sign-in prompt Household does not pass on (an unexpected link or code); no sign-in was started. Start again.");
  expect(failed).not.toContain("evil");
  expect(vm.closed).toBeGreaterThan(0);
  // The next attempt of that key starts.
  const next = loginVm({ store: fresh("refresh-next") });
  r.vms.push(next);
  const login = await r.flow.start("subscription");
  next.finish();
  await login.done;
});

test("H6 and M4: one attempt per key; a replaced one's late result never stands; the newer is saved", async () => {
  const r = rig();
  const first = loginVm({ store: fresh("refresh-a") });
  const second = loginVm({ store: fresh("refresh-b") });
  r.vms.push(first, second);
  const a = await r.flow.start("subscription");
  await expect(r.flow.start("subscription")).rejects.toThrow("a ChatGPT sign-in of key 'subscription' is already under way");
  a.cancel();
  const b = await r.flow.start("subscription");
  // The first's Codex finishes after all (its VM was closed, but say it saved): never promoted over the next.
  first.finish(true);
  await expect(a.done).rejects.toThrow("no key was saved");
  second.finish();
  await b.done;
  expect(JSON.parse(readFileSync(r.store("subscription"), "utf8")).tokens.refresh_token).toBe("refresh-b");
});

test("H6 (GPT's scenario): a confirmed removal ends a sign-in under way, a start in progress included; the name reused later is never written by it", async () => {
  const r = rig();
  // A re-sign-in under way when its key is removed and its deletion is over: its login finishing then saves nothing.
  const vm = loginVm({ store: fresh("refresh-late") });
  r.vms.push(vm);
  const login = await r.flow.start("subscription");
  const hold = r.live.hold!("subscription");
  hold.abort();
  await r.live.forget!("subscription");
  hold.release();
  vm.finish();
  await expect(login.done).rejects.toThrow("no key was saved");
  expect(existsSync(r.store("subscription"))).toBe(false);
  expect((await r.config.load()).keys).toEqual([]);
  // A start whose VM is still coming when the removal is confirmed: given up, its late VM closed.
  const booting = Promise.withResolvers<SigninVm>();
  const slow = rig({ launch: () => booting.promise });
  const starting = slow.flow.start("subscription").then(() => "started", (error: Error) => error.message);
  await Bun.sleep(10);
  slow.live.hold!("subscription").abort();
  const late = loginVm({ store: fresh("refresh-x") });
  booting.resolve(late);
  expect(await starting).toContain("no key was saved");
  expect(late.closed).toBeGreaterThan(0);
});

test("H6: the stop's signal ends every sign-in not saving yet and refuses new ones; a removal during the save is ordered after it", async () => {
  const r = rig();
  const vm = loginVm({ store: fresh("refresh-stop") });
  r.vms.push(vm);
  const login = await r.flow.start("subscription");
  r.live.closeSignins!();
  vm.finish();
  await expect(login.done).rejects.toThrow("no key was saved");
  await expect(r.flow.start("other")).rejects.toThrow("Household is stopping");
  expect(existsSync(r.store("subscription"))).toBe(false);
  // Saving already: the removal that comes then waits for the store's lock, and deletes what was saved.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slowKeys = rig({ keys: (config) => { const keys = configKeys(config); return { ...keys, add: async (name, fields) => { await gate; await keys.add(name, fields); } }; } });
  const saving = loginVm({ store: fresh("refresh-saving") });
  slowKeys.vms.push(saving);
  const during = await slowKeys.flow.start("subscription");
  saving.finish();
  await Bun.sleep(30);
  const hold = slowKeys.live.hold!("subscription");
  hold.abort();
  const forgetting = slowKeys.live.forget!("subscription");
  release();
  await during.done;
  await forgetting;
  hold.release();
  expect(existsSync(slowKeys.store("subscription"))).toBe(false);
});

test("a sign-in whose saved store is no usable ChatGPT store is refused before promotion: the key's working store stays", async () => {
  const r = rig();
  const good = fresh("refresh-good");
  const first = loginVm({ store: good });
  r.vms.push(first);
  const a = await r.flow.start("subscription");
  first.finish();
  await a.done;
  for (const bad of ["{\"half\":", storeText({ expiresAt: Date.now() - 3_600_000, account: "own-account" }), fresh("refresh-other", "account-2").replace("account-2", "acc/ount")]) {
    const again = loginVm({ store: bad });
    r.vms.push(again);
    const b = await r.flow.start("subscription");
    again.finish();
    await expect(b.done).rejects.toThrow("no key was saved");
    expect(readFileSync(r.store("subscription"), "utf8")).toBe(good);
  }
});

test("H7: an account switch the config definitely refuses (KeyEditRefused) puts the previous store back (never a transactional promise)", async () => {
  let refuse = false;
  const r = rig({ keys: (config) => { const keys = configKeys(config); return { ...keys, update: async (name, fields, replaces) => { if (refuse) throw new KeyEditRefused(name); await keys.update(name, fields, replaces); } }; } });
  const before = fresh("refresh-a", "own-account");
  const first = loginVm({ store: before });
  r.vms.push(first);
  const a = await r.flow.start("subscription");
  first.finish();
  await a.done;
  refuse = true;
  const switched = loginVm({ store: fresh("refresh-b", "other-account") });
  r.vms.push(switched);
  const b = await r.flow.start("subscription");
  switched.finish();
  await expect(b.done).rejects.toThrow("was not saved");
  expect(readFileSync(r.store("subscription"), "utf8")).toBe(before);
});

/** A sign-in of key `name` saved through `r` (its store `text`). */
async function signedIn(r: ReturnType<typeof rig>, name: string, text: string, note?: string) {
  const vm = loginVm({ store: text });
  r.vms.push(vm);
  const login = await r.flow.start(name, note);
  vm.finish();
  return login.done;
}

test("review H1 (GPT's repro, the real config): an account switch whose note the config refuses keeps the previous account's store", async () => {
  const r = rig();
  const before = fresh("refresh-a", "own-account");
  // A working key for account A with no note of its own (so the new note is the one written).
  await r.config.addKey("subscription", { provider: "openai", value: "codex-chatgpt:own-account" });
  await writeKeyFile(r.root, "subscription", "auth.json", before);
  // A 201-character note: household.yaml's rule refuses the update before anything is written (ConfigInvalid, an OwnerError).
  await expect(signedIn(r, "subscription", fresh("refresh-b", "other-account"), "n".repeat(201))).rejects.toThrow("was not saved");
  expect(readFileSync(r.store("subscription"), "utf8")).toBe(before);
  expect((await r.config.load()).keys[0]!.value).toBe("codex-chatgpt:own-account");
});

test("review H1 (GPT's repro): a config lock held past its wait refuses the switch before any write: the previous store is put back", async () => {
  const { withFileLock } = await import("../../src/infra/file-lock");
  const { canonicalConfigPath } = await import("../../src/infra/config-count");
  const released = Promise.withResolvers<void>();
  let holding: Promise<unknown> | undefined;
  let lockIt = false;
  // Another process takes the config's lock right as the switch's update asks for it (after its file was written).
  const r = rig({ keys: (config) => { const keys = configKeys(config); return { ...keys, update: async (name, fields, replaces) => {
    if (lockIt) {
      let held!: () => void;
      const taken = new Promise<void>((resolve) => { held = resolve; });
      holding = withFileLock(canonicalConfigPath(join(r.root, "..", "household.yaml")), () => { held(); return released.promise; }, 10_000);
      await taken;
    }
    await keys.update(name, fields, replaces);
  } }; } });
  const before = fresh("refresh-a", "own-account");
  await signedIn(r, "subscription", before);
  lockIt = true;
  expect(await signedIn(r, "subscription", fresh("refresh-b", "other-account")).then(() => "saved", (error: Error) => error.message)).toContain("was not saved");
  released.resolve();
  await holding;
  expect(readFileSync(r.store("subscription"), "utf8")).toBe(before);
}, 20_000);

test("review H1 round 2 (GPT's repros): a write count that refuses the switch (at its largest; in a folder it can't be written in) is a refusal: the previous account's store is put back", async () => {
  const { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { countFileOf } = await import("../../src/infra/config-count");
  const before = fresh("refresh-a", "own-account");
  // At the largest count Household keeps: the count refuses the write, household.yaml as it was.
  const full = rig();
  await signedIn(full, "subscription", before);
  const fullConfig = join(full.root, "..", "household.yaml");
  writeFileSync(countFileOf(fullConfig), `${Number.MAX_SAFE_INTEGER}\n`);
  const yaml = readFileSync(fullConfig, "utf8");
  expect(await signedIn(full, "subscription", fresh("refresh-b", "other-account")).then(() => "saved", (error: Error) => error.message)).toContain("was not saved");
  expect(readFileSync(full.store("subscription"), "utf8")).toBe(before);
  expect(readFileSync(fullConfig, "utf8")).toBe(yaml);
  // The count's file moved into a folder it can't be written in (0500) and linked back.
  const locked = rig();
  await signedIn(locked, "subscription", before);
  const lockedConfig = join(locked.root, "..", "household.yaml");
  const folder = join(tempDir(), "counts");
  mkdirSync(folder);
  renameSync(countFileOf(lockedConfig), join(folder, "writes"));
  symlinkSync(join(folder, "writes"), countFileOf(lockedConfig));
  chmodSync(folder, 0o500);
  try {
    // The count's new text can't be written beside it (EACCES): refused before household.yaml could change.
    expect(await signedIn(locked, "subscription", fresh("refresh-c", "other-account")).then(() => "saved", (error: Error) => error.message)).toContain("was not saved");
    expect(readFileSync(locked.store("subscription"), "utf8")).toBe(before);
    expect((await locked.config.load()).keys[0]!.value).toBe("codex-chatgpt:own-account");
  } finally { chmodSync(folder, 0o700); }
});

test("review H1: a previous store that can't be read is never overwritten; a restore that fails is said", async () => {
  const { chmodSync } = await import("node:fs");
  const r = rig();
  const before = fresh("refresh-a", "own-account");
  await signedIn(r, "subscription", before);
  chmodSync(r.store("subscription"), 0o000);
  await expect(signedIn(r, "subscription", fresh("refresh-b", "other-account"))).rejects.toThrow("could not be read, so it was left as it is");
  chmodSync(r.store("subscription"), 0o600);
  expect(readFileSync(r.store("subscription"), "utf8")).toBe(before);
  // The restore itself fails: said, in fixed words.
  let refuse = false, writes = 0;
  const failing = rig({
    keys: (config) => { const keys = configKeys(config); return { ...keys, update: async (name, fields, replaces) => { if (refuse) throw new KeyEditRefused(name); await keys.update(name, fields, replaces); } }; },
    write: async (real) => { writes++; if (refuse && writes > 1) throw new Error("disk full"); await real(); },
  });
  await signedIn(failing, "subscription", before);
  refuse = true;
  writes = 0;
  await expect(signedIn(failing, "subscription", fresh("refresh-b", "other-account"))).rejects.toThrow("could not be put back: sign in again");
});

test("review H2 (GPT's repros): a refused add removes only the file it wrote (an older kept copy stays); a committed add whose edit then throws keeps it", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const r = rig();
  const kept = join(r.root, "k", ".household-auth-kept-ABC123", "home");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "auth.json"), "{\"older\":\"copy\"}\n");
  // A two-line note: refused by the config before anything is written.
  await expect(signedIn(r, "k", fresh("refresh-k"), "line one\nline two")).rejects.toThrow("was not saved");
  expect(existsSync(r.store("k"))).toBe(false);
  expect(readFileSync(join(kept, "auth.json"), "utf8")).toBe("{\"older\":\"copy\"}\n");
  // The add is written, then something after it throws (a lock's release, say): the store stays with its key.
  const late = rig({ keys: (config) => { const keys = configKeys(config); return { ...keys, add: async (name, fields) => { await keys.add(name, fields); throw new Error("lock release failed"); } }; } });
  await expect(signedIn(late, "k", fresh("refresh-late"))).rejects.toThrow();
  expect(existsSync(late.store("k"))).toBe(true);
  expect((await late.config.load()).keys.map((key) => key.name)).toEqual(["k"]);
});

test("review M3: a sign-in being saved can't be cancelled (too late is said), and its outcome still lands", async () => {
  const gate = Promise.withResolvers<void>();
  const r = rig({ keys: (config) => { const keys = configKeys(config); return { ...keys, add: async (name, fields) => { await gate.promise; await keys.add(name, fields); } }; } });
  const vm = loginVm({ store: fresh("refresh-saving") });
  r.vms.push(vm);
  const login = await r.flow.start("subscription");
  vm.finish();
  await Bun.sleep(30);
  expect(login.cancel()).toBe(false);
  await expect(r.flow.start("subscription")).rejects.toThrow("is being saved right now");
  gate.resolve();
  await login.done;
  expect(existsSync(r.store("subscription"))).toBe(true);
});

test("M4: the start's phases are told as they come (waiting for a place, the image, the boot, the login); its signal gives it up and closes a late VM", async () => {
  const told: SigninPhase[] = [];
  const r = rig({ launch: async (_signal, progress) => { progress?.("queued"); progress?.("image"); progress?.("booting"); const vm = loginVm({ store: fresh("refresh-p") }); setTimeout(() => vm.finish(), 10); return vm; } });
  const login = await r.flow.start("subscription", undefined, { progress: (phase) => told.push(phase) });
  await login.done;
  expect(told).toEqual(["queued", "image", "booting", "login"]);
  const booting = Promise.withResolvers<SigninVm>();
  const slow = rig({ launch: () => booting.promise });
  const controller = new AbortController();
  const starting = slow.flow.start("subscription", undefined, { signal: controller.signal }).then(() => "started", (error: Error) => error.message);
  await Bun.sleep(10);
  controller.abort();
  // Given up while its VM is still coming: the start ends now, not when the VM comes; the late VM is closed.
  expect(await starting).toContain("no key was saved");
  const late = loginVm();
  booting.resolve(late);
  await waitFor(() => late.closed > 0);
});

test("H6: the attempt is registered before anything is awaited: a removal confirmed in the same moment the start is asked ends it", async () => {
  const r = rig();
  const vm = loginVm({ store: fresh("refresh-a") });
  r.vms.push(vm);
  const starting = r.flow.start("subscription").then(() => "started", (error: Error) => error.message);
  r.live.hold!("subscription").abort();
  expect(await starting).toContain("no key was saved");
  expect(existsSync(r.store("subscription"))).toBe(false);
});

test("H6: identity is checked again under the store's lock: a removal confirmed while the save waits for the lock saves nothing", async () => {
  const configFile = join(tempDir(), "household.yaml");
  const config = new ConfigStore(configFile, knownChannelKinds, []);
  const root = credentialRoot(configFile, codexSubscription);
  const { CodexRenewals } = await import("../../src/agent-adapters/codex-app-server/renewals");
  const renewals = new CodexRenewals({ readStore: async () => undefined, writeStore: async () => {}, launch: () => Promise.reject(new Error("no")), exchange: async () => ({ dispatched: false, refused: true, ran: false }) });
  const { startCodexSubscriptions } = await import("../../src/agent-adapters/codex-app-server/credential-source");
  const vm = loginVm({ store: fresh("refresh-locked") });
  const live = startCodexSubscriptions({
    root, keys: configKeys(config), launch: async () => vm,
    readKeyFile: (key, file, max) => readKeyFile(root, key, file, max), writeKeyFile: (key, file, text) => writeKeyFile(root, key, file, text), removeKey: async (key) => { await removeKeyFolder(root, key); },
  }, renewals);
  if (live.mint?.kind !== "device") throw new Error("not a device sign-in");
  const login = await live.mint.flow.start("subscription");
  // The store's lock is held (a renewal's write, say) as the login finishes.
  const locked = Promise.withResolvers<void>();
  const holding = renewals.lock("subscription", () => locked.promise);
  vm.finish();
  await Bun.sleep(30);
  live.hold!("subscription").abort();
  locked.resolve();
  await holding;
  await expect(login.done).rejects.toThrow("no key was saved");
  expect(existsSync(join(root, "subscription", "auth.json"))).toBe(false);
});
