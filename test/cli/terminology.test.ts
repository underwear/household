import { expect, test } from "bun:test";
import { normalizeCliArgs, normalizeCommand, operand } from "../../src/cli/terminology";

test("canonical flags map to the existing contract; values after -- stay literal", () => {
  expect(normalizeCliArgs(["bot", "add", "work", "helper", "--harness=codex-app-server", "--bots", "helper", "--workspaces=work", "--", "--harness=literal"])).toEqual(["bot", "add", "work", "helper", "--agent=codex-app-server", "--pets", "helper", "--houses=work", "--", "--harness=literal"]);
  expect(normalizeCliArgs(["--text", "--harness", "--note=--bot"])).toEqual(["--text", "--harness", "--note=--bot"]);
  expect(normalizeCliArgs(["--agent", "codex-app-server", "--house", "work"])).toEqual(["--agent", "codex-app-server", "--house", "work"]);
});

test("bot and workspace verbs preserve legacy commands without exposing daemon verbs", () => {
  expect(normalizeCommand("bot", ["show", "work", "helper"])).toEqual({ command: "pet", args: ["show", "work", "helper"] });
  expect(normalizeCommand("workspace", ["create", "work"])).toEqual({ command: "create", args: ["work"] });
  expect(normalizeCommand("workspace", ["rm", "work"])).toEqual({ command: "delete", args: ["work"] });
  expect(normalizeCommand("workspace", ["start"])).toEqual({ command: "workspace", args: ["start"] });
  expect(normalizeCommand("pet", ["show", "work", "helper"])).toEqual({ command: "pet", args: ["show", "work", "helper"] });
});

test("a negative number is an operand where one goes, and a long option's value after it", () => {
  const marked = normalizeCliArgs(["channel", "rm", "work", "-1001234567890"]);
  expect(marked.slice(0, 3)).toEqual(["channel", "rm", "work"]);
  expect(marked[3]).not.toBe("-1001234567890"); // never read as options
  expect(marked.map(operand)).toEqual(["channel", "rm", "work", "-1001234567890"]);
  expect(normalizeCliArgs(["bot", "set", "work", "owl", "--home", "-1001234567890"])).toEqual(["bot", "set", "work", "owl", "--home=-1001234567890"]);
  expect(normalizeCliArgs(["logs", "-n", "-3"])).toEqual(["logs", "-n", "-3"]); // a short option's value: as before
  expect(normalizeCliArgs(["x", "--", "-5"])).toEqual(["x", "--", "-5"]);
  expect(normalizeCliArgs(["x", "-v"])).toEqual(["x", "-v"]); // not a number: an option as ever
});
