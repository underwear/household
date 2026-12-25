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

test("the preload gives the tests a home of their own and fails a run that writes into the real one", async () => {
  const home = tempDir(); // the inner run's real home
  const fixture = join(tempDir(), "home.test.ts");
  writeFileSync(fixture, `import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
test("own home", () => {
  expect(process.env.HOME).not.toBe(${JSON.stringify(home)});
  expect(execFileSync("sh", ["-c", 'printf %s "$HOME"']).toString()).toBe(process.env.HOME);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) expect(process.env[key]).toBeUndefined();
  if (process.env.HOUSEHOLD_QA_WRITE_HOME) mkdirSync(join(homedir(), ".codex"));
});`);
  const run = (env: Record<string, string> = {}) => runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 10_000,
    env: { HOME: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), XDG_CONFIG_HOME: join(home, ".config"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env },
  });
  expect(await run()).toMatchObject({ ok: true });
  expect(readdirSync(home)).toEqual([]);
  const written = await run({ HOUSEHOLD_QA_WRITE_HOME: "1" });
  expect(written.ok).toBe(false);
  expect(written.stderr).toContain(`The tests created ${join(home, ".codex")} in the real home folder`);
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
