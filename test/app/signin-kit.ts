import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SigninFacts } from "../../src/core/signin-facts";
import { knownChannelKinds } from "../../src/app/kinds";
import { SigninAttempts, type CodeFlowCall } from "../../src/app/signin-attempts";
import { SigninCommits, type CommitConfig } from "../../src/app/signin-commits";
import { SigninFences } from "../../src/app/signin-fences";
import { SigninKeys, type LeaseToken, type SigninStoreDef } from "../../src/app/signin-keys";
import { SigninLives } from "../../src/app/signin-lives";
import { SigninSaves } from "../../src/app/signin-saves";
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

/*
 * A key source's shipped facts for tests (the `signer` plugin's `fixture-signin`), and the core sign-in pieces over a
 * real household.yaml and a real store folder, with seams that kill (a step that never returns: nothing after it runs,
 * as a process's death) or throw (an exception: cleanup runs) at a named point.
 */

const json = (text: string): Record<string, unknown> | undefined => {
  try { const value: unknown = JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined; } catch { return undefined; }
};

export const FIXTURE_FACTS: SigninFacts = Object.freeze({
  id: "fixture-signin",
  service: "Fixture",
  provider: "anthropic",
  harnesses: ["echo-harness"],
  hosts: ["api.echo-fixture.net"],
  marker: { prefix: "fixture-signin:", account: /^[A-Za-z0-9_-]{1,128}$/, label: "Fixture sign-in" },
  folder: "fixture-auth",
  files: [
    { name: "credentials.json", maxBytes: 16_384, check: (text: string) => { const value = json(text); return value && typeof value.token === "string" && typeof value.refresh === "string" ? undefined : "not its credentials"; } },
    { name: "account.json", maxBytes: 4096, check: (text: string) => { const value = json(text); return value && typeof value.account === "string" ? undefined : "not its account"; } },
  ],
  canonical: "credentials.json",
  meta: { file: "account.json", account: "account", email: "email", orgName: "orgName" },
  code: /^[A-Za-z0-9#_-]{16,128}$/,
  link: { origin: "https://login.fixture-provider.com", path: "/authorize", params: { client_id: "fixture-client" }, required: ["state"] },
  plans: ["pro", "max"],
  note: "Fixture sign-in",
  legacyNote: /^Fixture account /,
  status: ["fixture", "status"],
  exchange: ["fixture", "exchange"],
  secrets: (files: Readonly<Record<string, string>>) => { const value = json(files["credentials.json"] ?? ""); return value ? [value.token, value.refresh].filter((each): each is string => typeof each === "string") : []; },
  remindDays: 5,
});

export const LINK = "https://login.fixture-provider.com/authorize?client_id=fixture-client&state=s1";
export const CODE = "CODE-abcdefgh-12345678#state1";

/** A pair of files for `account` (its token `token`). */
export const pair = (account: string, token = `tok-${account}-0123456789abcdefghijklmnop`, extra: Record<string, unknown> = {}) => ({
  "credentials.json": JSON.stringify({ token, refresh: `ref-${token}` }),
  "account.json": JSON.stringify({ account, email: "owner@example.org", orgName: "Example Org", ...extra }),
});

/** What a seam does at its point: `kill` (never returns), `throw` (an exception), or nothing. */
export type SeamAction = { at: string; how: "kill" | "throw"; times?: number };

export interface Rig {
  dir: string;
  root: string;
  config: ConfigStore;
  def: SigninStoreDef;
  fences: SigninFences;
  lives: SigninLives;
  keys: SigninKeys;
  commits: SigninCommits;
  saves: SigninSaves;
  lines: string[];
  seams: SeamAction[];
  /** The points reached, in order. */
  reached: string[];
  deletions: Map<string, "there" | "unreadable">;
  commitConfig: CommitConfig;
  /** A folder sync's failure, when set (the folder's path): what the file system answers. */
  syncs: { fail?: (folder: string) => void };
}

/** The core pieces over `dir` (a fresh one when not given): what a fresh process would have; another source's facts too. */
export function rig(dir: string = tempDir(), facts: SigninFacts = FIXTURE_FACTS, plugin = "signer"): Rig {
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  const root = join(dir, facts.folder);
  const def: SigninStoreDef = { facts, plugin, root };
  const fences = new SigninFences();
  const lives = new SigninLives();
  const seams: SeamAction[] = [];
  const reached: string[] = [];
  const lines: string[] = [];
  const syncs: { fail?: (folder: string) => void } = {};
  const keys = new SigninKeys({
    stores: () => [def], lives, fences,
    sync: (folder) => syncs.fail?.(folder),
    seam: async (point) => {
      reached.push(point);
      const action = seams.find((each) => each.at === point && (each.times ?? 1) > 0);
      if (!action) return;
      action.times = (action.times ?? 1) - 1;
      if (action.how === "kill") await new Promise<never>(() => {});
      throw new Error(`injected at ${point}`);
    },
  });
  const deletions = new Map<string, "there" | "unreadable">();
  const commitConfig: CommitConfig = {
    addKey: (name, fields, options) => config.addKey(name, fields, options),
    withCurrent: (work) => config.withCurrent((household) => work(household)) as never,
    conclusiveKeys: () => config.conclusiveKeys(),
  };
  const commits = new SigninCommits({ keys, fences, config: commitConfig, deletion: (key) => deletions.get(key) ?? "missing", log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) } });
  const saves = new SigninSaves();
  return { dir, root, config, def, fences, lives, keys, commits, saves, lines, seams, reached, deletions, commitConfig, syncs };
}

