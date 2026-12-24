import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { markerPath, pluginOfStack, QUICK_STOPS_LOCAL, StartMarker } from "../../src/app/plugin-breaker";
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

test("a start that ends with no plugin to blame is an exit soon after a start: two in a row keep the local plugins on at both off; one a plugin's phase or error accounts for is not", () => {
  const stateDir = tempDir();
  // Two starts that ended with no plugin's code running and no error put down to one.
  for (const pid of [11, 12]) new StartMarker(markerPath(stateDir), pid).startDied(["notes", "sneaky"]);
  const third = new StartMarker(markerPath(stateDir), 13);
  expect(third.settle()).toEqual(["notes", "sneaky"]);
  expect(third.stopped("sneaky")?.reason).toBe(QUICK_STOPS_LOCAL);
  // A start that died in a plugin's phase (its pid there), or for an error named for one: that plugin's death, no exit.
  const exits = (dir: string) => (JSON.parse(readFileSync(markerPath(dir), "utf8")) as { exits: unknown[] }).exits;
  const inPhase = tempDir();
  const parsing = new StartMarker(markerPath(inPhase), 21);
  parsing.enter("killer", "parse");
  parsing.startDied(["notes"]);
  expect(exits(inPhase)).toEqual([]);
  const named = tempDir();
  const dying = new StartMarker(markerPath(named), 22);
  dying.at("killer", "parse");
  dying.died("killer");
  dying.startDied(["notes"]);
  expect(exits(named)).toEqual([]);
  expect(JSON.parse(readFileSync(markerPath(named), "utf8")).plugins.killer).toMatchObject({ phase: "parse", deaths: 1 });
});
