import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { checkSignin, type CheckedSignin } from "../../src/core/signin-facts";
import type { Origin } from "../../src/app/signin-commits";
import { sha256Hex } from "../../src/infra/plain-folder";
import { credentialsFile } from "../../src/plugins/claude-signin/facts";
import { SigninState, SigninStore, startClaudeRefresh } from "../fixtures/v0261/credential-source";
import { tempDir } from "../helpers";
import { credentials, FACTS, ORG } from "../plugins/claude-signin-kit";
import { dispatched, folderOf, reachedPoint, reconcileLives, releaseConfigLock, rig, type Rig } from "./signin-kit";

/*
 * The release gate's old-reader fixtures (p68-design.md §8, §7; the final check's H2, H3): Claude sign-in states this
 * release leaves at each crash point of §4, frozen, then opened by v0.26.1's own reader and keeper (its source at the
 * tag, frozen in test/fixtures/v0261), which must never serve another organization's tokens; then re-upgraded after
 * what v0.26.1 does on them (a renewal, a re-login, a removal), which this release must adopt, undo or leave as the
 * design says. The provider is faked; v0.26.1's code is real.
 */

const MARKER = `${FACTS.marker.prefix}${ORG}`;
const HOUR = 3_600_000;
const echo = { secrets: [] as string[], prefixes: [] as string[] };

/** A sign-in's checked answer for ORG with `creds` (what core commits). */
function answer(creds = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR })): { checked: CheckedSignin; token: string } {
  const result = checkSignin(FACTS, { files: { "credentials.json": credentialsFile(creds), "account.json": JSON.stringify({ orgId: ORG, ownerEmail: "owner@example.org", orgName: "Example Org" }) }, account: ORG }, echo);
  if ("refused" in result) throw new Error(result.refused);
  return { checked: result, token: creds.accessToken };
}

const claudeRig = (dir?: string): Rig => rig(dir, FACTS, "claude-signin");

async function add(r: Rig, key: string, present: boolean, given = answer()): Promise<string> {
  const fence = r.fences.take(key, "attempt", { source: FACTS.id });
  if ("refused" in fence) throw new Error(fence.refused);
  const origin: Origin = present ? { present: true, marker: MARKER } : { present: false };
  r.fences.move(fence, present ? "resetting" : "saving");
  try {
    await r.saves.run(async (op) => {
      if (present) await r.commits.reset(op, r.def, key, fence, origin as Extract<Origin, { present: true }>);
      await r.commits.commit(op, r.def, key, given.checked, fence, origin);
    });
  } finally { r.fences.release(fence); }
  return given.token;
}

/** What v0.26.1 would serve for key `key` (its keeper's first look, its token not due): the token, or none. */
async function v026Serves(r: Rig, key: string): Promise<string | undefined> {
  const keys = (await r.config.load()).keys.filter((each) => each.name === key);
  const published: (string | undefined)[] = [];
  const keeper = await startClaudeRefresh({ keys, onToken: (_name, token) => { published.push(token); }, committed: Promise.resolve(false), reloaded: Promise.resolve(false) }, { store: new SigninStore(r.root), state: new SigninState(), launch: () => Promise.reject(new Error("no VM in this test")) });
  keeper.stop();
  return published.at(-1);
}

/** A state frozen at `point` of an operation `run` starts (killed there), and its tokens: the old one, the new one, a foreign one. */
interface Frozen { name: string; dir: string; old?: string; fresh?: string; foreign?: string; present: boolean }

async function frozenStates(): Promise<Frozen[]> {
  const states: Frozen[] = [];
  // A new key's save killed at each point of C1–C3 (absent name).
  for (const point of ["stage:manifest", "config", "install:account.json", "install:credentials.json", "install:manifest"]) {
    const r = claudeRig();
    const given = answer();
    r.seams.push({ at: point, how: "kill" });
    void add(r, "k", false, given).catch(() => {});
    await reachedPoint(r, point);
    releaseConfigLock(r.dir);
    states.push({ name: `new key, killed at ${point}`, dir: r.dir, fresh: given.token, present: (await r.config.load()).keys.some((each) => each.name === "k") });
  }
  // A re-sign-in (reset, then add) killed at each point.
  for (const point of ["reset:dispose", "reset:remove", "stage:manifest", "install:account.json", "install:credentials.json", "install:manifest"]) {
    const r = claudeRig();
    const old = await add(r, "k", false);
    const given = answer();
    r.seams.push({ at: point, how: "kill" });
    void add(r, "k", true, given).catch(() => {});
    await reachedPoint(r, point);
    releaseConfigLock(r.dir);
    states.push({ name: `re-sign-in, killed at ${point}`, dir: r.dir, old, fresh: given.token, present: true });
  }
  // A renewal: its candidate pending (cut before its status), its candidate rejected (another organization's), and a
  // promotion killed half way.
  for (const how of ["pending", "foreign", "promote:descriptor"] as const) {
    const r = claudeRig();
    const old = await add(r, "k", false);
    await reconcileLives(r);
    const life = r.lives.of(FACTS.id, "k")!;
    const lease = dispatched(r, "k", life.id);
    const rotated = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
    const text = credentialsFile(rotated);
    await r.keys.writeCandidate(FACTS.id, "k", life.id, text, lease);
    if (how === "foreign") await r.keys.reject(FACTS.id, "k", life.id, sha256Hex(text), lease);
    if (how === "promote:descriptor") {
      r.seams.push({ at: how, how: "kill" });
      void r.keys.promote(FACTS.id, "k", life.id, sha256Hex(text), { account: ORG }, lease).catch(() => {});
      await reachedPoint(r, how);
    }
    states.push({ name: `renewal, ${how}`, dir: r.dir, old, ...(how === "foreign" ? { foreign: rotated.accessToken } : { fresh: rotated.accessToken }), present: true });
  }
  return states;
}

