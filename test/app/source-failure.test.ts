import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keyUse } from "../../src/core/agent";
import type { KeyRef, SourceOut } from "../../src/core/plugin";
import type { PlacedPet } from "../../src/app/agents";
import { keySecret } from "../../src/app/gateway";
import { FAILED_SOURCE_HOLD_MS, SourceValues, type KeySource } from "../../src/app/source-values";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { codexAppServer } from "../plugins/codex-kit";
import { tempDir } from "../helpers";
import { stageSignins, tick } from "./signin-values";

/*
 * A failed plugin's key source (p6-design.md §2.10, §4.8, N3), in `SourceValues`: what it published is held until
 * `min(expiresAt, failure + 8 h)` (one with no end goes at the failure), carried across reloads, and a renewal
 * finishing under its lease still lands; past the hold a request waits for a renewal still under way (503), then is
 * refused in the "not working" words (403). Turning it off drops its tokens at once; a restart forgets the hold.
 */

const SOURCE = codexSubscription.id;
const HOUR = 3_600_000;
const key = { name: "codex", provider: "openai" as const, value: "codex-chatgpt:account" };
const use = keyUse(codexAppServer, key.provider, key.value);
if ("problem" in use) throw new Error(use.problem);
const pet: PlacedPet = { house: "work", pet: "sibling", agent: codexAppServer, key: key.name, keyUse: use, model: "gpt-6.1-terra" };
const ref: KeyRef = { target: "key", key: "codex", account: "account" };

/** A clock and its timers, moved by hand: each timer due by then fires, in order. */
function clock(start = 1_900_000_000_000) {
  let now = start;
  let drifting = 0;
  const timers = new Set<{ at: number; fn: () => void }>();
  return {
    now: () => now,
    timers: { set: (fn: () => void, ms: number) => { const timer = { at: now + ms, fn }; timers.add(timer); return timer; }, clear: (handle: unknown) => { timers.delete(handle as { at: number; fn: () => void }); } },
    advance(ms: number) {
      now += ms;
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) if (timer.at <= now && timers.delete(timer)) timer.fn();
    },
    /** To the earliest timer's time, firing every timer due by then. */
    next() { const at = Math.min(...[...timers].map((timer) => timer.at)); this.advance(at - now); },
    /** Each read of the clock from here moves it on by `ms` (a busy machine), until called with 0. */
    drift(ms: number) { drifting = ms; },
    read: () => { now += drifting; return now; },
  };
}

/** A plugin's key source (`PluginHost.keySources`' shape): on while `on()`, each keep recorded. */
function pluginSource(on: () => boolean, failed?: () => boolean) {
  const keeps: { generation: number; out: SourceOut }[] = [];
  const source: KeySource = { id: SOURCE, plugin: { id: "signer", label: "Signer" }, active: on, ...(failed ? { failed } : {}), keep: (generation, _refs, out) => { keeps.push({ generation, out }); }, off: () => {}, stop: () => {} };
  return { source, keeps };
}

function rig(options: { on?: () => boolean; failed?: () => boolean } = {}) {
  const c = clock();
  let on = true;
  const keyed = pluginSource(options.on ?? (() => on), options.failed);
  const directory = tempDir();
  const lines: string[] = [];
  const changes: [string, boolean][] = [];
  const values = new SourceValues({
    directory, sources: () => [], mark: () => {}, log: { info: (text) => lines.push(text), warn: (text) => lines.push(text), error: (text) => lines.push(text) },
    now: c.read, timers: c.timers, pluginKeySources: () => [keyed.source], changed: (name, has) => changes.push([name, has]),
  });
  const file = () => readFileSync(join(directory, keySecret("codex")), "utf8");
  const outlook = (signal?: AbortSignal) => values.outlook(keySecret("codex"), signal);
  /** The plugin fails: told at its step 1 (still on then), off from then on. */
  const fail = () => { values.ended("signer", "failed"); on = false; };
  return { c, keyed, values, directory, lines, changes, file, outlook, fail, turnOn: () => { on = true; }, turnOff: () => { values.ended("signer", "off"); on = false; } };
}

test("N3 hold: published with expiresAt in 10 h, a failed source's token is used for 8 h after the failure, then withdrawn and requests refused as not working (403)", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-held", r.c.now() + 10 * HOUR);
  first.commit();
  expect(r.file()).toBe("eyJ-held");
  r.fail();
  // Held: used as before, its file kept.
  expect(r.outlook()).toEqual({});
  expect(r.values.tokens()).toEqual(["eyJ-held"]);
  expect(r.lines).toContain("plugin Signer: not working: the tokens of its keys' sign-ins are kept until they run out, at most 8 hours; turn it on again to renew them");
  r.c.advance(FAILED_SOURCE_HOLD_MS - 1000);
  expect([r.file(), r.values.tokens()]).toEqual(["eyJ-held", ["eyJ-held"]]);
  // At failure + 8 h (before its own 10 h end): withdrawn, its file emptied, told, and requests refused in its words.
  r.c.advance(2000);
  expect([r.file(), r.values.tokens()]).toEqual(["", []]);
  expect(r.changes).toEqual([["codex", true], ["codex", false]]);
  expect(r.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  r.values.stop();
});

