import { expect, test } from "bun:test";
import { parseArgs } from "node:util";
import { OPTIONS } from "../../src/cli/options";
import { cliArgs, normalizeCliArgs as normalize, normalizeCommand, operands } from "../../src/cli/terminology";

const normalizeCliArgs = (argv: string[]) => normalize(argv, OPTIONS);
/** What `house` reads from `argv`: its operands as given, and its options' values. */
function read(argv: string[]) {
  const cli = cliArgs(argv, OPTIONS);
  const parsed = parseArgs({ args: cli.args, allowPositionals: true, strict: false, options: OPTIONS, tokens: true });
  return { operands: operands(cli, parsed.tokens), values: parsed.values as Record<string, unknown> };
}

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
  expect(read(["channel", "rm", "work", "-1001234567890"]).operands).toEqual(["channel", "rm", "work", "-1001234567890"]);
  expect(cliArgs(["channel", "rm", "work", "-1001234567890"], OPTIONS).args[3]).not.toBe("-1001234567890"); // never read as options
  expect(normalizeCliArgs(["bot", "set", "work", "owl", "--home", "-1001234567890"])).toEqual(["bot", "set", "work", "owl", "--home=-1001234567890"]);
  expect(read(["bot", "set", "work", "owl", "--home", "-1001234567890"]).values.home).toBe("-1001234567890");
  expect(normalizeCliArgs(["logs", "-n", "-3"])).toEqual(["logs", "-n", "-3"]); // a short option's value: as before
  expect(normalizeCliArgs(["x", "--", "-5"])).toEqual(["x", "--", "-5"]);
  expect(normalizeCliArgs(["x", "-v"])).toEqual(["x", "-v"]); // not a number: an option as ever
});

test("the operand mark comes off only what was marked: a literal U+E000 stays, before -- or after it", () => {
  expect(read(["x", "\uE000a", "--", "\uE000b"]).operands).toEqual(["x", "\uE000a", "\uE000b"]);
  expect(read(["x", "\uE000-5", "-5"]).operands).toEqual(["x", "\uE000-5", "-5"]);
});

test("which options take a value comes from the parser's own options: every boolean, --keep-value among them", () => {
  // A boolean never takes the number after it: the number is an operand.
  expect(read(["secret", "set", "work", "x", "--keep-value", "-100"]).operands).toEqual(["secret", "set", "work", "x", "-100"]);
  expect(read(["secret", "set", "work", "x", "--keep-value", "-100"]).values["keep-value"]).toBe(true);
  for (const flag of ["--open", "--all-ports", "--dismiss", "--keep-files", "--delete-files", "--json", "--force"]) {
    expect(cliArgs(["x", flag, "-7"], OPTIONS).marked.has(2)).toBe(true);
  }
});

test("no mark reaches an option's value: -fn -5 is read as the parser reads it", () => {
  const cli = cliArgs(["chat", "work", "owl", "-fn", "-5"], OPTIONS);
  expect(cli.args).toEqual(["chat", "work", "owl", "-fn", "-5"]);
  expect(cli.marked.size).toBe(0);
  expect(() => parseArgs({ args: cli.args, allowPositionals: true, options: OPTIONS })).toThrow();
});
