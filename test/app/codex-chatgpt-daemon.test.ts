import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keySecret } from "../../src/app/gateway";
import { knownSigninStores } from "../../src/app/agents";
import { removeKeyStopped } from "../../src/app/key-deletions";
import { storeDeletionSources } from "../../src/app/signin-stores";
import { parkedRoot, PARKED_INDEX } from "../../src/infra/parked-data";
import { sha256Hex } from "../../src/infra/plain-folder";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { DEVICE_PAGE, storeOf } from "../../src/plugins/codex-chatgpt/facts";
import { waitFor } from "../helpers";
import { ACCOUNT, accessOf, storeText } from "../plugins/codex-chatgpt-kit";
import { CODEX_FACTS as FACTS } from "./codex-source";
import { fakeCodexUtility } from "./codex-utility-fake";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * ChatGPT sign-ins through the daemon with the bundled plugin (P6.9): its device flow and keeper on core's store, over
 * real config, SQLite, plugin host, gateway and API, with the fake Codex in the fake image (codex-utility-fake.ts). A
 * device sign-in and the owner's note; another account under a key's name refused (D1) and the same account signed in
 * again (reset, then add); P6.4's and v0.26's stores adopted (A4) and a mismatch withheld with its words; what P6.4 left
 * in the folder swept at a start; a candidate left waiting decided by its claims; the plugin off; an offline removal;
 * a parked restore under the key's mutex.
 */

const DAY = 86_400_000;
const MARKER = `${FACTS.marker.prefix}${ACCOUNT}`;
const configDir = (f: HouseholdFixture) => dirname(f.paths.configFile);
const root = (f: HouseholdFixture) => join(configDir(f), FACTS.folder);
const storeFile = (f: HouseholdFixture, key: string, ...rest: string[]) => join(root(f), key, ...(rest.length ? rest : ["auth.json"]));
const gatewayToken = (f: HouseholdFixture, key: string) => { try { return readFileSync(join(f.paths.gatewaySecretsDir, keySecret(key)), "utf8"); } catch { return ""; } };
/** Waits until async `check` says so (`waitFor` takes a synchronous one). */
async function until(check: () => Promise<boolean>, ms: number): Promise<void> {
  for (const deadline = Date.now() + ms; !(await check());) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(50);
  }
}
const renewVms = (f: HouseholdFixture) => f.runtime.specs.filter((spec) => spec.env?.HOUSEHOLD_UTILITY === "renew").length;

/** A store not due for days (no renewal comes in a test), of `account`. */
const freshStore = (account = ACCOUNT, refresh?: string) => storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now(), account, ...(refresh ? { refresh } : {}) });

/** A key's store as P6.4 (or v0.26.1) left it: `codex-auth/<key>/auth.json`. */
function seedStore(f: HouseholdFixture, key: string, text: string): void {
  mkdirSync(join(root(f), key), { recursive: true, mode: 0o700 });
  writeFileSync(storeFile(f, key), text, { mode: 0o600 });
}

async function codexBot(f: HouseholdFixture, key: string, pet = "coder") {
  await f.config.addPet(FIXTURE.house, pet, { title: "Coder", agent: "codex-app-server", key });
}

async function start(f: HouseholdFixture, login?: { store: () => string; finish?: () => Promise<void> }) {
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  const codex = fakeCodexUtility(f.runtime, login ? { login } : {});
  return { daemon: await f.start(), codex };
}

/** Key `key` signed in through the API (its device page shown, the code entered there): the start's answer and the outcome. */
async function signin(f: HouseholdFixture, key: string, note?: string) {
  const started = (await f.api("POST", "/api/sources/codex-chatgpt/signin", { key, ...(note === undefined ? {} : { note }) }))!;
  if (started.status !== 201) return { started, outcome: undefined };
  let outcome: { status: string; error?: string } = { status: "starting" };
  await until(async () => {
    outcome = (await f.api("GET", `/api/sources/codex-chatgpt/signin/${key}`))!.body as { status: string; error?: string };
    return outcome.status === "done" || outcome.status === "failed";
  }, 15_000);
  return { started, outcome };
}

