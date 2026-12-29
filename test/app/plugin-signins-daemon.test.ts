import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitFor } from "../helpers";
import { CODE, FIXTURE_FACTS, folderOf, pair } from "./signin-kit";
import { apiSignin, botOn, keyView, FIXTURE, gatewayToken, householdFixture, renew, signerState, signinDaemon, tokenOf, verify } from "./signin-daemon-kit";

/*
 * P6.8a through the daemon (p68-design.md §4, §8): the signer's `fixture-signin` as a key source whose sign-ins core
 * stores, over real config, SQLite, plugin host, gateway and API, with a fake VM. Each test names the matrix row it
 * covers.
 */

const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const storeRoot = (f: Awaited<ReturnType<typeof householdFixture>>) => join(dirname(f.paths.configFile), FIXTURE_FACTS.folder);

test("a sign-in through the API adds the key (marker, fixed note); a bot on it gets the token at the gateway; the owner sees the checked email and org, the log never does", async () => {
  const f = await householdFixture();
  const state = signerState();
  const daemon = await signinDaemon(f, state);
  try {
    const answer = await apiSignin(f, "sub");
    expect(answer.status).toBe(201);
    const key = (await f.config.load()).keys.find((each) => each.name === "sub");
    expect(key).toMatchObject({ provider: "anthropic", value: MARKER("org-a"), note: "Fixture sign-in" });
    const files = folderOf(storeRoot(f), "sub");
    expect(Object.keys(files).sort()).toEqual(["account.json", "credentials.json"]);
    await botOn(f, "sub");
    await waitFor(() => gatewayToken(f, "sub") === tokenOf(files["credentials.json"]!), 5000);
    const view = await keyView(f, "sub");
    expect(view).toMatchObject({ source: "fixture-signin", note: "Fixture sign-in", signin: { email: "owner@example.org", orgName: "Example Org" } });
    const log = f.lines.join("\n");
    for (const text of ["owner@example.org", "Example Org", CODE, tokenOf(files["credentials.json"]!)]) expect(log).not.toContain(text);
  } finally { await daemon.stop(); }
}, 60_000);

/** A daemon with key `sub` signed in as org-a and a bot on it, its token at the gateway. */
async function signedIn(f: Awaited<ReturnType<typeof householdFixture>>, state = signerState(), extra: Parameters<typeof signinDaemon>[2] = {}) {
  const daemon = await signinDaemon(f, state, extra);
  expect((await apiSignin(f, "sub")).status).toBe(201);
  await botOn(f, "sub");
  const token = tokenOf(folderOf(storeRoot(f), "sub")["credentials.json"]!);
  await waitFor(() => gatewayToken(f, "sub") === token, 5000);
  return { daemon, state, token };
}

test("A2/O1: signing a present key in again runs to its checked result, then resets and adds: the key stays in household.yaml, its bot bound, the gateway on the new token", async () => {
  const f = await householdFixture();
  const { daemon, token } = await signedIn(f);
  try {
    expect((await apiSignin(f, "sub")).status).toBe(201);
    const fresh = tokenOf(folderOf(storeRoot(f), "sub")["credentials.json"]!);
    expect(fresh).not.toBe(token);
    await waitFor(() => gatewayToken(f, "sub") === fresh, 5000);
    expect((await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.pets.find((pet) => pet.name === "chair")!.key).toBe("sub");
  } finally { await daemon.stop(); }
}, 60_000);

test("A2: another account's sign-in of a present key is refused before the reset: the old sign-in untouched and still served", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon, token } = await signedIn(f, state);
  try {
    const before = folderOf(storeRoot(f), "sub");
    state.answer = () => ({ files: pair("org-b"), account: "org-b" });
    const answer = await apiSignin(f, "sub");
    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer.body)).toContain("of another account than key 'sub'");
    expect(folderOf(storeRoot(f), "sub")).toEqual(before);
    expect(gatewayToken(f, "sub")).toBe(token);
  } finally { await daemon.stop(); }
}, 60_000);

