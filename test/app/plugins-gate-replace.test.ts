import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { parseDocument } from "yaml";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importHousehold } from "../../src/app/import";
import { pluginsDir } from "../../src/app/plugin-host";
import { pinOf } from "../../src/core/approval-records";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { tempDir } from "../helpers";
import { capturedBundled, connectorGate, recordOf, WAITING, type ConnectorGate } from "./plugins-gate-p4-connector-fixture";
import { exported, thisMinor } from "./plugins-gate-fixture";

/*
 * P8.0d against the real host: a local plugin turned on can't be replaced, failed or not; the code the owner approved
 * can be put back where its copy is missing. Over the step-4 gate's seed, with a local copy of Household's Google added
 * in its place (`--override`) and four changes of Google's waiting for the owner, pinned to that copy: what happens to
 * them across turning off, adding again and turning on, after an archive restore and after an ordinary start without
 * the copy. Nothing waiting is ever acted on by an add, and nothing cancelled comes back.
 */

const REPO = join(import.meta.dir, "..", "..");
const running: { stop(): Promise<void> }[] = [];
afterEach(async () => { for (const each of running.splice(0)) await each.stop().catch(() => undefined); });

type Answer = { status: number; body: Record<string, any> };

async function run(g: ConnectorGate, waitForPlugins = true) {
  // Without Google's copy, the gate's own wait for Google to be on would never end: the plugins given, it isn't made.
  const daemon = await g.start(waitForPlugins ? {} : { bundled: capturedBundled().bundled });
  let stopped = false;
  const handle = { stop: async () => { if (stopped) return; stopped = true; await daemon.stop(); } };
  running.push(handle);
  return handle;
}

/** A local copy of Household's Google, made for this minor version, in a folder of its own (the owner's source). */
function googleSource(): string {
  const folder = join(tempDir(), "google");
  cpSync(join(REPO, "src", "plugins", "google"), folder, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(folder, "package.json"), JSON.stringify({ ...manifest, engines: { household: thisMinor() } }, null, 2));
  return folder;
}

/** The seed with Google's changes waiting, pinned to the local copy of `source` added over Household's own and on. */
async function seeded(source: string): Promise<ConnectorGate> {
  const g = await connectorGate();
  // A first start under Household's Google pins the changes main left; then the owner's copy, approved and on.
  await (await run(g)).stop();
  const folder = join(pluginsDir(g.f.paths.stateDir), "google");
  cpSync(source, folder, { recursive: true });
  // Recorded as `house plugin add --override` records it (its kinds and hosts with it).
  g.f.read((store) => store.plugins.put({ id: "google", version: "1.0.0", digest: digestPluginFolder(folder), grants: ["connector", "outbound", "storage"], override: true, addedAt: 1, botData: false, outbound: ["www.googleapis.com", "oauth2.googleapis.com", "openidconnect.googleapis.com"], connectors: ["google"] }));
  await g.f.config.setPlugin("google", { enabled: true });
  const daemon = await run(g);
  for (const id of Object.values(WAITING)) expect([id, recordOf(g.f, id).state, pinOf(recordOf(g.f, id).data)?.build]).toEqual([id, "pending", `local:${digestPluginFolder(source)}`]);
  await daemon.stop();
  return g;
}