type KeyView = { name: string; note: string | null; source: string | null; signin: { email: string | null; orgName: string | null; subscriptionType: string | null; expiresAt: number; renewedAt: number | null; withheld: string | null; problem: string | null } | null };
const keyView = async (f: HouseholdFixture, name: string) => ((await f.api("GET", "/api/keys"))!.body as KeyView[]).find((each) => each.name === name);

test("a ChatGPT device sign-in through the API with the bundled plugin: the pinned page and code out, the key added (marker, note), Codex's bytes kept, the owner shown whose and until when, a bot's token at the gateway; the log never holds a token, the code or the email", async () => {
  const f = await householdFixture();
  let next = freshStore();
  const { daemon, codex } = await start(f, { store: () => next });
  try {
    const first = next;
    const { started, outcome } = await signin(f, "chatgpt");
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ key: "chatgpt", flow: "device", url: DEVICE_PAGE, code: "FRZT-9KQ2M" });
    expect(outcome).toMatchObject({ status: "done" });
    // Codex's login waits up to 16 minutes (the device code's 15): its exec is bounded by the sign-in VM's own lifetime,
    // not a renewal's 5 minutes.
    expect(codex.loginTimeouts[0]).toBe(16 * 60_000);
    expect((await f.config.load()).keys.find((each) => each.name === "chatgpt")).toMatchObject({ provider: "openai", value: MARKER, note: "Household ChatGPT subscription" });
    expect(readFileSync(storeFile(f, "chatgpt"), "utf8")).toBe(first);
    expect(await keyView(f, "chatgpt")).toMatchObject({ source: "codex-chatgpt", signin: { email: "owner@example.invalid", subscriptionType: "plus", expiresAt: storeOf(first)!.expiresAt, withheld: null, problem: null } });
    // The owner's own note for a new key is kept.
    next = freshStore("account-9");
    expect((await signin(f, "mine", "my subscription")).outcome).toMatchObject({ status: "done" });
    expect((await f.config.load()).keys.find((each) => each.name === "mine")).toMatchObject({ value: `${FACTS.marker.prefix}account-9`, note: "my subscription" });
    await codexBot(f, "chatgpt");
    await f.reload();
    await waitFor(() => gatewayToken(f, "chatgpt") === accessOf(first), 10_000);
    const log = f.lines.join("\n");
    for (const text of ["FRZT-9KQ2M", accessOf(first), "refresh-fake-1", "owner@example.invalid"]) expect(log).not.toContain(text);
  } finally { await daemon.stop(); }
}, 60_000);

test("D1: a sign-in of another account under a key's name is refused before anything changes; the same account signed in again is a reset then an add", async () => {
  const f = await householdFixture();
  const original = freshStore(ACCOUNT, "refresh-original");
  seedStore(f, "chatgpt", original);
  await f.config.addKey("chatgpt", { provider: "openai", value: MARKER, note: "Household ChatGPT subscription" });
  await codexBot(f, "chatgpt");
  let next = freshStore("account-2", "refresh-other");
  const { daemon } = await start(f, { store: () => next });
  try {
    await waitFor(() => gatewayToken(f, "chatgpt") === accessOf(original), 10_000);
    const refused = await signin(f, "chatgpt");
    expect(refused.outcome).toMatchObject({ status: "failed" });
    expect(refused.outcome!.error).toContain("is of another account than key 'chatgpt'");
    expect(refused.outcome!.error).toContain("another key name");
    // Nothing changed: the old store, the key, its token.
    expect(readFileSync(storeFile(f, "chatgpt"), "utf8")).toBe(original);
    expect((await f.config.load()).keys.find((each) => each.name === "chatgpt")!.value).toBe(MARKER);
    expect(gatewayToken(f, "chatgpt")).toBe(accessOf(original));
    // The same account again: its old store goes (reset), the new one comes (add); the key stays as it is.
    const again = freshStore(ACCOUNT, "refresh-again");
    next = again;
    expect((await signin(f, "chatgpt")).outcome).toMatchObject({ status: "done" });
    expect(readFileSync(storeFile(f, "chatgpt"), "utf8")).toBe(again);
    expect((await f.config.load()).keys.find((each) => each.name === "chatgpt")).toMatchObject({ value: MARKER, note: "Household ChatGPT subscription" });
    await waitFor(() => gatewayToken(f, "chatgpt") === accessOf(again), 10_000);
    expect(readdirSync(join(root(f), "chatgpt"))).toEqual(["auth.json"]);
    expect(f.lines.join("\n")).not.toContain("refresh-other");
  } finally { await daemon.stop(); }
}, 60_000);