test("renewal: lease, dispatch, candidate (the value withheld at once), status, promotion (the rotated token published); a late read across the promotion publishes nothing", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon, token } = await signedIn(f, state);
  try {
    const { ref, out } = state.refs.get("sub")!;
    const stale = await state.ctx!.signins!.store(ref).read("credentials.json");
    // Cut right after the candidate: the token is withdrawn while it waits, never served from the old revision.
    // (Seen before its lease ends or its VM closes: the candidate's entry alone withdraws it, in the same step.)
    let during = "unseen";
    expect(await renew(state, "sub", "candidate", async () => { during = gatewayToken(f, "sub"); })).toBe("cut");
    expect(during).toBe("");
    await waitFor(() => gatewayToken(f, "sub") === "", 5000);
    // A normal exchange is refused while it waits; the verify-only check promotes it.
    expect(await renew(state, "sub")).toBe("no lease");
    expect(await verify(state, "sub")).toBe("promoted");
    const rotated = tokenOf(folderOf(storeRoot(f), "sub")["credentials.json"]!);
    expect(rotated).not.toBe(token);
    await f.reload();
    await waitFor(() => gatewayToken(f, "sub") === rotated, 5000);
    // The read from before the candidate, published late: ignored.
    out.publish({ ...ref, rev: stale!.rev } as never, token);
    await Bun.sleep(100);
    expect(gatewayToken(f, "sub")).toBe(rotated);
    // A whole renewal at once.
    expect(await renew(state, "sub")).toBe("promoted");
  } finally { await daemon.stop(); }
}, 60_000);

test("renewal of another account (foreign): rejected with a verdict bound to it, the key ended and never served, across a restart", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  let next: Awaited<ReturnType<typeof signinDaemon>> | undefined;
  try {
    state.status = () => "org-b";
    expect(await renew(state, "sub")).toBe("rejected");
    await waitFor(() => gatewayToken(f, "sub") === "", 5000);
    await daemon.stop();
    const again = signerState();
    next = await signinDaemon(f, again);
    await Bun.sleep(300);
    expect(gatewayToken(f, "sub")).toBe("");
    expect(existsSync(join(storeRoot(f), "sub", ".household-candidate", "verdict.json"))).toBe(true);
    expect(await renew(again, "sub")).toBe("no lease");
  } finally { await (next ?? daemon).stop().catch(() => {}); }
}, 60_000);

test("renewal cut after its candidate, then a restart: the candidate pending, the key withheld, exchange refused, the verify-only job promotes it", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  let next: Awaited<ReturnType<typeof signinDaemon>> | undefined;
  try {
    expect(await renew(state, "sub", "candidate")).toBe("cut");
    const candidate = tokenOf(readFileSync(join(storeRoot(f), "sub", ".household-candidate", "credentials.json"), "utf8"));
    await daemon.stop();
    const again = signerState();
    next = await signinDaemon(f, again);
    await Bun.sleep(300);
    expect(gatewayToken(f, "sub")).toBe("");
    expect(await renew(again, "sub")).toBe("no lease");
    expect(await verify(again, "sub")).toBe("promoted");
    await f.reload();
    await waitFor(() => gatewayToken(f, "sub") === candidate, 5000);
  } finally { await (next ?? daemon).stop().catch(() => {}); }
}, 60_000);

/** Starts a sign-in of `key` through the API, its code sent but held at seam `point` (frozen there: a kill, or a gate). */
async function heldAt(f: Awaited<ReturnType<typeof householdFixture>>, gates: Map<string, Promise<void>>, reached: string[], point: string) {
  const started = await f.api("POST", "/api/sources/fixture-signin/signin", { key: "sub" });
  const { id } = started!.body as { id: string };
  const answer = f.api("POST", `/api/sources/fixture-signin/signin/${id}/code`, { code: CODE }).catch((error: Error) => ({ status: 0, body: error.message }));
  await waitFor(() => reached.includes(point), 5000);
  void gates;
  return answer;
}

