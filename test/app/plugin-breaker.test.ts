import { expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pluginOfStack } from "../../src/app/plugin-breaker";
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
