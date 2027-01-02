import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { checkSignin, type CheckedSignin } from "../../src/core/signin-facts";
import type { Origin } from "../../src/app/signin-commits";
import { sha256Hex } from "../../src/infra/plain-folder";
import { credentialsFile } from "../../src/plugins/claude-signin/facts";
import { ClaudeSignins, SigninState, SigninStore, startClaudeRefresh } from "../fixtures/v0261/credential-source";
import type { ClaudeCredentials } from "../../src/plugins/claude-signin/facts";
import { statusJson } from "../plugins/claude-signin-kit";
import { tempDir } from "../helpers";
import { credentials, FACTS, ORG } from "../plugins/claude-signin-kit";
import { dispatched, folderOf, reachedPoint, reconcileLives, releaseConfigLock, rig, settleContest, type Rig } from "./signin-kit";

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

/**
 * A state frozen at `point` of an operation `run` starts (killed there), its tokens (the old one, the new one, a foreign
 * one), and exactly what v0.26.1 must serve of it (`serves`).
 */
interface Frozen { name: string; dir: string; old?: string; fresh?: string; foreign?: string; present: boolean; serves: "old" | "fresh" | "none" }

/** A fake VM answering v0.26.1's renewal (its `sh -c` login with the refresh token, its read-back, its status) and its sign-in. */
function v026Vm(rotated: ClaudeCredentials, org: string, ran: string[]) {
  return async () => ({
    exec: async (command: string[], stdin?: string) => {
      const words = command.join(" ");
      ran.push(command[0] === "sh" ? `sh:${stdin?.split("\n")[0] ?? ""}` : words);
      if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" };
      if (words.startsWith("tmux send-keys")) return { ok: true, output: "" };
      if (command[0] === "sh") return { ok: true, output: "" };
      if (command[0] === "cat") return { ok: true, output: credentialsFile(rotated) };
      if (words.includes("claude auth status")) return { ok: true, output: statusJson({ orgId: org }) };
      return { ok: false, output: "" };
    },
    close: async () => {},
  });
}

/**
 * v0.26.1's own keeper renewing key `key` (its token made due by its clock): its VM's exchange, the rotated tokens saved
 * before its status, whose they are said by `org`. Resolves once its renewal is over.
 */
async function v026Renew(r: Rig, key: string, org: string): Promise<{ rotated: ClaudeCredentials; ran: string[] }> {
  const store = new SigninStore(r.root);
  const current = await store.credentials(key);
  const rotated = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
  const ran: string[] = [];
  const keys = (await r.config.load()).keys.filter((each) => each.name === key);
  // Its clock 30 minutes before the token runs out: due; its renewal timer fires a second after the first look.
  const skew = current.expiresAt - 30 * 60_000 - Date.now();
  const keeper = await startClaudeRefresh({ keys, onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state: new SigninState(), launch: v026Vm(rotated, org, ran), now: () => Date.now() + skew });
  for (const until = Date.now() + 5_000; !ran.some((each) => each.includes("claude auth status")) && Date.now() < until;) await Bun.sleep(50);
  await Bun.sleep(100);
  keeper.stop();
  return { rotated, ran };
}

/** v0.26.1's own sign-in of key `key` for `org` (its ClaudeSignins: VM, link, code, its data then its key with its generated note). */
async function v026Login(r: Rig, key: string, org: string): Promise<ClaudeCredentials> {
  const login = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 29 * 24 * HOUR });
  const signins = new ClaudeSignins({
    store: new SigninStore(r.root), state: new SigninState(), launch: v026Vm(login, org, []),
    saveKey: async (name, value, account) => {
      const note = `Claude sign-in: ${[account.email, account.orgName].filter(Boolean).join(" · ")}`;
      if ((await r.config.load()).keys.some((each) => each.name === name)) await r.config.updateKey(name, { provider: "anthropic", value, note });
      else await r.config.addKey(name, { provider: "anthropic", value, note });
    },
  });
  const started = await signins.start(key);
  await signins.finish(started.id, "abcdEFGH1234#state-12345678");
  return login;
}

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
    states.push({ name: `new key, killed at ${point}`, dir: r.dir, fresh: given.token, present: (await r.config.load()).keys.some((each) => each.name === "k"), serves: point === "install:manifest" ? "fresh" : "none" });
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
    states.push({ name: `re-sign-in, killed at ${point}`, dir: r.dir, old, fresh: given.token, present: true, serves: point === "reset:dispose" ? "old" : point === "install:manifest" ? "fresh" : "none" });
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
    states.push({ name: `renewal, ${how}`, dir: r.dir, old, ...(how === "foreign" ? { foreign: rotated.accessToken } : { fresh: rotated.accessToken }), present: true, serves: how === "promote:descriptor" ? "fresh" : "old" });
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
    // Exactly what each row leaves it (GPT: never "nothing anywhere" passing for a reader that reads nothing).
    const want = state.serves === "old" ? state.old : state.serves === "fresh" ? state.fresh : undefined;
    expect({ state: state.name, served }).toEqual({ state: state.name, served: want });
    // v0.26.1's owner view: whose it is, for the marker's organization only.
    const info = new SigninStore(r.root).infoNow("k");
    if (info) expect(info.orgId).toBe(ORG);
  }
}, 60_000);