test("N3 hold: a token whose own end comes sooner goes then; one published with no end goes at the failure (refused at once)", async () => {
  const soon = rig();
  const first = await stageSignins(soon.values, [pet], [key]);
  soon.keyed.keeps[0]!.out.publish(ref, "eyJ-soon", soon.c.now() + 2 * HOUR);
  first.commit();
  soon.fail();
  soon.c.advance(2 * HOUR - 1000);
  expect(soon.file()).toBe("eyJ-soon");
  soon.c.advance(2000);
  expect(soon.file()).toBe("");
  expect(soon.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  soon.values.stop();

  const endless = rig();
  const staged = await stageSignins(endless.values, [pet], [key]);
  endless.keyed.keeps[0]!.out.publish(ref, "eyJ-endless");
  staged.commit();
  expect(endless.file()).toBe("eyJ-endless");
  endless.fail();
  expect([endless.file(), endless.values.tokens()]).toEqual(["", []]);
  expect(endless.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  expect(endless.lines).toContain("plugin Signer: not working: the tokens of its keys' sign-ins are kept until they run out, at most 8 hours (those with no end were withdrawn); turn it on again to renew them");
  endless.values.stop();
});

test("N3: a bot edit's reload during the hold keeps the held token (the source told nothing); a renewal finishing under its lease lands in the generation in force, held at most 8 h from the failure", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-before", r.c.now() + 10 * HOUR);
  first.commit();
  r.fail();
  r.c.advance(HOUR);
  // A reload (a bot edited meanwhile): the failed source is told nothing, what it held is carried as it was.
  const edit = await stageSignins(r.values, [pet], [key]);
  expect(r.keyed.keeps.length).toBe(1);
  expect(edit.tokens.get("codex")).toBe("eyJ-before");
  edit.commit();
  expect(r.file()).toBe("eyJ-before");
  // The renewal under its lease (its out is the replaced generation's) publishes its rotated token: it reaches the
  // gateway, held until failure + 8 h however long the provider gave it.
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-rotated", r.c.now() + 24 * HOUR);
  expect(r.file()).toBe("eyJ-rotated");
  r.c.advance(FAILED_SOURCE_HOLD_MS - HOUR - 1000);
  expect(r.file()).toBe("eyJ-rotated");
  r.c.advance(2000);
  expect(r.file()).toBe("");
  // One more reload past the hold carries nothing.
  const later = await stageSignins(r.values, [pet], [key]);
  expect(later.tokens.size).toBe(0);
  later.commit();
  expect(r.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  r.values.stop();
});

test("N3: past the hold, a request waits while a renewal is still under way (then 503), and is refused as not working once none is", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-short", r.c.now() + HOUR);
  first.commit();
  let finish!: () => void;
  r.keyed.keeps[0]!.out.renewing(ref, new Promise<void>((resolve) => { finish = resolve; }));
  r.fail();
  r.c.advance(HOUR + 1);
  expect(r.file()).toBe("");
  const said = r.outlook(new AbortController().signal);
  expect("renewal" in said && said.renewal).toBeInstanceOf(Promise);
  finish();
  await tick();
  expect(r.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  r.values.stop();
});

test("N3: turning a failed source off drops its held tokens and empties their files at once; requests are told it is off", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-held", r.c.now() + 10 * HOUR);
  first.commit();
  r.fail();
  expect(r.file()).toBe("eyJ-held");
  r.values.ended("signer", "off");
  expect([r.file(), r.values.tokens()]).toEqual(["", []]);
  expect(r.outlook()).toEqual({ ended: "source-off", label: "Signer" });
  expect(r.lines).toContain("plugin Signer: turned off: the tokens of its keys' sign-ins were withdrawn");
  // A late publication of its run (a lease's) goes nowhere now.
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-late", r.c.now() + HOUR);
  expect(r.file()).toBe("");
  // On again: told what to keep, as any source turned on.
  r.values.register("signer");
  r.turnOn();
  const again = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[1]!.out.publish(ref, "eyJ-on-again");
  again.commit();
  expect([r.file(), r.outlook()]).toEqual(["eyJ-on-again", {}]);
  r.values.stop();
});

test("N3: a source turned off (not failed) has its key's token withdrawn at its step 1, never held", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-live", r.c.now() + 10 * HOUR);
  first.commit();
  r.turnOff();
  expect([r.file(), r.outlook()]).toEqual(["", { ended: "source-off", label: "Signer" }]);
  r.values.stop();
});

