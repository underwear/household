import { editVia } from "../edit-via";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { doctor } from "../../src/app/doctor";
import { legacyBlocks } from "../../src/app/plugin-inherited";
import { pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { runPlugins } from "../../src/cli/plugins";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.25, where `mail` was an id free for local plugins (P5.9a fix round, M2): plugin Mail is bundled
 * since v0.26.0 (`BundledPlugin.since`), so while such a copy is still installed (or the records can't be read) it is
 * not started and every write to its section is refused, nothing written; removed, its section is Mail's. The daemon,
 * the offline CLI and `house doctor` decide alike (`app/plugin-inherited.ts`, as Claude Code's and Codex's).
 */

const WORDS = "Household's own Mail can't start while a local plugin named mail from an older Household is installed: remove it (`house plugin remove mail`)";
const UNREADABLE = "Household's own Mail can't start while Household can't read its local plugins' records to tell whether a local plugin named mail from an older Household is installed: make its database readable again (Household's log says what failed), then, if such a plugin is installed, remove it (`house plugin remove mail`)";

/** A Household as v0.25 left it: a `plugins.mail` section, and a real local plugin `mail` (installed, removed, or none). */
async function v025(record: "installed" | "removed" | "none", section?: Record<string, unknown>) {
  const f = await householdFixture();
  if (section) await f.config.setPlugin("mail", section);
  if (record !== "none") {
    const folder = join(pluginsDir(f.paths.stateDir), "mail");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-mail", version: "0.1.0", type: "module", engines: { household: ">=0.25.0 <0.26.0" }, household: { id: "mail", label: "My mail notes", description: "Notes.", entry: { daemon: "./daemon.ts" }, grants: [] } }));
    writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
    const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
    try {
      store.plugins.put({ id: "mail", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
      if (record === "removed") store.plugins.markRemoved("mail", 2);
    } finally { store.close(); }
  }
  return f;
}
const mailView = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "mail")!;

test("a local `mail` copy from v0.25 still installed: Mail not started (failed, with the words), every write refused, its section untouched; offline alike; removing the copy starts it", async () => {
  const section = { enabled: true };
  const f = await v025("installed", section);
  const daemon = await f.start();
  try {
    expect(await mailView(f)).toMatchObject({ state: "failed", reason: WORDS });
    for (const [method, path, body] of [["POST", "enable", {}], ["POST", "disable", {}], ["PUT", "settings", { settings: {} }]] as const) {
      const refused = (await f.api(method, `/api/plugins/mail/${path}`, body))!;
      expect({ path, status: refused.status, error: (refused.body as { error: string }).error }).toEqual({ path, status: 409, error: WORDS });
    }
    expect((await f.config.load()).plugins?.mail).toEqual(section);
  } finally {
    await daemon.stop();
  }
  // Household stopped: the CLI and doctor decide as the daemon did.
  expect(legacyBlocks(f.paths.database, bundledPlugins(), bundledManifest).get("mail")).toBe(WORDS);
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "mail"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow(WORDS);
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  expect(await doctor({ paths: f.paths, config: f.config, run: healthy, msb: healthy })).toContainEqual({ ok: false, text: `plugin Mail: failed: ${WORDS}` });
  const again = await f.start();
  try {
    expect((await f.api("DELETE", "/api/plugins/mail"))!.status).toBe(200);
    expect((await mailView(f)).state).toBe("active");
  } finally {
    await again.stop();
  }
}, 60_000);

test("a removed copy's `enabled: false` left behind: Mail off with the usual notice; the owner turns it on", async () => {
  const f = await v025("removed", { enabled: false });
  const daemon = await f.start();
  try {
    expect(await mailView(f)).toMatchObject({ state: "disabled" });
    expect((await f.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
    expect((await mailView(f)).state).toBe("active");
    expect((await f.config.load()).plugins?.mail).toEqual({ enabled: true });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("records of the local plugins that can't be read: Mail not started, every write refused; read again, it starts at the next reload. Offline, a database that can't be opened: the same", async () => {
  const f = await v025("none");
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = true;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect(await mailView(f)).toMatchObject({ state: "failed", reason: UNREADABLE });
    for (const path of ["enable", "disable"]) expect((await f.api("POST", `/api/plugins/mail/${path}`, {}))!).toMatchObject({ status: 409, body: { error: UNREADABLE } });
    expect((await f.config.load()).plugins?.mail).toBeUndefined();
    failing = false;
    await f.reload();
    expect((await mailView(f)).state).toBe("active");
  } finally {
    await daemon.stop();
    store.close();
  }
  const folder = join(f.paths.stateDir, "not-a-database");
  mkdirSync(folder);
  expect(legacyBlocks(folder, bundledPlugins(), bundledManifest).get("mail")).toBe(UNREADABLE);
}, 30_000);