/** A seam that records each point and waits at the gated ones (a never-resolving gate is a kill). */
const seamOf = (gates: Map<string, Promise<void>>, reached: string[]) => async (point: string) => { reached.push(point); const gate = gates.get(point); if (gate) await gate; };

/**
 * A process's death at seam `point`, through the daemon: the store and household.yaml copied as they are at that point
 * (nothing after it is let reach the disk: the copies are put back once the daemon is gone), then the save let fail.
 */
function killAt(f: Awaited<ReturnType<typeof householdFixture>>, point: string) {
  const aside = join(dirname(f.paths.configFile), "..", `killed-${Math.random().toString(36).slice(2)}`);
  let killed = false;
  return {
    seam: async (at: string) => {
      if (at !== point || killed) return;
      killed = true;
      mkdirSync(aside, { recursive: true });
      cpSync(f.paths.configFile, join(aside, "household.yaml"));
      if (existsSync(storeRoot(f))) cpSync(storeRoot(f), join(aside, "store"), { recursive: true });
      throw new Error("killed");
    },
    killed: () => killed,
    /** The disk put back as it was at the kill. */
    restore: () => {
      cpSync(join(aside, "household.yaml"), f.paths.configFile);
      rmSync(storeRoot(f), { recursive: true, force: true });
      if (existsSync(join(aside, "store"))) cpSync(join(aside, "store"), storeRoot(f), { recursive: true });
    },
  };
}

for (const [point, present] of [["stage:manifest", false], ["config", false], ["install:account.json", true], ["install:credentials.json", true], ["install:manifest", true]] as const) {
  test(`crash through the daemon at ${point}: the next start undoes the save, says "sign in again" once; the key ${present ? "present and signed out (no token)" : "absent"}`, async () => {
    const f = await householdFixture();
    const kill = killAt(f, point);
    const daemon = await signinDaemon(f, signerState(), { seam: kill.seam });
    await apiSignin(f, "sub");
    expect(kill.killed()).toBe(true);
    await daemon.stop();
    kill.restore();
    const next = await signinDaemon(f, signerState());
    try {
      expect(f.lines.filter((line) => line.includes("key sub: a sign-in didn't finish; sign in again"))).toHaveLength(1);
      expect(folderOf(storeRoot(f), "sub")).toEqual({});
      expect((await f.config.load()).keys.some((each) => each.name === "sub")).toBe(present);
      if (present) expect(await keyView(f, "sub")).toMatchObject({ signin: null });
      // And it signs in again (into the signed-out key, or as a new one).
      expect((await apiSignin(f, "sub")).status).toBe(201);
    } finally { await next.stop(); }
  }, 60_000);
}

test("the stop with a save before its first rename: refused, its staging dropped, nothing published; the next start finds nothing to undo", async () => {
  const f = await householdFixture();
  let open!: () => void;
  const gates = new Map([["config", new Promise<void>((resolve) => { open = resolve; })]]);
  const reached: string[] = [];
  const daemon = await signinDaemon(f, signerState(), { seam: seamOf(gates, reached), stopLeaseWaitMs: 3000 });
  const answer = heldAt(f, gates, reached, "config");
  await waitFor(() => reached.includes("config"), 5000);
  const stopping = daemon.stop();
  await Bun.sleep(100);
  open();
  await stopping;
  void answer;
  expect((await f.config.load()).keys.some((each) => each.name === "sub")).toBe(false);
  expect(folderOf(storeRoot(f), "sub")).toEqual({});
  const next = await signinDaemon(f, signerState());
  try { expect(f.lines.some((line) => line.includes("didn't finish"))).toBe(false); } finally { await next.stop(); }
}, 60_000);

