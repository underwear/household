import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ManifestError, ownEnvPrefix, validateManifest, type ManifestContext } from "../../src/core/plugin-manifest";
import { grantWords } from "../../src/core/plugin";
import { keptConnectorKinds } from "../../src/core/connector-lists";
import { PluginHost, PortBook, pluginsDir } from "../../src/app/plugin-host";
import { PluginInstalls } from "../../src/app/plugin-installs";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * The names a plugin claims as P4 adds them (p4-design.md §2.1, D15, H1): connector kinds and credential sources, its
 * host environment variables and how its accounts are connected. Refused at validation as far as a manifest alone can
 * tell, and at `house plugin add` and every load when Household or another plugin holds the name: Household's own kinds
 * and sign-ins, the kinds it keeps accounts or waiting changes of (owned by the plugin whose record names them, a
 * removed one's included, so a reinstall is not refused), and every installed plugin's.
 */

const context: ManifestContext = { version: "0.21.3", reservedIds: new Set(), bundled: false };

function manifest(id: string, household: Record<string, unknown> = {}) {
  return {
    name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
    household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [], ...household },
  };
}
const refusal = (raw: unknown, own: ManifestContext = context) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};
const connector = (id: string, kinds: string[], more: Record<string, unknown> = {}) => manifest(id, { grants: ["connector"], provides: { connectors: kinds }, ...more });

