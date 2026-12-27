import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

/*
 * The CLI reads the bundled plugins once per process, before any check (p6-design.md A.2.3): every command that edits
 * household.yaml with no daemon to ask is judged with the harnesses that read made, never with core's alone, and never
 * fails for reading them too soon (a programming error, if it did).
 */

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const KEY = "sk-ant-oat01-cli-harness-read-key";

test("every edit command with no daemon awaits the one read of the bundled plugins, and its check judges with what it made", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const { configFile } = resolvePaths(dirs);
  writeFileSync(configFile, `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      owl: {key: claude}\n`);
  const house = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err };
  };
  const edits: string[][] = [
    ["create", "home"],
    ["allow", "work", "example.com"],
    ["disallow", "work", "example.com"],
    ["key", "add", "spare", "--provider", "anthropic", "--value", `${KEY}-spare`],
    ["key", "set", "spare", "--workspaces", "work"],
    ["key", "set", "spare", "--allow-overage", "on"],
    ["secret", "add", "work", "tool", "--host", "tool.example.com", "--env", "TOOL_SETTING", "--value", "a-secret-value-1234"],
    ["secret", "set", "work", "tool", "--note", "the tool's"],
    ["secret", "rm", "work", "tool"],
    ["owner", "add", "work", "telegram", "123456789"],
    ["owner", "rm", "work", "telegram", "123456789"],
    ["pet", "add", "work", "fox", "--key", "claude"],
    ["pet", "set", "work", "fox", "--model", "sonnet"],
    ["key", "rm", "spare"],
  ];
  for (const args of edits) {
    const { code, out } = await house(...args);
    expect({ args, code, out: code === 0 && !out.includes("read before the bundled plugins") ? "" : out }).toEqual({ args, code: 0, out: "" });
  }
  // The check ran with the harnesses: a wrong model is refused, naming the harness, and nothing is written.
  const wrong = await house("pet", "set", "work", "fox", "--model", "nope");
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain("bot work/fox: unknown model 'nope' for harness claude-code-tmux");
  // A secret on a variable a harness sets is refused before the write, naming it (with the harnesses the read made).
  const clash = await house("secret", "add", "work", "timeout", "--host", "tool.example.com", "--env", "MCP_TOOL_TIMEOUT", "--value", "a-secret-value-1234");
  expect(clash.code).toBe(1);
  expect(clash.out).toContain("MCP_TOOL_TIMEOUT is one harness Claude Code sets itself: choose another variable");
  expect(readFileSync(configFile, "utf8")).toContain("        model: sonnet\n");
}, 60_000);