test("A4: a store P6.4 or v0.26 left is adopted and served; another account's or one that doesn't parse is withheld, said with the repair; the owner sees whose and until when", async () => {
  const f = await householdFixture();
  const match = freshStore();
  seedStore(f, "match", match);
  seedStore(f, "other", freshStore("account-2"));
  seedStore(f, "garbage", "{\"auth_mode\":\"chatgpt\"");
  for (const name of ["match", "other", "garbage"]) await f.config.addKey(name, { provider: "openai", value: MARKER });
  await codexBot(f, "match", "coder");
  await codexBot(f, "other", "coder2");
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "match") === accessOf(match), 10_000);
    expect(await keyView(f, "match")).toMatchObject({ source: "codex-chatgpt", signin: { email: "owner@example.invalid", subscriptionType: "plus", expiresAt: storeOf(match)!.expiresAt, withheld: null } });
    await Bun.sleep(300);
    expect(gatewayToken(f, "other")).toBe("");
    for (const name of ["other", "garbage"]) {
      const view = (await keyView(f, name))!;
      expect({ name, withheld: view.signin?.withheld, email: view.signin?.email }).toEqual({ name, withheld: "mismatch", email: null });
      expect(view.signin!.problem).toBe(`its sign-in data doesn't match the key: sign in again (house key signin codex-chatgpt ${name}, or Sign in again in the admin)`);
    }
    // The files stay as they were: core never rewrites an adopted store.
    expect(storeOf(readFileSync(storeFile(f, "other"), "utf8"))!.accountId).toBe("account-2");
  } finally { await daemon.stop(); }
}, 60_000);

test("what P6.4 left in the folder is swept at a start: an old attempt removed, a renewal scratch whose copy is the store removed, a distinct copy kept once and said; the key still served", async () => {
  const f = await householdFixture();
  const store = freshStore();
  seedStore(f, "chatgpt", store);
  seedStore(f, "kept", freshStore("account-3"));
  mkdirSync(join(root(f), ".signin-AbC123"), { recursive: true });
  writeFileSync(join(root(f), ".signin-AbC123", "auth.json"), "{}");
  mkdirSync(join(root(f), "chatgpt", ".household-auth-refresh-XyZ789", "home"), { recursive: true });
  writeFileSync(join(root(f), "chatgpt", ".household-auth-refresh-XyZ789", "home", "auth.json"), store);
  mkdirSync(join(root(f), "kept", ".household-auth-refresh-QwE456", "home"), { recursive: true });
  writeFileSync(join(root(f), "kept", ".household-auth-refresh-QwE456", "home", "auth.json"), freshStore("account-3", "refresh-cut-off"));
  await f.config.addKey("chatgpt", { provider: "openai", value: MARKER });
  await f.config.addKey("kept", { provider: "openai", value: `${FACTS.marker.prefix}account-3` });
  await codexBot(f, "chatgpt");
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "chatgpt") === accessOf(store), 10_000);
    expect(existsSync(join(root(f), ".signin-AbC123"))).toBe(false);
    expect(readdirSync(join(root(f), "chatgpt"))).toEqual(["auth.json"]);
    expect(readdirSync(join(root(f), "kept")).sort()).toEqual([".household-auth-kept-QwE456", "auth.json"]);
    expect(f.lines.filter((line) => line.includes("ChatGPT sign-in 'kept': an older renewal left a copy of its sign-in in its folder; Household kept it there"))).toHaveLength(1);
    expect(f.lines.join("\n")).not.toContain("refresh-cut-off");
  } finally { await daemon.stop(); }
}, 60_000);