test("the stop with a save past its first rename: it settles within the grace (installed), and no write follows", async () => {
  const f = await householdFixture();
  let open!: () => void;
  const gates = new Map([["install:credentials.json", new Promise<void>((resolve) => { open = resolve; })]]);
  const reached: string[] = [];
  const daemon = await signinDaemon(f, signerState(), { seam: seamOf(gates, reached), stopLeaseWaitMs: 5000 });
  void heldAt(f, gates, reached, "install:credentials.json");
  await waitFor(() => reached.includes("install:credentials.json"), 5000);
  const stopping = daemon.stop();
  await Bun.sleep(100);
  open();
  await stopping;
  expect(Object.keys(folderOf(storeRoot(f), "sub")).sort()).toEqual(["account.json", "credentials.json"]);
}, 60_000);

test("A3: a restore is refused while a key holds a stage or a candidate, --force included, before anything changes", async () => {
  const { importHousehold } = await import("../../src/app/import");
  const f = await householdFixture();
  mkdirSync(join(storeRoot(f), "sub", ".household-next"), { recursive: true });
  writeFileSync(join(storeRoot(f), "sub", ".household-next", "commit.json"), "{}");
  const archive = join(dirname(f.paths.configFile), "backup.tar.gz");
  writeFileSync(archive, "not even an archive");
  const before = readFileSync(f.paths.configFile, "utf8");
  for (const force of [false, true]) {
    await expect(importHousehold({ paths: f.paths, runtime: f.runtime as never, log: () => {}, signinFolders: [FIXTURE_FACTS.folder] }, archive, { force })).rejects.toThrow("was being saved or checked");
  }
  expect(readFileSync(f.paths.configFile, "utf8")).toBe(before);
}, 60_000);

test("overlaps: a paste or another source's sign-in of a name an attempt holds is refused; a removal ends the attempt; a removal while saving is refused (still being saved)", async () => {
  const f = await householdFixture();
  let open!: () => void;
  const gates = new Map([["stage:manifest", new Promise<void>((resolve) => { open = resolve; })]]);
  const reached: string[] = [];
  const daemon = await signinDaemon(f, signerState(), { seam: seamOf(gates, reached) });
  try {
    const started = await f.api("POST", "/api/sources/fixture-signin/signin", { key: "sub" });
    expect(started!.status).toBe(201);
    const pasted = await f.api("POST", "/api/keys", { name: "sub", provider: "anthropic", value: "sk-ant-api03-pasted-0123456789" });
    expect(JSON.stringify(pasted!.body)).toContain("a sign-in of key 'sub' is under way");
    const codex = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "sub" });
    expect(JSON.stringify(codex!.body)).toContain("a sign-in of key 'sub' is under way");
    // A removal of the name (another owner action) ends it: its link is no longer waiting.
    await f.config.addKey("other", { provider: "anthropic", value: "sk-ant-api03-other-0123456789" });
    const state = await f.api("GET", "/api/sources/fixture-signin/signin/sub");
    expect((state!.body as { status: string }).status).toBe("waiting");
    // (The name is absent from household.yaml: its removal finds nothing to remove, but takes the fence and ends the attempt.)
    await f.api("DELETE", "/api/keys/sub");
    expect(((await f.api("GET", "/api/sources/fixture-signin/signin/sub"))!.body as { status: string }).status).toBe("none");
    // Saving now: a removal is refused.
    const answer = heldAt(f, gates, reached, "stage:manifest");
    await waitFor(() => reached.includes("stage:manifest"), 5000);
    const removal = await f.api("DELETE", "/api/keys/sub");
    expect(JSON.stringify(removal!.body)).toContain("still being saved");
    open();
    expect((await answer)!.status).toBe(201);
  } finally { await daemon.stop(); }
}, 60_000);