/** The files of key `key`'s folder, recursively (names relative to it), each with its text. */
export function folderOf(root: string, key: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, prefix: string) => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else out[`${prefix}${entry.name}`] = readFileSync(path, "utf8");
    }
  };
  walk(join(root, key), "");
  return out;
}

/** A config lock a killed edit left (a dead process's is stale: here the same pid, so removed by hand). */
export function releaseConfigLock(dir: string): void {
  rmSync(join(dir, "household.yaml.lock"), { force: true });
}

/** Waits until the seams reached `point` (a kill there: the operation is frozen at it). */
export async function reachedPoint(r: Rig, point: string, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!r.reached.includes(point)) {
    if (Date.now() > until) throw new Error(`never reached ${point} (reached: ${r.reached.join(", ")})`);
    await Bun.sleep(5);
  }
}

/** A plugin's code flow (fake): a prompt with `link`, then an answer of `result`. */
export function fakeFlow(result: () => unknown, link: () => string = () => `Open ${LINK} and paste the code`): CodeFlowCall & { starts: number; finishes: string[] } {
  const flow = {
    starts: 0, finishes: [] as string[],
    start: async () => { flow.starts++; return { prompt: link() }; },
    finish: async (_attempt: unknown, code: string) => { flow.finishes.push(code); return result() as never; },
  };
  return flow;
}

/** Attempts of the fixture source on `r`, over flow `flow`; `saved` hears each key saved. */
export function attemptsOf(r: Rig, flow: () => CodeFlowCall | { off: string }, saved: (key: string) => void = () => {}): SigninAttempts {
  return new SigninAttempts({
    def: r.def, flow, keys: r.keys, fences: r.fences, commits: r.commits, saves: r.saves,
    keyNow: (key) => r.config.loadSync().keys.find((each) => each.name === key),
    echo: () => ({ secrets: [], prefixes: [FIXTURE_FACTS.marker.prefix] }),
    secret: () => {},
    saved: async (key) => { saved(key); },
  });
}