/** A renewal's candidate left waiting at a start: its descriptor (base: the store now) and the candidate file. */
function seedCandidate(f: HouseholdFixture, key: string, base: string, candidate: string): void {
  mkdirSync(storeFile(f, key, ".household-candidate"), { recursive: true, mode: 0o700 });
  writeFileSync(storeFile(f, key, ".household-candidate", "candidate.json"), JSON.stringify({ v: 1, base: sha256Hex(base), candidate: sha256Hex(candidate), account: ACCOUNT }), { mode: 0o600 });
  writeFileSync(storeFile(f, key, ".household-candidate", "auth.json"), candidate, { mode: 0o600 });
}

test("a candidate left waiting at a start is decided by its claims after the first reload, no renewal VM booted: the marker's account promoted and served, another account's rejected (the key ended, nothing served)", async () => {
  const f = await householdFixture();
  const base = freshStore(ACCOUNT, "refresh-base");
  const good = freshStore(ACCOUNT, "refresh-rotated");
  seedStore(f, "good", base);
  seedCandidate(f, "good", base, good);
  const otherBase = freshStore(ACCOUNT, "refresh-base-2");
  seedStore(f, "bad", otherBase);
  seedCandidate(f, "bad", otherBase, freshStore("account-2", "refresh-foreign"));
  for (const name of ["good", "bad"]) await f.config.addKey(name, { provider: "openai", value: MARKER });
  await codexBot(f, "good", "coder");
  await codexBot(f, "bad", "coder2");
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "good") === accessOf(good), 15_000);
    expect(readFileSync(storeFile(f, "good"), "utf8")).toBe(good);
    expect(existsSync(storeFile(f, "good", ".household-candidate"))).toBe(false);
    await until(async () => (await keyView(f, "bad"))?.signin?.withheld === "foreign", 15_000);
    expect(gatewayToken(f, "bad")).toBe("");
    expect(readFileSync(storeFile(f, "bad"), "utf8")).toBe(otherBase);
    expect(existsSync(storeFile(f, "bad", ".household-candidate", "verdict.json"))).toBe(true);
    expect(renewVms(f)).toBe(0);
  } finally { await daemon.stop(); }
}, 60_000);

test("the plugin turned off: its key gets no token, a sign-in says to turn it on, its files are kept; on again, served again", async () => {
  const f = await householdFixture();
  const store = freshStore();
  seedStore(f, "sub", store);
  await f.config.addKey("sub", { provider: "openai", value: MARKER });
  await codexBot(f, "sub");
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "sub") === accessOf(store), 10_000);
    expect((await f.api("POST", "/api/plugins/codex-chatgpt/disable", {}))!.status).toBe(200);
    await waitFor(() => gatewayToken(f, "sub") === "", 10_000);
    expect(await keyView(f, "sub")).toMatchObject({ source: "codex-chatgpt" });
    const started = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "other" });
    expect([started!.status, JSON.stringify(started!.body)]).toEqual([400, expect.stringContaining("ChatGPT sign-in is not on: turn it on to sign in")]);
    const typed = await f.api("POST", "/api/keys", { name: "typed", provider: "openai", value: `${FACTS.marker.prefix}account-x` });
    expect(typed!.status).toBe(400);
    expect(readFileSync(storeFile(f, "sub"), "utf8")).toBe(store);
    expect((await f.api("POST", "/api/plugins/codex-chatgpt/enable", {}))!.status).toBe(200);
    await waitFor(() => gatewayToken(f, "sub") === accessOf(store), 10_000);
  } finally { await daemon.stop(); }
}, 60_000);