describe("manifest refusals (validation)", () => {
  test.each([
    ["connectors without the grant", manifest("cal", { provides: { connectors: ["cal"] } }), "it provides connectors without the grant connector"],
    ["the grant without kinds", manifest("cal", { grants: ["connector"] }), "it asks for the grant connector without naming its kinds (provides.connectors)"],
    ["kind write, never anyone's", connector("cal", ["write"]), "the connector kind write is reserved: Household's own tools are named after it"],
    ["kind cancel, never anyone's", connector("cal", ["cancel"]), "the connector kind cancel is reserved: Household's own tools are named after it"],
    ["a kind with a dash", connector("cal", ["my-cal"]), "provides.connectors.0: a connector's kind is 2 to 31 lower-case letters and digits, starting with a letter"],
    ["a kind twice", connector("cal", ["cal", "cal"]), "it names a connector kind twice"],
    ["connector with bot-tools", manifest("cal", { grants: ["connector", "bot-tools"], provides: { connectors: ["cal"] } }), "it asks for the grants connector and bot-tools together: Household makes a connector's tools itself, and a credential source gives bots no tools"],
    ["credential-source with bot-tools", manifest("app", { grants: ["credential-source", "bot-tools"], provides: { credentialSources: [{ id: "app", hosts: ["api.example.org"] }] } }), "it asks for the grants credential-source and bot-tools together"],
    ["sources without the grant", manifest("app", { provides: { credentialSources: [{ id: "app", hosts: ["api.example.org"] }] } }), "it provides credential sources without the grant credential-source"],
    ["a source's wildcard host", manifest("app", { grants: ["credential-source"], provides: { credentialSources: [{ id: "app", hosts: ["*.example.org"] }] } }), "provides.credentialSources: *.example.org: a secret names exact hosts, never a wildcard"],
    ["a source's address", manifest("app", { grants: ["credential-source"], provides: { credentialSources: [{ id: "app", hosts: ["10.0.0.1"] }] } }), "name the host, not an IP address"],
    ["connect without either grant", manifest("cal", { connect: { browserHosts: ["accounts.example.org"] } }), "it says how accounts are connected (household.connect) without the grant connector or credential-source"],
    ["a browser host with a port", connector("cal", ["cal"], { connect: { browserHosts: ["accounts.example.org:8443"] } }), "must be a host alone"],
    ["a browser host that is local", connector("cal", ["cal"], { connect: { browserHosts: ["localhost"] } }), "household.connect.browserHosts: \"localhost\" stays on this computer"],
    ["a paste page over http", connector("cal", ["cal"], { connect: { pasteRedirects: ["http://example.org/back/"] } }), "must be an https URL"],
    ["a paste page with a query", connector("cal", ["cal"], { connect: { pasteRedirects: ["https://example.org/back/?x=1"] } }), "must be an exact page: no user, query or fragment"],
    ["a paste page with a user", connector("cal", ["cal"], { connect: { pasteRedirects: ["https://me@example.org/back/"] } }), "must be an exact page"],
    ["another id's variable", manifest("cal", { hostEnv: ["HOUSEHOLD_P_OTHER__KEY"] }), "household.hostEnv: \"HOUSEHOLD_P_OTHER__KEY\" is not one of its own: its variables are named HOUSEHOLD_P_CAL__…"],
    ["a longer id's variable by its prefix", manifest("slack", { hostEnv: ["HOUSEHOLD_P_SLACK_CONNECTOR__ID"] }), "is not one of its own"],
    ["any other variable", manifest("cal", { hostEnv: ["PATH"] }), "is not one of its own"],
    ["a lower-case name", manifest("cal", { hostEnv: ["HOUSEHOLD_P_CAL__key"] }), "is not one of its own"],
  ])("%s", (_name, raw, words) => {
    expect(refusal(raw)).toContain(words);
  });

  test("valid: its kinds, sources, connect pages and variables kept as checked; the owner reads each grant with its names", () => {
    const parsed = validateManifest(manifest("cal-sync", {
      grants: ["connector", "outbound", "credential-source"], outbound: { hosts: ["api.example.org"] },
      provides: { connectors: ["cal"], credentialSources: [{ id: "cal-keys", hosts: ["API.example.org", "api.example.org", "uploads.example.org:8443"] }] },
      connect: { browserHosts: ["Accounts.Example.org"], pasteRedirects: ["https://example.org/back/"] },
      hostEnv: ["HOUSEHOLD_P_CAL_SYNC__CLIENT_ID", "HOUSEHOLD_LEGACY_ID"],
    }), { ...context, legacyEnv: ["HOUSEHOLD_LEGACY_ID"] });
    expect(parsed.provides.connectors).toEqual(["cal"]);
    expect(parsed.provides.credentialSources).toEqual([{ id: "cal-keys", hosts: ["api.example.org", "uploads.example.org:8443"] }]);
    expect(parsed.connect).toEqual({ browserHosts: ["accounts.example.org"], pasteRedirects: ["https://example.org/back/"] });
    expect(parsed.hostEnv).toEqual(["HOUSEHOLD_P_CAL_SYNC__CLIENT_ID", "HOUSEHOLD_LEGACY_ID"]);
    expect(ownEnvPrefix("cal-sync")).toBe("HOUSEHOLD_P_CAL_SYNC__");
    expect(grantWords("connector", { connectors: ["cal"] })).toBe("connects accounts bots can use (cal)");
    expect(grantWords("credential-source", { sourceHosts: ["api.example.org"] })).toBe("provides secret values for bots' requests to: api.example.org");
    // A legacy-granted name is another id's no more than its grant says.
    expect(refusal(manifest("other", { hostEnv: ["HOUSEHOLD_LEGACY_ID"] }))).toContain("is not one of its own");
  });
});

test("the kinds Household keeps: its approvals' connector providers and its connector lists", () => {
  expect(keptConnectorKinds(["connector:mail", "connector:cal", "scouts", "connector:BAD", "connector:my-x"], ["house.connectors.google.v1", "house.connectors.mail.sends.v1.x", "house.connectors.writes.v1", "house.connectors.x.v1"])).toEqual(["cal", "google", "mail", "writes"]);
});