/** A key `key` signed in as `account` through a commit, its life minted by a full reload's reconciliation. */
export async function signedInKey(r: Rig, key = "k", account = "org-a", token?: string) {
  const { checkSignin } = await import("../../src/core/signin-facts");
  const fence = r.fences.take(key, "saving");
  if ("refused" in fence) throw new Error(fence.refused);
  const checked = checkSignin(FIXTURE_FACTS, { files: pair(account, token), account }, { secrets: [], prefixes: [] });
  if ("refused" in checked) throw new Error(checked.refused);
  try { await r.saves.run((op) => r.commits.commit(op, r.def, key, checked, fence, { present: false })); } finally { r.fences.release(fence); }
  await reconcileLives(r);
  return r.lives.of(FIXTURE_FACTS.id, key)!;
}

/** A full reload's reconciliation of lives over household.yaml as it is. */
export async function reconcileLives(r: Rig): Promise<void> {
  const read = r.lives.read();
  const facts = r.def.facts;
  const keys = (await r.config.load()).keys.filter((each) => each.value.startsWith(facts.marker.prefix)).map((each) => ({ source: facts.id, key: each.name, marker: each.value }));
  await r.lives.reconcile(read, keys, (key) => r.fences.of(key) !== undefined, (key) => r.commits.withheld(r.def, key));
}

/** A drain lease as the plugin host makes one: ending it calls its owner's `onEnd`. */
export function drainLeases() {
  return (onEnd: () => void) => { const lease = { ended: false, end: () => { if (lease.ended) return; lease.ended = true; onEnd(); } }; return lease; };
}

/** Key `key`'s exchange lease, dispatched (as the host's spawn makes it). */
export function dispatched(r: Rig, key: string, life: string, stdin?: string) {
  const lease = r.keys.lease(r.def.facts.id, key, life, drainLeases())! as { ended: boolean; end(): void };
  // What it goes out with: given, or (a source whose exchange takes its canonical file by stdin) that file as it is now.
  const sent = stdin ?? (r.def.facts.exchangeStdin === "canonical" ? readFileSync(join(r.root, key, r.def.facts.canonical), "utf8") : undefined);
  // A source whose exchange is not sent its file reads it under the lease first, as its keeper does (r2 H3).
  if (r.def.facts.exchangeStdin !== "canonical") r.keys.readNow(r.def.facts.id, key, life, r.def.facts.canonical, lease);
  const guard = r.keys.execGuard(lease, r.def.facts.exchange, true, () => true, sent) as { still(): boolean };
  if (!guard.still()) throw new Error("not dispatched");
  return lease;
}

/**
 * A contested candidate of key `key` (round 1: beside a copy with a credential of its own) decided as its keeper's check
 * would: `outside`, that copy verified (kept, the candidate set aside); `hold`, neither could be (both kept, `diverged`).
 * Resolves whether there was one.
 */
export async function settleContest(r: Rig, key: string, how: "outside" | "hold"): Promise<boolean> {
  const source = r.def.facts.id;
  const life = r.lives.of(source, key);
  if (!life || life.withheld !== "pending") return false;
  const candidate = await r.keys.candidate(source, key, life.id);
  if (candidate?.outside === undefined) return false;
  const lease = r.keys.verifyLease(source, key, life.id, drainLeases()) as { end(): void } | undefined;
  if (!lease) throw new Error("no verify lease for a contested candidate");
  try {
    if (how === "outside") await r.keys.keepOutside(source, key, life.id, candidate.digest, lease);
    else await r.keys.holdBoth(source, key, life.id, candidate.digest, lease);
  } finally { lease.end(); }
  return true;
}

/**
 * Key `key`'s exchange lease, its canonical file read under it as a renewal reads it before its exchange (r2 H3: a source
 * whose exchange is not sent its file dispatches only over that very read). Undefined when none is to be had.
 */
export function boundLease(r: Rig, key: string, life: string, drain: (onEnd: () => void) => { end(): void } | undefined): LeaseToken | undefined {
  const lease = r.keys.lease(r.def.facts.id, key, life, drain);
  if (lease !== undefined) r.keys.readNow(r.def.facts.id, key, life, r.def.facts.canonical, lease);
  return lease;
}