test("re-upgrade after v0.26.1's own keeper renewed a frozen state's key: its rotation is adopted (a candidate contested, then set aside once Claude's check confirms the rotation; staging undone by what is provably ours), served, nothing of this release's left", async () => {
  let renewed = 0;
  for (const state of await frozenStates()) {
    const dir = copyOf(state);
    const yaml = claudeRig(dir);
    if (state.serves === "none") continue; // signed out there: v0.26.1 renews nothing
    const { rotated, ran } = await v026Renew(yaml, "k", ORG);
    expect({ state: state.name, exchanged: ran.some((each) => each.startsWith("sh:sk-ant-ort")) }).toEqual({ state: state.name, exchanged: true });
    renewed++;
    const next = claudeRig(dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    // A candidate of this release's left beside it is contested (round 1: a credential of its own, never superseded on
    // local evidence); Claude's check confirms v0.26.1's rotation, which is kept.
    await settleContest(next, "k", "outside");
    const life = next.lives.of(FACTS.id, "k");
    expect({ state: state.name, live: life?.state, withheld: life?.withheld }).toEqual({ state: state.name, live: "live", withheld: undefined });
    expect({ state: state.name, canonical: folderOf(next.root, "k")["credentials.json"] }).toEqual({ state: state.name, canonical: credentialsFile(rotated) });
    expect({ state: state.name, left: Object.keys(folderOf(next.root, "k")).filter((name) => name.startsWith(".")) }).toEqual({ state: state.name, left: [] });
  }
  expect(renewed).toBe(6);
}, 120_000);

for (const org of [ORG, "org-bbbb-2222"]) test(`re-upgrade after a v0.26.1 re-login of a frozen state's key${org === ORG ? "" : " to another organization (P6.9 M-A: checked against the key's marker now)"}: its new pair is adopted and served; this release's leftovers undone or superseded`, async () => {
  for (const state of await frozenStates()) {
    const dir = copyOf(state);
    // v0.26.1's own sign-in: its VM, its link and code, its data, then its key with its generated note.
    const login = await v026Login(claudeRig(dir), "k", org);
    const next = claudeRig(dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    // The same organization's new pair contests a candidate left beside it (round 1); Claude's check confirms it.
    await settleContest(next, "k", "outside");
    const life = next.lives.of(FACTS.id, "k");
    expect({ state: state.name, live: life?.state, withheld: life?.withheld }).toEqual({ state: state.name, live: "live", withheld: undefined });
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

test("documented residual (H3, A4): v0.26.1's own renewal that came back for another organization saved its tokens under matching metadata; this release adopts that pair as it is", async () => {
  const r = claudeRig();
  await add(r, "k", false);
  // v0.26.1's keeper persists the rotated tokens before its status says another organization (the rejection kept in memory).
  const { rotated: foreign } = await v026Renew(r, "k", "org-other-2222");
  expect(folderOf(r.root, "k")["credentials.json"]).toBe(credentialsFile(foreign));
  const next = claudeRig(r.dir);
  await next.commits.recover(next.def);
  await reconcileLives(next);
  // Nothing on disk tells it apart: a live life, served (docs/keys.md and the release notes say so; sign in again).
  expect(next.lives.of(FACTS.id, "k")).toMatchObject({ state: "live" });
  expect(next.lives.of(FACTS.id, "k")?.withheld).toBeUndefined();
});