/** A host and the installs of a scratch state dir, Household's names and the kinds it keeps given. */
function setup(options: { bundled?: BundledPlugin[]; kept?: string[] | (() => string[]); store?: SqliteStore; stateDir?: string; keptFails?: boolean } = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const store = options.store ?? new SqliteStore(":memory:");
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: options.bundled ?? [], records: store.plugins, log: { info() {}, warn() {}, error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], connectors: ["mail", "whatsapp"], credentialSources: ["claude-signin", "codex-chatgpt"] }),
    keptConnectorKinds: () => { if (options.keptFails) throw new Error("no such table"); return typeof options.kept === "function" ? options.kept() : options.kept ?? []; },
  });
  const volume = tempDir();
  const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [{ path: volume, refusal: "a bot's" }] });
  return { stateDir, store, host, installs, lines };
}

function source(raw: unknown): string {
  const root = join(tempDir(), "src");
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(raw), "daemon.ts": "export const activate = () => undefined;\n" })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A local plugin as `house plugin add` left it in `stateDir`, recorded with the kinds it provides. */
function installed(stateDir: string, store: SqliteStore, raw: ReturnType<typeof manifest>, removed = false, recordKinds = true) {
  const folder = join(pluginsDir(stateDir), raw.household.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify(raw));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  const connectors = recordKinds ? (raw.household as { provides?: { connectors?: string[] } }).provides?.connectors : undefined;
  store.plugins.put({ id: raw.household.id, version: "1.0.0", digest: digestPluginFolder(folder), grants: raw.household.grants as string[], override: false, addedAt: 1, ...(connectors ? { connectors } : {}) });
  if (removed) store.plugins.markRemoved(raw.household.id, 2);
}

const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;

describe("reserved connector kinds and credential sources, at add and at load (D15)", () => {
  test.each([
    ["a kind Household runs (mail)", connector("jmap", ["mail"]), "the connector kind mail is Household's own"],
    ["a kind Household runs (whatsapp)", connector("chats", ["whatsapp"]), "the connector kind whatsapp is Household's own"],
    ["a kind with waiting changes or a list, no plugin's", connector("cal", ["cal"]), "the connector kind cal is taken: Household keeps its accounts or waiting changes, and no one plugin (installed or removed) is theirs"],
    ["a sign-in's id", manifest("keys", { grants: ["credential-source"], provides: { credentialSources: [{ id: "claude-signin", hosts: ["api.example.org"] }] } }), "the credential source claude-signin is Household's own"],
    ["a sign-in marker's name", manifest("keys", { grants: ["credential-source"], provides: { credentialSources: [{ id: "codex-chatgpt", hosts: ["api.example.org"] }] } }), "the credential source codex-chatgpt is Household's own"],
  ])("refused at add and at load: %s", async (_name, raw, words) => {
    const { installs } = setup({ kept: ["cal"] });
    await expect(installs.preview(source(raw))).rejects.toThrow(`refused: ${words}`);
    // At load: a row from before its kinds were recorded (one added since was refused them at add).
    const loading = setup({ kept: ["cal"] });
    installed(loading.stateDir, loading.store, raw, false, false);
    loading.host.discover();
    expect(view(loading.host, raw.household.id)).toMatchObject({ state: "failed", reason: words });
  });

  test("a kept kind is its own plugin's: the bundled one that provides it, or the local one whose record names it, removed or not", async () => {
    const bundled: BundledPlugin = { manifest: { ...connector("calendar", ["cal"]), engines: undefined }, load: async () => ({ activate: () => undefined }) };
    // The bundled one takes it; any other id is refused it.
    const withBundled = setup({ kept: ["cal"], bundled: [bundled] });
    withBundled.host.discover();
    expect(view(withBundled.host, "calendar").state).toBe("disabled");
    await expect(withBundled.installs.preview(source(connector("squat", ["cal"])))).rejects.toThrow("refused: the connector kind cal is plugin Calendar's: Household keeps its accounts or waiting changes");
    // A local one removed keeps owning it: its reinstall is taken, any other id refused.
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    installed(stateDir, store, connector("tasks", ["todo"]), true);
    const { installs, host } = setup({ kept: ["todo"], store, stateDir });
    host.discover();
    await expect(installs.preview(source(connector("squat", ["todo"])))).rejects.toThrow("refused: the connector kind todo is plugin tasks's: Household keeps its accounts or waiting changes");
    const again = await installs.preview(source(connector("tasks", ["todo"])));
    const { record } = installs.confirm(again.nonce, again.digest);
    expect(record.connectors).toEqual(["todo"]);
    // Recorded in the row (inside its grants, which v0.21 reads as strings only), so a later start knows its owner.
    expect(store.plugins.get("tasks")).toMatchObject({ grants: ["connector"], connectors: ["todo"] });
    expect(JSON.parse((store as unknown as { db: { query(sql: string): { get(): { grants: string } } } }).db.query("SELECT grants FROM plugins WHERE id = 'tasks'").get().grants)).toEqual(["connector", { connectors: ["todo"] }]);
  });

  test("another installed plugin's kind or source is refused, on or off; the first one keeps it", async () => {
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    installed(stateDir, store, connector("first", ["cal"]));
    installed(stateDir, store, manifest("keys", { grants: ["credential-source"], provides: { credentialSources: [{ id: "vault", hosts: ["api.example.org"] }] } }));
    installed(stateDir, store, connector("second", ["cal"]));
    const { host, installs } = setup({ store, stateDir });
    host.discover();
    expect(view(host, "first").state).toBe("disabled");
    expect(view(host, "second")).toMatchObject({ state: "failed", reason: "the connector kind cal is plugin First's (installed, on or off)" });
    // What its grants name comes with the words they are said in (the admin says it in its own words), additively.
    expect(view(host, "keys")).toMatchObject({ grants: [{ grant: "credential-source", words: "provides secret values for bots' requests to: api.example.org" }] });
    expect(view(host, "keys").grantNames).toEqual({ sourceHosts: ["api.example.org"] }); // only what its words say
    await expect(installs.preview(source(manifest("other", { grants: ["credential-source"], provides: { credentialSources: [{ id: "vault", hosts: ["api.example.org"] }] } })))).rejects.toThrow("refused: the credential source vault is plugin Keys's (installed, on or off)");
  });

  test("what Household keeps cannot be read: every connector plugin is refused until it can be, and the log says why", async () => {
    const { installs, lines } = setup({ keptFails: true });
    await expect(installs.preview(source(connector("cal", ["cal"])))).rejects.toThrow("refused: the connector kind cal can't be checked: Household's records of the connectors it keeps can't be read");
    expect(lines.some((line) => line.includes("the connector kinds Household keeps could not be read (no such table)"))).toBe(true);
    // A plugin with no connector is not held up by it.
    const preview = await installs.preview(source(manifest("notes", { grants: ["storage"] })));
    expect(preview.manifest.id).toBe("notes");
  });
});