test("house key rm of a name household.yaml has not, whose store folder holds data: that folder recorded and deleted", async () => {
  const f = await householdFixture();
  mkdirSync(join(storeRoot(f), "gone"), { recursive: true });
  writeFileSync(join(storeRoot(f), "gone", "credentials.json"), pair("org-a")["credentials.json"]);
  const daemon = await signinDaemon(f, signerState());
  try {
    const answer = await f.api("DELETE", "/api/keys/gone");
    expect(answer!.status).toBe(200);
    await waitFor(() => !existsSync(join(storeRoot(f), "gone")), 5000);
    expect(f.read((store) => store.get("fixture-signin.delete.v1.gone"))).toBeUndefined();
  } finally { await daemon.stop(); }
}, 60_000);

test("a marker changed by hand: partial jobs keep the old binding; the next full reload revokes its life, and the new one is withheld (its pair names the old account)", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    const store = state.ctx!.signins!.store(state.refs.get("sub")!.ref);
    await f.config.updateKey("sub", { value: MARKER("org-b") });
    // A partial job (a workspace secret added): it mints nothing and revokes nothing.
    await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "EXTRA", value: "extra-secret-value-0123", hosts: ["api.example.org"] });
    expect(store.current()).toBe(true);
    await f.reload();
    expect(store.current()).toBe(false);
    await waitFor(() => gatewayToken(f, "sub") === "", 5000);
    expect(() => state.ctx!.signins!.store({ ...state.refs.get("sub")!.ref, account: "org-a" })).toThrow();
  } finally { await daemon.stop(); }
}, 60_000);

test("the two-phase guard through the real VM path (asked by the VM layer and at spawn): one exchange dispatched; a verify-only lease never exchanges; a stored source's renewal VM runs nothing unleased", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    expect(await renew(state, "sub")).toBe("promoted");
    expect(state.ran.filter((each) => each === "fixture exchange")).toHaveLength(1);
    const ctx = state.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    await expect(vm.exec(["fixture", "exchange"], "x")).rejects.toThrow("under its key's lease only");
    // Its lease's first command must be the exchange, dispatched.
    const store = ctx.signins!.store(state.refs.get("sub")!.ref);
    const lease = store.lease("renewal")!;
    await expect(vm.exec(["fixture", "status"], undefined, 30_000, lease)).rejects.toThrow("first command under its lease is its exchange");
    // A plain drain lease never dispatches.
    const plain = ctx.drain!.lease("plain")!;
    await expect(vm.exec(["fixture", "exchange"], "x", 30_000, plain, { dispatch: true })).rejects.toThrow("only a sign-in store's lease dispatches");
    plain.end();
    lease.end();
    // A candidate waiting: a verify lease runs the status check only.
    expect(await renew(state, "sub", "candidate")).toBe("cut");
    const verifying = store.verifyLease("verify")!;
    await expect(vm.exec(["fixture", "exchange"], "x", 30_000, verifying, { dispatch: true })).rejects.toThrow("never runs an exchange");
    await expect(vm.exec(["sh", "-c", "fixture exchange"], undefined, 30_000, verifying)).rejects.toThrow("only the status check");
    expect((await vm.exec(["fixture", "status"], undefined, 30_000, verifying)).ok).toBe(true);
    verifying.end();
    await vm.close();
    expect(state.ran.filter((each) => each === "fixture exchange")).toHaveLength(2);
  } finally { await daemon.stop(); }
}, 60_000);

test("turned off before its dispatch, a renewal's provisional lease ends at once and nothing is sent", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    const ctx = state.ctx!;
    const store = ctx.signins!.store(state.refs.get("sub")!.ref);
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = store.lease("renewal")!;
    await f.api("POST", "/api/plugins/signer/disable", {});
    await expect(vm.exec(["fixture", "exchange"], "x", 30_000, lease, { dispatch: true })).rejects.toThrow();
    expect(state.ran.filter((each) => each === "fixture exchange")).toHaveLength(0);
  } finally { await daemon.stop(); }
}, 60_000);

