import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { markerPath, pluginOfStack, QUICK_STOP_MS, QUICK_STOPS_LOCAL, StartMarker } from "../../src/app/plugin-breaker";
import { PluginFailure, pluginOfFailure } from "../../src/app/plugin-host";
import { tempDir } from "../helpers";

const known = (ids: string[]) => (id: string) => ids.includes(id);

test("a stack is a plugin's by its first frame in a local copy or in src/plugins/<id>/ (the release keeps those paths)", () => {
  const stateDir = tempDir();
  mkdirSync(join(stateDir, "plugins", "notes"), { recursive: true });
  const real = realpathSync(join(stateDir, "plugins"));
  const roots = { stateDir, known: known(["notes", "chatty"]) };
  expect(pluginOfStack(`Error: x\n    at tick (${real}/notes/daemon.ts:3:9)\n    at core (/repo/src/app/daemon.ts:1:1)`, roots)).toBe("notes");
  expect(pluginOfStack("Error: x\n    at i (src/plugins/chatty/daemon.ts:2:13)\n    at entry.ts:4:9", roots)).toBe("chatty");
  expect(pluginOfStack("Error: x\n    at f (/home/me/household/src/plugins/chatty/x.ts:1:1)", roots)).toBe("chatty");
  expect(pluginOfStack("Error: x\n    at f (src/plugins/stranger/x.ts:1:1)\n    at g (/repo/src/app/chat.ts:1:1)", roots)).toBeUndefined();
  expect(pluginOfStack("Error: x\n    at /$bunfs/root/house:2:226", roots)).toBeUndefined();
  expect(pluginOfStack(undefined, roots)).toBeUndefined();
});

test("a start another process left in progress ended before it finished, however: with no plugin to blame it is an exit soon after a start, and two keep the local plugins on at both off", () => {
  const stateDir = tempDir();
  // Two starts that never finished (an exit 0, SIGKILL: nothing of them said so), each with notes and sneaky on.
  for (const pid of [11, 12]) new StartMarker(markerPath(stateDir), pid).beginStart(["notes", "sneaky"]);
  const third = new StartMarker(markerPath(stateDir), 13);
  third.beginStart(["notes", "sneaky"]);
  expect(third.settle()).toEqual(["notes", "sneaky"]);
  expect(third.stopped("sneaky")?.reason).toBe(QUICK_STOPS_LOCAL);
  // A process before a reboot with this one's pid: its record is still a start left behind.
  const reboot = tempDir();
  for (let n = 0; n < 2; n++) new StartMarker(markerPath(reboot), 31).beginStart(["notes"]);
  const after = new StartMarker(markerPath(reboot), 31);
  after.beginStart(["notes"]);
  expect(after.settle()).toEqual(["notes"]);
});

test("a start that finished, failed in order, or ended for a plugin's code or in a plugin's phase is no exit with no plugin to blame", () => {
  const exits = (dir: string) => (JSON.parse(readFileSync(markerPath(dir), "utf8")) as { exits: unknown[] }).exits;
  for (const end of ["finished", "named", "in a phase"] as const) {
    const dir = tempDir();
    for (const pid of [21, 22]) {
      const marker = new StartMarker(markerPath(dir), pid);
      marker.beginStart(["notes"]);
      marker.settle(); // as each start does, before any plugin runs
      if (end === "finished") marker.endStart();
      if (end === "named") { marker.at("killer", "parse"); marker.died("killer"); }
      if (end === "in a phase") marker.enter("killer", "parse");
    }
    const next = new StartMarker(markerPath(dir), 23);
    next.beginStart(["notes"]);
    expect([end, exits(dir)]).toEqual([end, []]);
    expect(next.settle()).toEqual([]);
    if (end !== "finished") expect(next.stopped("killer")?.reason).toContain("(during parse)");
  }
});

test("the fallback firing again while the local plugins are kept off says the loop is not theirs; a run past the quick-stop window forgets it", () => {
  const stateDir = tempDir();
  const left = (pid: number) => new StartMarker(markerPath(stateDir), pid).beginStart(["notes"]);
  left(41); left(42);
  const kept = new StartMarker(markerPath(stateDir), 43);
  kept.beginStart(["notes"]);
  kept.settle();
  expect(kept.loopNotLocal()).toBe(false);
  // It goes on: two more starts left behind, notes off at both.
  left(44); left(45);
  const again = new StartMarker(markerPath(stateDir), 46);
  again.beginStart(["notes"]);
  again.settle();
  expect(again.loopNotLocal()).toBe(true);
  again.endStart();
  again.stoppedCleanly();
  expect(again.loopNotLocal()).toBe(false);
});