describe("M-2: one owner per kept kind, read as it is now", () => {
  test("a kind claimed at add is its claimer's alone; once its accounts exist (since the start), the old removed row's plugin is refused it", async () => {
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    installed(stateDir, store, connector("tasks", ["todo"]), true); // removed, its row naming todo
    let kept: string[] = [];
    const { installs, host } = setup({ kept: () => kept, store, stateDir });
    host.discover();
    // Nothing kept of todo yet: another plugin may take it, and its add takes it from the removed row.
    const other = await installs.preview(source(connector("todos", ["todo"])));
    installs.confirm(other.nonce, other.digest);
    expect(store.plugins.removedRecords().find((record) => record.id === "tasks")?.connectors ?? []).toEqual([]);
    // Its accounts made since the host started: the kind is kept now, and the old plugin is refused it at its re-add.
    kept = ["todo"];
    await expect(installs.preview(source(connector("tasks", ["todo"])))).rejects.toThrow("refused: the connector kind todo is plugin Todos's: Household keeps its accounts or waiting changes");
    const again = await installs.preview(source(connector("todos", ["todo"])));
    expect(again.manifest.id).toBe("todos");
  });

  test("two rows naming one kept kind (from before kinds were claimed): it is no one's, refused to both", async () => {
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    installed(stateDir, store, connector("tasks", ["todo"]), true);
    installed(stateDir, store, connector("todos", ["todo"]), true);
    const { installs, host } = setup({ kept: ["todo"], store, stateDir });
    host.discover();
    for (const id of ["tasks", "todos"]) await expect(installs.preview(source(connector(id, ["todo"])))).rejects.toThrow("refused: the connector kind todo is taken: Household keeps its accounts or waiting changes, and no one plugin (installed or removed) is theirs");
  });
});

