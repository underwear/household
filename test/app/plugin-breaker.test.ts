import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { guardPluginErrors, pluginOfStack } from "../../src/app/plugin-breaker";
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

function guard(started: boolean, attribute: string | undefined) {
  const events = new EventEmitter();
  const seen: string[] = [];
  const handle = guardPluginErrors({
    events, attribute: () => attribute, started: () => started,
    died: (id) => seen.push(`died ${id}`), failPlugin: (id) => seen.push(`failed ${id}`), exiting: () => seen.push("exiting"),
    redact: (text) => text.replaceAll("s3cret", "[redacted]"),
    log: (line) => seen.push(`log ${line.replace(/\(ref [0-9a-f]{8}\)/, "(ref R)").replace(/ \(at .*\)$/, " (frames)")}`), exit: (code) => seen.push(`exit ${code}`),
  });
  return { events, seen, handle };
}

test("before the start finished: every error ends the process with 1, one a plugin threw recorded as its death first", () => {
  const named = guard(false, "notes");
  named.events.emit("uncaughtException", new Error("x"));
  expect(named.seen).toEqual(["died notes", "log stopped while starting: an error nothing handled, from plugin notes's code (ref R): Error: x (frames)", "exit 1"]);
  const other = guard(false, undefined);
  other.events.emit("unhandledRejection", new Error("the s3cret is out"));
  expect(other.seen).toEqual(["log stopped while starting: an error nothing handled (ref R): Error: the [redacted] is out (frames)", "exit 1"]);
});

test("after it: a plugin's error fails that plugin and Household runs on; any other is kept for the quick-stop fallback, then ends it", () => {
  const named = guard(true, "notes");
  named.events.emit("unhandledRejection", new Error("x"));
  named.events.emit("uncaughtException", new Error("y"));
  expect(named.seen).toEqual(["failed notes", "failed notes"]);
  const other = guard(true, undefined);
  other.events.emit("uncaughtException", new Error("x"));
  expect(other.seen).toEqual(["exiting", "log stopped: an error nothing handled (ref R): Error: x (frames)", "exit 1"]);
  other.handle.remove();
  expect(other.events.listenerCount("uncaughtException")).toBe(0);
});