test("a start that failed with a plugin's failure naming it is that plugin's death; with any other error it is the start's own, and no death", () => {
  const plugin = new PluginFailure("Boxes", "its check of an owner id failed (ref 0a1b2c3d)", "boxes");
  expect([pluginOfFailure(plugin), pluginOfFailure(new PluginFailure("Boxes", "x")), pluginOfFailure(new Error("x"))]).toEqual(["boxes", undefined, undefined]);
  const stateDir = tempDir();
  for (const pid of [51, 52]) {
    const marker = new StartMarker(markerPath(stateDir), pid);
    marker.beginStart(["boxes", "notes"]);
    marker.settle();
    marker.failedStart(pluginOfFailure(plugin));
  }
  const third = new StartMarker(markerPath(stateDir), 53);
  third.beginStart(["boxes", "notes"]);
  expect(third.settle()).toEqual([]); // no exit with no plugin named: the deaths are boxes'
  expect(third.stopped("boxes")?.reason).toBe("Household stopped twice while starting it (during load): turn it off, or update it; turning it on again tries once more");
  expect(third.stopped("notes")).toBeUndefined();
  // In order (its own error): neither a death nor an exit.
  const orderly = tempDir();
  for (const pid of [61, 62]) { const marker = new StartMarker(markerPath(orderly), pid); marker.beginStart(["notes"]); marker.settle(); marker.failedStart(undefined); }
  const next = new StartMarker(markerPath(orderly), 63);
  next.beginStart(["notes"]);
  expect(next.settle()).toEqual([]);
});

test("a start a signal was stopping, then killed before it stopped, counts for nothing: neither the start nor a plugin's phase", () => {
  const stateDir = tempDir();
  for (const pid of [71, 72]) {
    const marker = new StartMarker(markerPath(stateDir), pid);
    marker.beginStart(["slow"]);
    marker.settle();
    marker.enter("slow", "load");
    marker.signalled();
    marker.enter("slow", "describe"); // the start went on a little after the signal, then was killed
  }
  const third = new StartMarker(markerPath(stateDir), 73);
  third.beginStart(["slow"]);
  expect(third.settle()).toEqual([]);
  expect(third.stopped("slow")).toBeUndefined();
});

test("a run that finished its start and ended within the quick-stop window, however, is an exit with no plugin named; a long run, one stopped in order, or one a plugin's phase accounts for is not (D-75)", () => {
  let at = 1_000_000;
  const clock = () => at;
  const runOnce = (dir: string, pid: number, end: (marker: StartMarker) => void) => {
    const marker = new StartMarker(markerPath(dir), pid, clock);
    marker.beginStart(["later"]);
    marker.settle();
    marker.started();
    end(marker);
  };
  // Twice ended a few seconds after its start finished (no trace): the third start keeps the local plugins off.
  const quick = tempDir();
  for (const pid of [81, 82]) { runOnce(quick, pid, () => {}); at += 5_000; }
  const third = new StartMarker(markerPath(quick), 83, clock);
  third.beginStart(["later"]);
  expect(third.settle()).toEqual(["later"]);
  // Ended after running past the window (power lost in a healthy run), stopped by a signal, or stopped cleanly: nothing.
  for (const end of ["long", "signalled", "clean"] as const) {
    const dir = tempDir();
    for (const pid of [91, 92]) {
      runOnce(dir, pid, (marker) => { if (end === "signalled") marker.signalled(); if (end === "clean") marker.stoppedCleanly(); });
      at += end === "long" ? QUICK_STOP_MS + 1 : 5_000;
    }
    const next = new StartMarker(markerPath(dir), 93, clock);
    next.beginStart(["later"]);
    expect([end, next.settle()]).toEqual([end, []]);
  }
  // A plugin's phase holds its pid (turned on while it ran): that plugin's death, no exit with no plugin named.
  const phase = tempDir();
  for (const pid of [101, 102]) { runOnce(phase, pid, (marker) => marker.enter("later", "activate")); at += 5_000; }
  const after = new StartMarker(markerPath(phase), 103, clock);
  after.beginStart(["later"]);
  expect(after.settle()).toEqual([]);
  expect(after.stopped("later")?.reason).toContain("(during activate)");
});