test("`house key rm` with Household stopped deletes a ChatGPT key's folder (records first), and an absent name's leftover folder too", async () => {
  const f = await householdFixture();
  seedStore(f, "gone", freshStore());
  seedStore(f, "orphan", freshStore());
  await f.config.addKey("gone", { provider: "openai", value: MARKER });
  const store = new SqliteStore(join(f.paths.stateDir, "offline.db"));
  try {
    const sources = storeDeletionSources(knownSigninStores(), f.paths.configFile);
    expect(sources.map((each) => each.id)).toContain("codex-chatgpt");
    const log = { info: () => {}, warn: () => {} };
    expect(await removeKeyStopped({ config: f.config, records: store, sources, log }, "gone")).toEqual({ pending: false });
    expect([existsSync(join(root(f), "gone")), (await f.config.load()).keys.some((each) => each.name === "gone")]).toEqual([false, false]);
    expect(store.keysWithPrefix("codex-chatgpt.delete.v1.")).toEqual([]);
    expect(await removeKeyStopped({ config: f.config, records: store, sources, log }, "orphan")).toEqual({ pending: false });
    expect(existsSync(join(root(f), "orphan"))).toBe(false);
  } finally { store.close(); }
});

/** A restore folder in the state dir parking `text` as key `key`'s ChatGPT store (as a restore that found no such key parks it). */
function parkStore(f: HouseholdFixture, restore: string, key: string, text: string): string {
  const dir = join(parkedRoot(f.paths.stateDir), restore);
  mkdirSync(join(dir, "codex-chatgpt", key), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "codex-chatgpt", key, "auth.json"), text, { mode: 0o600 });
  writeFileSync(join(dir, PARKED_INDEX), `${JSON.stringify({
    archive: { created: "2027-01-01T00:00:00Z", household: "0.26.1" }, parkedAt: "2027-01-02T00:00:00Z",
    entries: [{ name: "codex-chatgpt", label: "Codex subscription", reason: "unclaimed", data: { id: "codex-chatgpt", version: 1 }, files: [`${key}/auth.json`] }],
  }, null, 2)}\n`, { mode: 0o600 });
  return `${restore}/codex-chatgpt`;
}

test("a parked ChatGPT store restored while Household runs: refused for a key it has not, another account's, or one whose sign-in is being saved; into a signed-out key it lands under the key's mutex and a new life serves it", async () => {
  const f = await householdFixture();
  const parked = freshStore(ACCOUNT, "refresh-parked");
  const id = parkStore(f, "r1", "chatgpt", parked);
  const { daemon } = await start(f);
  const restore = async () => (await f.api("POST", `/api/parked/${id}/restore`, {}))!;
  try {
    // No such key: not a file it keeps for this Household's keys.
    const absent = await restore();
    expect([absent.status >= 400, JSON.stringify(absent.body)]).toEqual([true, expect.stringContaining("is not a file it keeps for this Household's keys")]);
    // Another account's key of that name: the store is not its (the backup's account check).
    await f.config.addKey("chatgpt", { provider: "openai", value: `${FACTS.marker.prefix}account-2` });
    await f.reload();
    expect((await restore()).status).toBeGreaterThanOrEqual(400);
    expect(existsSync(storeFile(f, "chatgpt"))).toBe(false);
    // The key as the store's account, a sign-in's stage in its folder: refused under its mutex (A3), nothing written.
    await f.api("DELETE", "/api/keys/chatgpt");
    await until(async () => !(await f.config.load()).keys.some((each) => each.name === "chatgpt") && !existsSync(join(root(f), "chatgpt")), 10_000);
    await f.config.addKey("chatgpt", { provider: "openai", value: MARKER });
    await codexBot(f, "chatgpt");
    await f.reload();
    mkdirSync(storeFile(f, "chatgpt", ".household-next"), { recursive: true, mode: 0o700 });
    const staged = await restore();
    expect([staged.status >= 400, JSON.stringify(staged.body)]).toEqual([true, expect.stringContaining("has a sign-in being saved or checked")]);
    expect(existsSync(storeFile(f, "chatgpt"))).toBe(false);
    // Signed out and empty: restored, the key's life minted anew, its token served; the parked entry gone.
    rmSync(join(root(f), "chatgpt"), { recursive: true, force: true });
    const done = await restore();
    expect(done.status).toBe(200);
    expect(readFileSync(storeFile(f, "chatgpt"), "utf8")).toBe(parked);
    await waitFor(() => gatewayToken(f, "chatgpt") === accessOf(parked), 10_000);
    expect(existsSync(join(parkedRoot(f.paths.stateDir), "r1"))).toBe(false);
  } finally { await daemon.stop(); }
}, 60_000);