const google = async (g: ConnectorGate) => ((await g.f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; enabled: boolean; reason?: string }[] }).plugins.find((each) => each.id === "google")!;
const preview = async (g: ConnectorGate, folder: string) => (await g.f.api("POST", "/api/plugins", { folder, override: true }))! as Answer;
async function add(g: ConnectorGate, folder: string): Promise<Answer> {
  const shown = await preview(g, folder);
  expect([shown.status, shown.body.error]).toEqual([200, undefined]);
  return (await g.f.api("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest }))! as Answer;
}
/** What Google's fake was sent beyond reads and token refreshes: a change carried out. */
const sent = (g: ConnectorGate) => g.providers.google.calls.filter((call) => call.method !== "GET" && !call.url.includes("token"));
const states = (g: ConnectorGate) => Object.values(WAITING).map((id) => recordOf(g.f, id).state);
/** How many cards each change has had: a change asked of the owner again would have one more. */
const cards = (g: ConnectorGate) => Object.values(WAITING).map((id) => recordOf(g.f, id).cards.length);
const v2 = (source: string) => {
  const folder = join(tempDir(), "google");
  cpSync(source, folder, { recursive: true });
  writeFileSync(join(folder, "README.md"), "a second version\n");
  return folder;
};

test("restored from an archive without its code (on, code missing): refused while it is turned on but for its own code; turned off, added again (off, a restart between), turned on: the changes the restore cancelled stay cancelled, nothing is sent", async () => {
  const source = googleSource();
  const g = await seeded(source);
  const archive = await exported(g.f, "with-a-local-google.tar.gz");
  // Restored on another computer: no plugin code there.
  g.f.runtime.containers.clear();
  rmSync(pluginsDir(g.f.paths.stateDir), { recursive: true, force: true });
  await importHousehold({ paths: g.f.paths, runtime: g.f.runtime, log: () => {} }, archive, { force: true });
  let daemon = await run(g, false);
  expect(await google(g)).toMatchObject({ state: "failed", enabled: true, reason: "code missing: run `house plugin add`" });
  // The restore reset the approvals' lineage: what waited is cancelled at this first start, never decided.
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  // New code while it is turned on: refused, saying what can be put back.
  const refused = await preview(g, v2(source));
  expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("is failed (`house plugin ls` says why) but still turned on: turn it off first (`house plugin disable google`), then add it again (while it is turned on, only the code you approved")]);
  // The owner turns it off, adds the same folder again: installed off, said so.
  expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
  const shown = await preview(g, source);
  expect(shown.body.preview.restores).toBeUndefined();
  const added = (await g.f.api("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest }))! as Answer;
  expect(added.body).toEqual({ installed: { id: "google", version: "1.0.0", digest: digestPluginFolder(source) } });
  expect(g.f.lines.some((line) => line.includes(`plugin google 1.0.0 added (${digestPluginFolder(source)}), off`))).toBe(true);
  expect(await google(g)).toMatchObject({ state: "disabled", enabled: false });
  // A restart in between: still off.
  await daemon.stop();
  daemon = await run(g, false);
  expect(await google(g)).toMatchObject({ state: "disabled", enabled: false });
  // Turned on: on, and nothing of before comes back: no change waits again or is asked again, none is sent.
  const before = cards(g);
  expect((await g.f.api("POST", "/api/plugins/google/enable"))!.body).toMatchObject({ plugin: { state: "active" } });
  await Bun.sleep(300);
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  expect(cards(g)).toEqual(before);
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

test("an ordinary start without its copy: its changes wait, undecidable; the same approved code put back while it is turned on starts at the next reload (a restart here), and they wait for the owner under it, nothing sent", async () => {
  const source = googleSource();
  const g = await seeded(source);
  rmSync(join(pluginsDir(g.f.paths.stateDir), "google"), { recursive: true });
  let daemon = await run(g, false);
  expect(await google(g)).toMatchObject({ state: "failed", enabled: true, reason: "code missing: run `house plugin add`" });
  // A failure is no decision: they wait (held, undecidable), not cancelled.
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  // New code: refused while it is turned on.
  expect((await preview(g, v2(source))).status).toBe(400);
  // The approved code put back (the client acknowledging it starts at the next reload): installed, not started by the add.
  const shown = await preview(g, source);
  expect(shown.body.preview).toMatchObject({ restores: true, replaces: { digest: digestPluginFolder(source) } });
  const added = (await g.f.api("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest, restore: true }))! as Answer;
  expect(added.body).toMatchObject({ installed: { id: "google", digest: digestPluginFolder(source), restored: true }, plugin: { id: "google", state: "disabled", enabled: true } });
  expect(g.f.lines.some((line) => line.includes(`plugin google 1.0.0 added (${digestPluginFolder(source)}): its approved code back; turned on, it starts at the next reload`))).toBe(true);
  // Its changes: still waiting for the owner, pinned to the same build; none carried out by the add.
  await Bun.sleep(300);
  for (const id of Object.values(WAITING)) expect([id, recordOf(g.f, id).state, pinOf(recordOf(g.f, id).data)?.build]).toEqual([id, "pending", `local:${digestPluginFolder(source)}`]);
  expect(sent(g)).toEqual([]);
  // A restart: on as turned on; they still wait; nothing sent.
  await daemon.stop();
  daemon = await run(g);
  expect(await google(g)).toMatchObject({ state: "active", enabled: true });
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

test("an ordinary start without its copy, then turned off: its waiting changes are cancelled by the owner's off; added again (off) and turned on, none comes back, nothing is sent", async () => {
  const source = googleSource();
  const g = await seeded(source);
  rmSync(join(pluginsDir(g.f.paths.stateDir), "google"), { recursive: true });
  const daemon = await run(g, false);
  expect(await google(g)).toMatchObject({ state: "failed", enabled: true });
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
  // Cancelled at the owner's off, its code unreadable or not, saying so: never carried to code added later.
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  for (const id of Object.values(WAITING)) expect(recordOf(g.f, id).detail).toContain("plugin was turned off, so this change was cancelled; nothing was done");
  expect(g.f.lines.some((line) => line.includes("connector google: 4 waiting change(s) cancelled: plugin google was turned off"))).toBe(true);
  // Another version now goes in (off), and is turned on: nothing of before.
  const other = v2(source);
  expect((await add(g, other)).body).toEqual({ installed: { id: "google", version: "1.0.0", digest: digestPluginFolder(other) } });
  const before = cards(g);
  expect((await g.f.api("POST", "/api/plugins/google/enable"))!.body).toMatchObject({ plugin: { state: "active" } });
  await Bun.sleep(300);
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  expect(cards(g)).toEqual(before);
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

/** Plugin `id`'s state as the API shows it. */
const plugin = async (g: ConnectorGate, id: string) => ((await g.f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; enabled: boolean; reason?: string }[] }).plugins.find((each) => each.id === id)!;

test("a broken section is a failure, not an off: its changes wait and another version is refused, until the off is written and applied, which cancels them; nothing is re-pinned or carried over", async () => {
  const source = googleSource();
  const g = await seeded(source);
  // A typo in household.yaml: `enabled: "yes"`.
  const doc = parseDocument(readFileSync(g.f.paths.configFile, "utf8"));
  doc.setIn(["plugins", "google", "enabled"], "yes");
  writeFileSync(g.f.paths.configFile, doc.toString());
  const daemon = await run(g, false);
  expect(await google(g)).toMatchObject({ state: "failed", enabled: false, reason: "its enabled in household.yaml must be true or false" });
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  const other = v2(source);
  const refused = await preview(g, other);
  expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("so whether it is turned on can't be told")]);
  // Fixed to off by hand, not reloaded: still refused (its off, which cancels what waits, hasn't run).
  doc.setIn(["plugins", "google", "enabled"], false);
  writeFileSync(g.f.paths.configFile, doc.toString());
  const early = await preview(g, other);
  expect([early.status, early.body.error]).toEqual([400, expect.stringContaining("is turned off in household.yaml, but that isn't applied yet")]);
  for (const id of Object.values(WAITING)) expect([id, recordOf(g.f, id).state, pinOf(recordOf(g.f, id).data)?.build]).toEqual([id, "pending", `local:${digestPluginFolder(source)}`]);
  // Turned off (applied): what waited is cancelled; the other version goes in off, and turned on, nothing of before.
  expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  expect((await add(g, other)).body).toEqual({ installed: { id: "google", version: "1.0.0", digest: digestPluginFolder(other) } });
  const before = cards(g);
  expect((await g.f.api("POST", "/api/plugins/google/enable"))!.body).toMatchObject({ plugin: { state: "active" } });
  await Bun.sleep(300);
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  expect(cards(g)).toEqual(before);
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

test("two plugins whose copies are missing record the same kind: one turned off cancels only the changes pinned to it; one with no pin waits while its owner is ambiguous, and is cancelled at the next start once neither is on", async () => {
  const source = googleSource();
  const g = await seeded(source);
  rmSync(join(pluginsDir(g.f.paths.stateDir), "google"), { recursive: true });
  // Another local plugin's row naming the same kind (as a row from before a claim could), its copy missing too, on.
  g.f.read((store) => store.plugins.put({ id: "mail-other", version: "1.0.0", digest: "sha256:0", grants: ["connector"], override: false, addedAt: 2, connectors: ["google"] }));
  await g.f.config.setPlugin("mail-other", { enabled: true });
  // One change with no pin (as one from before pins).
  const db = new Database(join(g.f.paths.stateDir, "household.db"));
  try {
    const data = JSON.parse((db.query("SELECT data FROM approvals WHERE id = ?").get(WAITING.email) as { data: string }).data) as Record<string, unknown>;
    delete data.pin;
    db.run("UPDATE approvals SET data = ? WHERE id = ?", [JSON.stringify(data), WAITING.email]);
  } finally { db.close(); }
  let daemon = await run(g, false);
  expect([(await plugin(g, "google")).state, (await plugin(g, "mail-other")).state]).toEqual(["failed", "failed"]);
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  // The other one turned off: nothing of Google's is cancelled, pinned or not.
  expect((await g.f.api("POST", "/api/plugins/mail-other/disable"))!.status).toBe(200);
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  // Google turned off: its pinned changes are cancelled; the one with no pin waits (another row names its kind).
  expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
  expect(Object.values(WAITING).map((id) => [id, recordOf(g.f, id).state])).toEqual(Object.values(WAITING).map((id) => [id, id === WAITING.email ? "pending" : "cancelled"]));
  // The next start: no plugin providing its kind is on, so it is cancelled then (no-provider).
  await daemon.stop();
  daemon = await run(g, false);
  expect(recordOf(g.f, WAITING.email)).toMatchObject({ state: "cancelled", endReason: "no-provider" });
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

test("Household's own Google failed while on by default (no switch written), its changes held: an --override is refused until its off is applied, which cancels them; then added and turned on, none comes back", async () => {
  const g = await connectorGate();
  const daemon = await g.start();
  running.push(daemon);
  try {
    expect(readFileSync(g.f.paths.configFile, "utf8")).not.toMatch(/^\s+google:/m);
    expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
    await daemon.strayError("google");
    for (let tries = 0; (await google(g)).state !== "failed" && tries < 100; tries++) await Bun.sleep(50);
    expect(await google(g)).toMatchObject({ state: "failed", enabled: true });
    const source = googleSource();
    const refused = await preview(g, source);
    expect([refused.status, refused.body.error]).toEqual([400, "Household's own Google is failed (`house plugin ls` says why) but still turned on: turn it off first (`house plugin disable google`), then add it again"]);
    // Its off, applied: what it held is cancelled.
    expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
    expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
    expect((await add(g, source)).body).toEqual({ installed: { id: "google", version: "1.0.0", digest: digestPluginFolder(source) } });
    const before = cards(g);
    expect((await g.f.api("POST", "/api/plugins/google/enable"))!.body).toMatchObject({ plugin: { state: "active" } });
    await Bun.sleep(300);
    expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
    expect(cards(g)).toEqual(before);
    expect(sent(g)).toEqual([]);
  } finally { await daemon.stop(); }
}, 120_000);

test("a broken section and a missing copy at a start: a failure, never an off, so its changes wait until the owner turns it off", async () => {
  const source = googleSource();
  const g = await seeded(source);
  rmSync(join(pluginsDir(g.f.paths.stateDir), "google"), { recursive: true });
  const doc = parseDocument(readFileSync(g.f.paths.configFile, "utf8"));
  doc.setIn(["plugins", "google", "enabled"], "yes");
  writeFileSync(g.f.paths.configFile, doc.toString());
  const daemon = await run(g, false);
  expect((await google(g)).state).toBe("failed");
  expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
  expect((await preview(g, v2(source))).status).toBe(400);
  expect((await g.f.api("POST", "/api/plugins/google/disable"))!.status).toBe(200);
  expect(states(g)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  expect(sent(g)).toEqual([]);
  await daemon.stop();
}, 120_000);

for (const other of ["aaa-other", "zzz-other"]) {
  test(`two rows naming one kind, both copies missing (${other} sorting ${other < "google" ? "before" : "after"} Google): only ${other} turned off, then a restart: the changes pinned to Google still wait`, async () => {
    const source = googleSource();
    const g = await seeded(source);
    rmSync(join(pluginsDir(g.f.paths.stateDir), "google"), { recursive: true });
    g.f.read((store) => store.plugins.put({ id: other, version: "1.0.0", digest: "sha256:0", grants: ["connector"], override: false, addedAt: 2, connectors: ["google"] }));
    await g.f.config.setPlugin(other, { enabled: true });
    let daemon = await run(g, false);
    expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
    expect((await g.f.api("POST", `/api/plugins/${other}/disable`))!.status).toBe(200);
    expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
    await daemon.stop();
    daemon = await run(g, false);
    expect(await google(g)).toMatchObject({ state: "failed", enabled: true });
    expect(states(g)).toEqual(["pending", "pending", "pending", "pending"]);
    expect(sent(g)).toEqual([]);
    await daemon.stop();
  }, 120_000);
}