test("minor 6: two plugins with tools whose ids would name tools alike (a_ and a_b_) are refused, at add and at load; ids that do not overlap are fine", async () => {
  const store = new SqliteStore(":memory:");
  const stateDir = tempDir();
  installed(stateDir, store, manifest("cal", { grants: ["bot-tools"] }));
  installed(stateDir, store, manifest("cal-sync", { grants: ["bot-tools"] }));
  const { host, installs } = setup({ store, stateDir });
  host.discover();
  expect(view(host, "cal").state).toBe("disabled");
  expect(view(host, "cal-sync")).toMatchObject({ state: "failed", reason: "its tools would be named as plugin Cal's are (cal_sync_… and cal_…): one id may not start another's that way" });
  await expect(installs.preview(source(manifest("cal-x", { grants: ["bot-tools"] })))).rejects.toThrow("refused: its tools would be named as plugin Cal's are");
  // Without tools on one side, or ids that do not start one another: fine.
  expect((await installs.preview(source(manifest("cal-quiet", { grants: ["storage"] })))).manifest.id).toBe("cal-quiet");
  expect((await installs.preview(source(manifest("calendar", { grants: ["bot-tools"] })))).manifest.id).toBe("calendar");
});

test("what the admin is given of a plugin's grant names is only what its grants' words say, field by field", async () => {
  const { bundledManifest, bundledPlugins } = await import("../../src/app/plugins");
  const { grantNamesOf, validateManifest } = await import("../../src/core/plugin-manifest");
  const { grantWords, shownGrantNames } = await import("../../src/core/plugin");
  // Codex: its connectors' variable and setting are in no words (no host only they reach), so not given.
  const codex = bundledPlugins().map(bundledManifest).find((each) => each?.id === "codex")!;
  const codexNames = shownGrantNames(grantNamesOf(codex), codex.grants);
  expect(JSON.stringify(codexNames)).not.toContain("HOUSEHOLD_CODEX_APPS");
  expect(JSON.stringify(codexNames)).not.toContain("chatgptApps");
  expect(Object.keys(codexNames)).toEqual(["harnesses"]);
  expect(Object.keys(codexNames.harnesses![0]!).sort()).toEqual(["envNames", "files", "image", "name", "wire"]);
  // Claude Code: hosts only its connectors reach, so their setting is said and given, its variable never.
  const claude = bundledPlugins().map(bundledManifest).find((each) => each?.id === "claude-code")!;
  expect(shownGrantNames(grantNamesOf(claude), claude.grants).harnesses![0]!.accountConnectors).toEqual({ setting: "claudeAiConnectors", hosts: ["mcp-proxy.anthropic.com"] });
  // A credential source with a connect flow but no grant connector: its browser hosts and pasted pages are in no words.
  const raw = manifest("keys", { grants: ["credential-source"], provides: { credentialSources: [{ id: "vault", hosts: ["api.example.org"] }] } }) as { household: Record<string, unknown> };
  const keys = validateManifest({ ...raw, household: { ...raw.household, connect: { browserHosts: ["login.example.org"], pasteRedirects: ["https://paste.example.org/back"] } } }, context);
  const shown = shownGrantNames(grantNamesOf(keys), keys.grants);
  expect(shown).toEqual({ sourceHosts: ["api.example.org"] });
  // The words are the same from what is given as from the whole manifest's names.
  for (const each of [codex, claude, keys]) for (const grant of each.grants) expect(grantWords(grant, shownGrantNames(grantNamesOf(each), each.grants))).toBe(grantWords(grant, grantNamesOf(each)));
});
