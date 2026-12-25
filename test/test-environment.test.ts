import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../src/infra/process";
import { removeAside, tempDir, waitFor } from "./helpers";

test("the preload removes inherited launch settings and proxies but retains explicit native QA opt-in", async () => {
  const fixture = join(tempDir(), "environment.test.ts");
  writeFileSync(fixture, `import { expect, test } from "bun:test";
test("isolated environment", () => {
  expect(process.env.HOUSEHOLD_NATIVE_ADAPTER_SMOKE).toBe("1");
  expect(process.env.HOUSEHOLD_QA_BASE_IMAGE).toBe("fixture-image");
  expect(process.env.HOUSEHOLD_PRIVATE_BACKUP).toBe("fixture-backup");
  expect(process.env.HOUSEHOLD_MODEL).toBeUndefined();
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"])
    expect(process.env[key]).toBeUndefined();
});`);
  const proxies = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].map(key => [key, "unwanted-fixture-proxy"]));
  const result = await runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 10_000,
    env: { ...proxies, HOUSEHOLD_NATIVE_ADAPTER_SMOKE: "1", HOUSEHOLD_QA_BASE_IMAGE: "fixture-image", HOUSEHOLD_PRIVATE_BACKUP: "fixture-backup", HOUSEHOLD_MODEL: "inherited-model" },
  });
  expect(result).toMatchObject({ ok: true });
});

test("the preload gives the tests a home of their own: HOME, os.homedir() and a Bun.spawn without env, a seeded real ~/.codex untouched", async () => {
  const home = tempDir(); // the inner run's real home, with a Codex sign-in in it
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "auth.json"), "{}");
  const fixture = join(tempDir(), "home.test.ts");
  writeFileSync(fixture, `import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import os, { homedir as plainHomedir } from "os";
import { join } from "node:path";
import { hostCodex } from ${JSON.stringify(join(import.meta.dir, "../src/agent-adapters/codex-app-server/host-codex"))};
import { resolvePaths } from ${JSON.stringify(join(import.meta.dir, "../src/infra/paths"))};
test("own home", async () => {
  const own = process.env.HOME!;
  expect(own).not.toBe(${JSON.stringify(home)});
  expect([homedir(), plainHomedir(), os.homedir(), require("node:os").homedir()]).toEqual([own, own, own, own]);
  expect(resolvePaths({}).configFile).toBe(join(own, ".config", "household", "household.yaml"));
  expect(execFileSync("sh", ["-c", 'printf %s "$HOME"']).toString()).toBe(own);
  expect(Bun.spawnSync(["sh", "-c", 'printf %s "$HOME"']).stdout.toString()).toBe(own);
  expect(Bun.spawnSync({ cmd: ["sh", "-c", 'printf %s "$HOME"'] }).stdout.toString()).toBe(own);
  expect(await new Response(Bun.spawn(["sh", "-c", 'printf %s "$HOME"']).stdout).text()).toBe(own);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) expect(process.env[key]).toBeUndefined();
  // Codex writes into its home on every start: with nothing said, the run's (which, being under the temp folder, it
  // may refuse for its helpers: it says so, naming it).
  const codex = Bun.spawnSync([hostCodex(), "--version"], { stdout: "pipe", stderr: "pipe" });
  expect(codex.exitCode).toBe(0);
  expect(existsSync(join(own, ".codex", "tmp")) || codex.stderr.toString().includes(join(own, ".codex"))).toBe(true);
});`);
  const result = await runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 30_000,
    env: { HOME: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), XDG_CONFIG_HOME: join(home, ".config"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  expect(result).toMatchObject({ ok: true });
  expect(readdirSync(home)).toEqual([".codex"]);
  expect(readdirSync(join(home, ".codex"))).toEqual(["auth.json"]);
});

test("an opt-in end-to-end run keeps the real home", async () => {
  const home = tempDir();
  const fixture = join(tempDir(), "home.test.ts");
  writeFileSync(fixture, `import { expect, test } from "bun:test";
import { homedir } from "node:os";
test("real home", () => {
  expect([process.env.HOME, homedir(), Bun.spawnSync(["sh", "-c", 'printf %s "$HOME"']).stdout.toString()]).toEqual(Array(3).fill(${JSON.stringify(home)}));
});`);
  const result = await runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 10_000, env: { HOME: home, E2E_CLAUDE_TMUX: "1", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  expect(result).toMatchObject({ ok: true });
});

test("the guard fails a run when a tool's folder appears in the real home, warns of other new entries, ignores temp files", async () => {
  const fixture = join(tempDir(), "home.test.ts");
  writeFileSync(fixture, `import { test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
test("writes", () => {
  const real = process.env.HOUSEHOLD_QA_REAL_HOME!;
  for (const name of process.env.HOUSEHOLD_QA_DIRS!.split(",").filter(Boolean)) mkdirSync(join(real, name));
  for (const name of process.env.HOUSEHOLD_QA_FILES!.split(",").filter(Boolean)) writeFileSync(join(real, name), "");
});`);
  const run = (dirs: string[], files: string[]) => {
    const home = tempDir();
    const result = runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
      timeoutMs: 10_000, env: { HOME: home, HOUSEHOLD_QA_REAL_HOME: home, HOUSEHOLD_QA_DIRS: dirs.join(","), HOUSEHOLD_QA_FILES: files.join(","), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    });
    return result.then((outcome) => ({ ...outcome, home }));
  };
  const transient = await run([], [".claude.json.tmp.4242.0af3", ".zsh_history", ".viminfo~"]);
  expect(transient.ok).toBe(true);
  expect(transient.stderr).not.toContain("appeared");
  const other = await run([], ["notes.txt"]);
  expect(other.ok).toBe(true);
  expect(other.stderr).toContain(`warning: ${join(other.home, "notes.txt")} appeared in the real home folder during the run`);
  for (const name of [".codex", ".claude", ".claude-dev", ".config", ".local", ".cache"]) {
    const guarded = await run([name], []);
    expect(guarded.ok).toBe(false);
    expect(guarded.stderr).toContain(`${join(guarded.home, name)} appeared in the real home folder during the run`);
  }
});

test("the run's temp tree leaves at once, however large: moved aside in one rename, removed by a process not waited for", async () => {
  const parent = tempDir();
  const tree = join(parent, "household-test-x");
  for (let n = 0; n < 200; n++) { mkdirSync(join(tree, `t-${n}`), { recursive: true }); writeFileSync(join(tree, `t-${n}`, "household.db"), "x".repeat(4096)); }
  const started = Date.now();
  removeAside(tree);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(existsSync(tree)).toBe(false);
  await waitFor(() => readdirSync(parent).length === 0, 10_000);
});
