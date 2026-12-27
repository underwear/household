import { holdInstanceLock } from "../../src/infra/instance-lock";
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../helpers";
import { FIXTURE } from "../app/household-fixture";
import { gateFixture } from "../app/plugins-gate-fixture";

/*
 * `house owner add` and `rm` on a platform a bundled plugin brings (QA v0.21.0 M2): `http`, the HTTP channel's. With
 * Household stopped, household.yaml is read with the bundled plugins it wants on, as the daemon reads it; with it
 * running, through its API, with the platforms it knows now.
 */

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

/** `house <args>` on the Household of `dirs`: what it printed where, and its exit code. */
async function house(dirs: { HOUSEHOLD_CONFIG_DIR: string; HOUSEHOLD_STATE_DIR: string }, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("Household stopped: an owner on the HTTP channel's platform is added and removed; with the plugin off, the refusal names it", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const config = join(dirs.HOUSEHOLD_CONFIG_DIR, "household.yaml");
  writeFileSync(config, "houses:\n  work:\n    network: {allow: []}\n");
  expect(await house(dirs, "owner", "add", "work", "http", "homepod")).toMatchObject({ code: 0, out: "http homepod is an owner of workspace 'work'\ndaemon not running; changes apply on next `house start`\n" });
  expect(readFileSync(config, "utf8")).toContain("http:\n          - homepod");
  expect(await house(dirs, "owner", "rm", "work", "http", "homepod")).toMatchObject({ code: 0, out: "http homepod is no owner of workspace 'work'\ndaemon not running; changes apply on next `house start`\n" });
  // A platform no plugin has is refused as before; one of a plugin that is off says which, and how to turn it on.
  expect((await house(dirs, "owner", "add", "work", "fax", "1")).err).toContain("unknown platform 'fax'");
  writeFileSync(config, "plugins:\n  http-channel:\n    enabled: false\nhouses:\n  work:\n    network: {allow: []}\n");
  const off = await house(dirs, "owner", "add", "work", "http", "homepod");
  expect([off.code, off.err]).toEqual([1, expect.stringContaining("platform 'http' is plugin HTTP channel's, which is off: turn it on first (`house plugin enable http-channel`), then add the owner")]);
}, 30_000);

test("Household running: the owner commands go through it, with the platforms it knows now", async () => {
  const g = await gateFixture();
  const daemon = await g.start();
  // The daemon's lock, as a running Household holds it from its first step: commands go through it.
  const daemonLock = await holdInstanceLock(g.paths.stateDir);
  try {
    const dirs = { HOUSEHOLD_CONFIG_DIR: dirname(g.paths.configFile), HOUSEHOLD_STATE_DIR: g.paths.stateDir };
    expect(await house(dirs, "owner", "add", FIXTURE.house, "http", "kitchen")).toMatchObject({ code: 0, out: `http kitchen is an owner of workspace '${FIXTURE.house}'\n` });
    expect((await g.config.load()).houses.find((each) => each.name === FIXTURE.house)!.people.owners).toContainEqual({ platform: "http", id: "kitchen" });
    expect(await house(dirs, "owner", "rm", FIXTURE.house, "http", "kitchen")).toMatchObject({ code: 0, out: `http kitchen is no owner of workspace '${FIXTURE.house}'\n` });
    expect((await g.config.load()).houses.find((each) => each.name === FIXTURE.house)!.people.owners).not.toContainEqual({ platform: "http", id: "kitchen" });
    // The plugin turned off: the refusal names it and how to turn it on, as with Household stopped.
    expect(await house(dirs, "plugin", "disable", "http-channel")).toMatchObject({ code: 0 });
    const off = await house(dirs, "owner", "add", FIXTURE.house, "http", "kitchen");
    expect([off.code, off.err]).toEqual([1, expect.stringContaining("platform 'http' is plugin HTTP channel's, which is off: turn it on first (Settings → Plugins, or `house plugin enable http-channel`), then add the owner")]);
  } finally {
    daemonLock.release();
    await daemon.stop();
  }
}, 60_000);