test("N3 within one run only: a restart with the source failing again publishes nothing, and its first commit empties the file left behind", async () => {
  const r = rig({ on: () => false });
  writeFileSync(join(r.directory, keySecret("codex")), "eyJ-from-the-last-run");
  const staged = await stageSignins(r.values, [pet], [key]);
  expect(staged.tokens.size).toBe(0);
  staged.commit();
  expect(r.file()).toBe("");
  expect(r.outlook()).toEqual({ ended: "source-off", label: "Signer" });
  r.values.stop();
});

test("a removed key's deletion hears when no renewal of it is under way: at once with none, once the last one settles, or at its bound", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  first.commit();
  expect(r.values.renewalUnderway("codex")).toBe(false);
  await r.values.keyQuiet("codex");
  let finish!: () => void;
  r.keyed.keeps[0]!.out.renewing(ref, new Promise<void>((resolve) => { finish = resolve; }));
  expect(r.values.renewalUnderway("codex")).toBe(true);
  let quiet = false;
  void r.values.keyQuiet("codex").then(() => { quiet = true; });
  const bound = new AbortController();
  let cut = false;
  void r.values.keyQuiet("codex", bound.signal).then(() => { cut = true; });
  await tick();
  expect([quiet, cut]).toEqual([false, false]);
  bound.abort();
  await tick();
  expect([quiet, cut]).toEqual([false, true]);
  finish();
  await tick();
  await tick();
  expect([quiet, r.values.renewalUnderway("codex")]).toEqual([true, false]);
  r.values.stop();
});

const second = { name: "codex2", provider: "openai" as const, value: "codex-chatgpt:account2" };
const secondPet: PlacedPet = { ...pet, pet: "other", key: second.name };
const secondRef: KeyRef = { target: "key", key: "codex2", account: "account2" };

test("N3: one failure instant, one deadline for every held token, however long the clock takes to read", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet, secondPet], [key, second]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-one", r.c.now() + 10 * HOUR);
  r.keyed.keeps[0]!.out.publish(secondRef, "eyJ-two", r.c.now() + 10 * HOUR);
  first.commit();
  r.c.drift(1000);
  r.fail();
  r.c.drift(0);
  // The first deadline: both go at it, never one a moment after the other.
  r.c.next();
  expect(r.values.tokens()).toEqual([]);
  r.values.stop();
});

test("N3: a reload's generation that never committed (cancelled) can't replace a held token, nor withdraw it, after the failure", async () => {
  const r = rig();
  const a = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-a", r.c.now() + 10 * HOUR);
  a.commit();
  const b = await stageSignins(r.values, [pet], [key]);
  b.cancel();
  r.fail();
  r.keyed.keeps[1]!.out.publish(ref, "eyJ-b", r.c.now() + HOUR);
  r.keyed.keeps[1]!.out.withdraw(ref);
  expect([r.file(), r.values.tokens()]).toEqual(["eyJ-a", ["eyJ-a"]]);
  r.values.stop();
});

test("N3: a held token is carried only for the same account: a key now bound to another account gets none of it", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-account", r.c.now() + 10 * HOUR);
  first.commit();
  r.fail();
  const moved = { ...key, value: "codex-chatgpt:another" };
  const edit = await stageSignins(r.values, [pet], [moved]);
  expect(edit.tokens.size).toBe(0);
  r.values.stop();
});

test("N3: a renewal finishing under its lease while a reload is between prepare and commit lands in that reload's generation too, never lost at its commit", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-before", r.c.now() + 10 * HOUR);
  first.commit();
  r.fail();
  const pending = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-rotated", r.c.now() + 10 * HOUR);
  pending.commit();
  expect(r.file()).toBe("eyJ-rotated");
  r.values.stop();
});

test("N3: a source whose plugin failed at its start (nothing ever held) is refused as not working, never as off", async () => {
  const r = rig({ on: () => false, failed: () => true });
  const staged = await stageSignins(r.values, [pet], [key]);
  staged.commit();
  expect(r.outlook()).toEqual({ ended: "source-failed", label: "Signer" });
  r.values.stop();
});

test("turned off, whoever waits on a key's renewal hears it at once, token or none (one run out already)", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  r.keyed.keeps[0]!.out.publish(ref, "eyJ-short", r.c.now() + HOUR);
  first.commit();
  r.keyed.keeps[0]!.out.renewing(ref, new Promise<void>(() => {}));
  r.c.advance(HOUR + 1);
  const said = r.outlook(new AbortController().signal);
  let heard = false;
  if ("renewal" in said && said.renewal) void said.renewal.then(() => { heard = true; });
  r.turnOff();
  await tick();
  expect(heard).toBe(true);
  r.values.stop();
});

test("the stop lets go of whoever waits for a key's renewal to end (a removal's deletion)", async () => {
  const r = rig();
  const first = await stageSignins(r.values, [pet], [key]);
  first.commit();
  r.keyed.keeps[0]!.out.renewing(ref, new Promise<void>(() => {}));
  let quiet = false;
  void r.values.keyQuiet("codex").then(() => { quiet = true; });
  await tick();
  expect(quiet).toBe(false);
  r.values.stop();
  await tick();
  expect(quiet).toBe(true);
});