test("a sign-in's reservation: a renewal finds no lease, closes its VM before waiting (its place free), and the sign-in boots", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    const started = await f.api("POST", "/api/sources/fixture-signin/signin", { key: "sub" });
    expect(started!.status).toBe(201);
    const before = f.runtime.containers.size;
    expect(await renew(state, "sub")).toBe("no lease");
    await waitFor(() => f.runtime.containers.size <= before, 5000);
    const store = state.ctx!.signins!.store(state.refs.get("sub")!.ref);
    let free = false;
    const waiting = store.whenFree().then(() => { free = true; });
    await Bun.sleep(50);
    expect(free).toBe(false);
    await f.api("DELETE", `/api/sources/fixture-signin/signin/sub?id=${(started!.body as { id: string }).id}`);
    await waiting;
  } finally { await daemon.stop(); }
}, 60_000);

test("H4 through the API: an answer whose account echoes the code is refused before anything is saved; an email echoing it is left out of what is kept and of the owner's view; neither reaches household.yaml or the log", async () => {
  const f = await householdFixture();
  const state = signerState();
  const daemon = await signinDaemon(f, state);
  try {
    state.answer = () => ({ files: pair("CODE-abcdefgh"), account: "CODE-abcdefgh" });
    const refused = await apiSignin(f, "sub");
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("repeated its code or a token");
    expect((await f.config.load()).keys.some((each) => each.name === "sub")).toBe(false);
    state.answer = () => ({ files: pair("org-a", undefined, { email: "CODE@example.org" }), account: "org-a" });
    expect((await apiSignin(f, "sub")).status).toBe(201);
    expect(JSON.parse(folderOf(storeRoot(f), "sub")["account.json"]!)).toEqual({ account: "org-a", orgName: "Example Org" });
    expect(await keyView(f, "sub")).toMatchObject({ signin: { email: null, orgName: "Example Org" } });
    expect(readFileSync(f.paths.configFile, "utf8")).not.toContain("CODE");
    expect(f.lines.join("\n")).not.toContain("CODE");
  } finally { await daemon.stop(); }
}, 60_000);

test("provenance: a forged life opens no store; a publication with a forged revision is ignored; a generated note of an older release shows as the fixed note", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon, token } = await signedIn(f, state);
  try {
    const { ref, out } = state.refs.get("sub")!;
    expect(() => state.ctx!.signins!.store({ ...ref, life: "forged" })).toThrow("its sign-in changed");
    expect(() => state.ctx!.signins!.store({ target: "key", key: "sub", account: "org-a" } as never)).toThrow();
    out.publish({ ...ref, rev: 999 } as never, "tok-forged-0123456789abcdefghijklmn");
    await Bun.sleep(100);
    expect(gatewayToken(f, "sub")).toBe(token);
    await f.config.updateKey("sub", { note: "Fixture account owner@example.org (Example Org)" });
    expect(await keyView(f, "sub")).toMatchObject({ note: "Fixture sign-in" });
    await f.config.updateKey("sub", { note: "my own words" });
    expect(await keyView(f, "sub")).toMatchObject({ note: "my own words" });
  } finally { await daemon.stop(); }
}, 60_000);

test("a source's id with shipped facts is reserved for its registry's plugin: another plugin providing it is refused", async () => {
  const f = await householdFixture();
  const { signerPlugin: signer, fixtureLegacy } = await import("./signin-daemon-kit");
  const { bundledPlugins } = await import("../../src/app/plugins");
  const other = signer(signerState());
  const impostor = { ...other, manifest: { ...(other.manifest as Record<string, unknown>), name: "household-plugin-impostor", household: { ...(other.manifest as { household: Record<string, unknown> }).household, id: "impostor", label: "Impostor" } } };
  f.runtime.output = () => "READY";
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signer(signerState()), impostor], legacy: fixtureLegacy } });
  try {
    const listed = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === "impostor")!;
    expect(listed.state).toBe("failed");
    expect(listed.reason).toContain("reserved for plugin signer");
  } finally { await daemon.stop(); }
}, 60_000);