// ---- P6.9 fix round 1 (GPT's probes) -------------------------------------------------------------------------------

/**
 * A due key (its token already past) whose exchange waits at `gate`, rotating once (a provider that won't refresh the
 * same input twice), with `fault` injected into the runtime: an answer lost to the exchange, the marker's or the store's
 * first read. `seam`: core's points of a write (a first candidate write that fails).
 */
async function renewalRig(f: HouseholdFixture, fault?: "exchange" | "marker" | "store", seam?: (point: string) => void | Promise<void>) {
  const gate = Promise.withResolvers<void>();
  const old = storeText({ expiresAt: Date.now() - 60_000, issuedAt: Date.now() - 10 * DAY });
  seedStore(f, "k", old);
  await f.config.addKey("k", { provider: "openai", value: MARKER });
  await codexBot(f, "k");
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  let rotations = 0;
  const rotated = storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now(), refresh: "refresh-rotated-fake" });
  const codex = fakeCodexUtility(f.runtime, { gate: () => gate.promise, rotate: () => (++rotations === 1 ? rotated : undefined) });
  const exec = f.runtime.exec.bind(f.runtime);
  let faulted = false;
  f.runtime.exec = async (...args: Parameters<typeof exec>) => {
    const answer = await exec(...args);
    const [vm, [tool, arg]] = args;
    if (!faulted && vm.startsWith("household-utility-") && ((fault === "exchange" && tool === "bun" && args[2] === old) || (fault === "marker" && tool === "cat" && arg?.endsWith("-done")) || (fault === "store" && tool === "cat" && arg?.endsWith("/.household-renew/auth.json")))) {
      faulted = true;
      throw new Error("transient");
    }
    return answer;
  };
  const daemon = await f.start(seam ? { signinSeam: async (point) => { await seam(point); } } : {});
  return { daemon, codex, gate, old, rotated };
}
const utilitiesGone = (f: HouseholdFixture) => ![...f.runtime.containers.keys()].some((name) => name.startsWith("household-utility-"));

for (const fault of ["exchange", "marker", "store"] as const) {
  test(`H2 (GPT ${fault === "exchange" ? "reply" : fault === "marker" ? "marker" : "read"}): one lost answer ${fault === "exchange" ? "to the exchange" : `to the ${fault} read`} doesn't end the recovery: the rotation is saved, the exchange sent once`, async () => {
    const f = await householdFixture();
    const { daemon, codex, gate, rotated } = await renewalRig(f, fault);
    try {
      await waitFor(() => codex.inExchange, 10_000);
      gate.resolve();
      await waitFor(() => readFileSync(storeFile(f, "k"), "utf8") === rotated, 20_000);
      expect(codex.exchanges).toBe(1);
    } finally { gate.resolve(); await daemon.stop(); }
  }, 60_000);
}

test("H3 (GPT outside, round 1): another sign-in saved from outside while the exchange runs, issued later, is used and served; the rotation is kept aside (never deleted), said once", async () => {
  const f = await householdFixture();
  const { daemon, codex, gate, rotated } = await renewalRig(f);
  try {
    await waitFor(() => codex.inExchange, 10_000);
    const outside = storeText({ expiresAt: Date.now() + 9 * DAY, issuedAt: Date.now() + 60_000, refresh: "refresh-outside-fake" });
    writeFileSync(storeFile(f, "k"), outside);
    gate.resolve();
    await waitFor(() => f.lines.some((line) => line.includes("Household uses the one issued later (the one saved outside)")), 20_000);
    await waitFor(() => utilitiesGone(f), 10_000);
    expect(readFileSync(storeFile(f, "k"), "utf8")).toBe(outside);
    expect(readFileSync(storeFile(f, "k", ".household-reserve", "auth.json"), "utf8")).toBe(rotated);
    expect(existsSync(storeFile(f, "k", ".household-candidate"))).toBe(false);
    expect(f.lines.filter((line) => line.includes("unusable") || line.includes("discarded") || line.includes("can't confirm"))).toEqual([]);
    expect(f.lines.join("\n")).not.toContain("refresh-rotated-fake");
  } finally { gate.resolve(); await daemon.stop(); }
}, 60_000);