/** A copy of a frozen state (each v0.26.1 action on its own). */
function copyOf(state: Frozen): string {
  const dir = tempDir();
  for (const entry of readdirSync(state.dir)) cpSync(join(state.dir, entry), join(dir, entry), { recursive: true });
  return dir;
}

test("every frozen state opened by v0.26.1: it reads without failing and never serves another organization's tokens (only the old ones, this save's, or none)", async () => {
  for (const state of await frozenStates()) {
    const r = claudeRig(copyOf(state));
    const served = await v026Serves(r, "k");
    expect({ state: state.name, foreign: served !== undefined && served === state.foreign }).toEqual({ state: state.name, foreign: false });
    expect({ state: state.name, known: served === undefined || served === state.old || served === state.fresh }).toEqual({ state: state.name, known: true });
    // v0.26.1's owner view: whose it is, for the marker's organization only.
    const info = new SigninStore(r.root).infoNow("k");
    if (info) expect(info.orgId).toBe(ORG);
  }
}, 60_000);

test("re-upgrade after v0.26.1 renewed a frozen state's key: its rotation is adopted (a candidate superseded, staging undone by what is provably ours), served, nothing of this release's left", async () => {
  for (const state of await frozenStates()) {
    const dir = copyOf(state);
    const old = new SigninStore(join(dir, FACTS.folder));
    const had = await old.credentials("k").catch(() => undefined);
    const yaml = claudeRig(dir);
    if (!had || !(await yaml.config.load()).keys.some((each) => each.name === "k")) continue; // signed out there: v0.26.1 renews nothing
    const rotated = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
    await old.saveCredentials("k", rotated, Date.now());
    const next = claudeRig(dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    const life = next.lives.of(FACTS.id, "k");
    expect({ state: state.name, withheld: life?.withheld }).toEqual({ state: state.name, withheld: undefined });
    expect({ state: state.name, canonical: folderOf(next.root, "k")["credentials.json"] }).toEqual({ state: state.name, canonical: credentialsFile(rotated) });
    expect({ state: state.name, left: Object.keys(folderOf(next.root, "k")).filter((name) => name.startsWith(".")) }).toEqual({ state: state.name, left: [] });
  }
}, 60_000);

test("re-upgrade after a v0.26.1 re-login of a frozen state's key: its new pair is adopted and served; this release's leftovers undone or superseded", async () => {
  for (const state of await frozenStates()) {
    const dir = copyOf(state);
    const old = new SigninStore(join(dir, FACTS.folder));
    const login = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 29 * 24 * HOUR });
    // v0.26.1's save (its data, then its key: `saveKey`), as its ClaudeSignins does.
    await old.save("k", login, { orgId: ORG, email: "owner@example.org", orgName: "Example Org", subscriptionType: "max" }, Date.now());
    const yaml = claudeRig(dir);
    if (!(await yaml.config.load()).keys.some((each) => each.name === "k")) await yaml.config.addKey("k", { provider: "anthropic", value: MARKER, note: "Claude sign-in: owner@example.org · Example Org" });
    const next = claudeRig(dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    expect({ state: state.name, withheld: next.lives.of(FACTS.id, "k")?.withheld }).toEqual({ state: state.name, withheld: undefined });
    expect({ state: state.name, canonical: folderOf(next.root, "k")["credentials.json"] }).toEqual({ state: state.name, canonical: credentialsFile(login) });
    expect({ state: state.name, left: Object.keys(folderOf(next.root, "k")).filter((name) => name.startsWith(".")) }).toEqual({ state: state.name, left: [] });
  }
}, 60_000);

test("re-upgrade after v0.26.1 removed a frozen state's key: its folder and key gone, nothing of this release's left in the store, nothing minted", async () => {
  for (const state of await frozenStates()) {
    const dir = copyOf(state);
    await new SigninStore(join(dir, FACTS.folder)).remove("k");
    const yaml = claudeRig(dir);
    if ((await yaml.config.load()).keys.some((each) => each.name === "k")) await yaml.config.removeKey("k");
    const next = claudeRig(dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    expect({ state: state.name, folder: existsSync(join(next.root, "k")), life: next.lives.of(FACTS.id, "k") }).toEqual({ state: state.name, folder: false, life: undefined });
    expect({ state: state.name, root: readdirSync(next.root).filter((name) => name.startsWith(".household-disposal")).length }).toEqual({ state: state.name, root: 0 });
  }
}, 60_000);

test("documented residual (H3, A4): a v0.26 renewal that came back for another organization saved its tokens under matching metadata; this release adopts that pair as it is", async () => {
  const r = claudeRig();
  await add(r, "k", false);
  // v0.26.1 persisted the rotated tokens before its status said another organization (it kept the rejection in memory).
  const foreign = credentials(Date.now() + 8 * HOUR);
  await new SigninStore(r.root).saveCredentials("k", foreign, Date.now());
  const next = claudeRig(r.dir);
  await next.commits.recover(next.def);
  await reconcileLives(next);
  // Nothing on disk tells it apart: served (docs/keys.md and the release notes say so; sign in again).
  expect(next.lives.of(FACTS.id, "k")?.withheld).toBeUndefined();
  expect(folderOf(next.root, "k")["credentials.json"]).toBe(credentialsFile(foreign));
});