for (const how of ["on", "off"] as const) {
  test(`H1 (GPT ${how === "on" ? "control" : "disable"}): a first candidate write that fails is tried again with the same bytes${how === "off" ? ", the plugin turning off meanwhile" : ""}: the rotation lands`, async () => {
    const f = await householdFixture();
    let tries = 0;
    const { daemon, codex, gate, rotated } = await renewalRig(f, undefined, (point) => { if (point === "candidate:file" && ++tries === 1) throw new Error("transient"); });
    try {
      await waitFor(() => codex.inExchange, 10_000);
      if (how === "off") {
        await f.api("POST", "/api/plugins/codex-chatgpt/disable", {});
        await waitFor(() => f.lines.some((line) => line.includes("renewal is finishing")), 10_000);
      }
      gate.resolve();
      await waitFor(() => readFileSync(storeFile(f, "k"), "utf8") === rotated, 20_000);
      expect(tries).toBeGreaterThanOrEqual(2);
      expect(codex.exchanges).toBe(1);
    } finally { gate.resolve(); await daemon.stop(); }
  }, 60_000);
}

test("the plugin turned off and on again during a renewal: the dispatched exchange finishes and lands; on again, the new token is served and nothing is exchanged twice", async () => {
  const f = await householdFixture();
  const { daemon, codex, gate, rotated } = await renewalRig(f);
  try {
    await waitFor(() => codex.inExchange, 10_000);
    await f.api("POST", "/api/plugins/codex-chatgpt/disable", {});
    await waitFor(() => f.lines.some((line) => line.includes("renewal is finishing")), 10_000);
    gate.resolve();
    await waitFor(() => readFileSync(storeFile(f, "k"), "utf8") === rotated, 20_000);
    await until(async () => (await f.api("POST", "/api/plugins/codex-chatgpt/enable", {}))!.status < 300, 30_000);
    await waitFor(() => gatewayToken(f, "k") === accessOf(rotated), 20_000);
    expect(codex.exchanges).toBe(1);
  } finally { gate.resolve(); await daemon.stop(); }
}, 90_000);

// ---- P6.9 fix round 2 (GPT's probes A) ------------------------------------------------------------------------------

for (const mode of ["broken", "reformatted"] as const) {
  test(`H-A (GPT ${mode}): ${mode === "broken" ? "an outside write cut after one brace keeps the rotation beside it, the key held back for repair" : "the store merely reserialized while the exchange runs is no change: the rotation lands"}; one exchange`, async () => {
    const f = await householdFixture();
    const { daemon, codex, gate, old, rotated } = await renewalRig(f);
    try {
      await waitFor(() => codex.inExchange, 10_000);
      writeFileSync(storeFile(f, "k"), mode === "broken" ? "{" : JSON.stringify(JSON.parse(old)));
      gate.resolve();
      if (mode === "broken") {
        await waitFor(() => existsSync(storeFile(f, "k", ".household-candidate", "auth.json")), 20_000);
        await waitFor(() => utilitiesGone(f), 10_000);
        expect(readFileSync(storeFile(f, "k", ".household-candidate", "auth.json"), "utf8")).toBe(rotated);
        expect(readFileSync(storeFile(f, "k"), "utf8")).toBe("{");
        await until(async () => (await keyView(f, "k"))?.signin?.withheld === "incomplete", 10_000);
        expect(f.lines.some((line) => line.includes("Household kept both and holds the key back"))).toBe(true);
      } else {
        await waitFor(() => readFileSync(storeFile(f, "k"), "utf8") === rotated, 20_000);
      }
      expect(codex.exchanges).toBe(1);
    } finally { gate.resolve(); await daemon.stop(); }
  }, 60_000);
}
