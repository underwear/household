import { expect, test } from "bun:test";
import { chmodSync, existsSync, lutimesSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/infra/process";
import { removeTree, RUN_OWNER_FILE, STALE_TREE_MS, sweepStaleTrees, tempDir, waitFor } from "./helpers";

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
import { homedir } from "node:os";
import os, { homedir as plainHomedir } from "os";
import { join } from "node:path";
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

test("a tree a test left locked is removed whole, synchronously: folders chmod 000 and 500, a link out of it not followed", () => {
  const parent = tempDir();
  const tree = join(parent, "household-test-x");
  const outside = join(parent, "outside");
  mkdirSync(join(tree, "t-a", "real", "deep"), { recursive: true });
  writeFileSync(join(tree, "t-a", "real", "deep", "household.db"), "x".repeat(4096));
  mkdirSync(join(tree, "t-b"));
  mkdirSync(outside);
  chmodSync(outside, 0o750); // chmod: a umask would narrow a creation mode
  writeFileSync(join(outside, "kept"), "kept");
  symlinkSync(outside, join(tree, "t-b", "out"));
  chmodSync(join(tree, "t-a", "real", "deep"), 0o000);
  chmodSync(join(tree, "t-a", "real"), 0o000);
  chmodSync(join(tree, "t-b"), 0o500);
  removeTree(tree);
  expect(readdirSync(parent)).toEqual(["outside"]);
  expect([statSync(outside).mode & 0o777, readFileSync(join(outside, "kept"), "utf8")]).toEqual([0o750, "kept"]);
});

test("a run sweeps only the trees of runs that are gone: named as a run's, this user's folders, stale, their pid answering no process", () => {
  const parent = tempDir();
  const dead = Bun.spawnSync(["true"]).pid;
  const old = Date.now() - STALE_TREE_MS - 60 * 60 * 1000;
  const folder = (name: string, at = old, owner?: number) => {
    mkdirSync(join(parent, name, "t-x"), { recursive: true });
    writeFileSync(join(parent, name, "t-x", "household.db"), "x");
    if (owner !== undefined) writeFileSync(join(parent, name, RUN_OWNER_FILE), `${owner}\n`);
    utimesSync(join(parent, name), new Date(at), new Date(at));
  };
  const gone = ["household-test-AbC123", "household-test-Dead01", `household-test-Old123.removing-${dead}-${old}`];
  for (const name of gone) folder(name, old, name === "household-test-Dead01" ? dead : undefined);
  mkdirSync(join(parent, gone[0]!, "t-x", "real"));
  chmodSync(join(parent, gone[0]!, "t-x", "real"), 0o000); // a test's chmod 000 left behind
  utimesSync(join(parent, gone[0]!), new Date(old), new Date(old));
  const kept: [string, number, number?][] = [
    ["household-test-Live01", old, process.pid], // a live run's, however long untouched
    [`household-test-Old456.removing-${process.pid}-${old}`, old], // a live run removing it
    ["household-test-Young1", Date.now()], // touched lately, no pid in it (by its age alone)
    ["household-test-Young2", Date.now(), dead],
    [`household-test-Old789.removing-${dead}-${Date.now()}`, old], // claimed lately
    ["household-testing-AbC123", old], // other names
    ["household-test-AbC123-notes", old],
    ["notes", old],
  ];
  for (const [name, at, owner] of kept) folder(name, at, owner);
  const outside = tempDir();
  writeFileSync(join(outside, "kept"), "kept");
  symlinkSync(outside, join(parent, "household-test-Link01"));
  lutimesSync(join(parent, "household-test-Link01"), new Date(old), new Date(old));
  writeFileSync(join(parent, "household-test-File01"), "x");
  utimesSync(join(parent, "household-test-File01"), new Date(old), new Date(old));
  expect(sweepStaleTrees(parent).sort()).toEqual([...gone].sort());
  expect(readdirSync(parent).sort()).toEqual([...kept.map(([name]) => name), "household-test-Link01", "household-test-File01"].sort());
  expect(readFileSync(join(outside, "kept"), "utf8")).toBe("kept");
});

const lockedFixture = (ready?: string) => `import { test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from ${JSON.stringify(join(import.meta.dir, "helpers.ts"))};
test("leaves a folder locked", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "real", "deep"), { recursive: true });
  writeFileSync(join(dir, "real", "deep", "household.db"), "x");
  chmodSync(join(dir, "real"), 0o000);
  ${ready ? `writeFileSync(${JSON.stringify(ready)}, dir); await Bun.sleep(20_000);` : ""}
}, 30_000);`;

test("a run leaves no tree of its own, even with a folder a test left locked; before it makes its own it removes a stale one left behind", async () => {
  const parent = tempDir(); // the inner run's temp dir
  const left = join(parent, "household-test-Left01");
  mkdirSync(join(left, "t-x", "real"), { recursive: true });
  chmodSync(join(left, "t-x", "real"), 0o000);
  const old = new Date(Date.now() - STALE_TREE_MS - 60_000);
  utimesSync(left, old, old);
  mkdirSync(join(parent, "household-test-Young1"));
  const fixture = join(tempDir(), "locked.test.ts");
  writeFileSync(fixture, lockedFixture());
  const result = await runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 15_000, env: { TMPDIR: parent, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  expect(result).toMatchObject({ ok: true });
  expect(readdirSync(parent)).toEqual(["household-test-Young1"]);
});

test("a run leaves nothing in the temp dir: what its tests, their modules, the code under test and the processes it starts put in a temp folder is in its tree, removed with it (reruns too)", async () => {
  const parent = tempDir(); // the inner run's temp dir
  const fixture = join(tempDir(), "temp.test.ts");
  writeFileSync(fixture, `import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Made as the module loads, before any test (and again before the next rerun's, after the tree was removed).
const early = mkdtempSync(join(tmpdir(), "a-module-"));
test("writes in its temp folder", () => {
  expect(early.length).toBeGreaterThan(0);
  const own = mkdtempSync(join(tmpdir(), "a-test-")); // a test's own, left behind
  mkdirSync(join(own, "locked", "deep"), { recursive: true });
  chmodSync(join(own, "locked"), 0o000); // and locked, as a test that failed before its finally leaves it
  // A process it starts (the code under test's python, an image export) writes to its TMPDIR.
  expect(Bun.spawnSync(["sh", "-c", 'echo x > "$(mktemp -d "$TMPDIR/a-child.XXXXXX")/file"']).exitCode).toBe(0);
});`);
  const result = await runCommand([process.execPath, "test", "--rerun-each", "2", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 15_000, env: { TMPDIR: parent, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  });
  expect(result).toMatchObject({ ok: true });
  expect(result.stderr).toContain("2 pass");
  expect(readdirSync(parent)).toEqual([]);
});

test("concurrent runs on one machine share the gate's mail ports lock: it is in the temp dir they started with, not in either's own tree", async () => {
  const parent = tempDir(); // the temp dir both inner runs start with
  const fixture = join(tempDir(), "lock.test.ts");
  writeFileSync(fixture, `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import { PORTS_LOCK } from ${JSON.stringify(join(import.meta.dir, "app", "plugins-gate-p5-hosts-fixture.ts"))};
test("names its lock", () => { writeFileSync(process.env.HOUSEHOLD_QA_LOCK_OUT!, PORTS_LOCK); });`);
  const outs = [join(tempDir(), "a"), join(tempDir(), "b")];
  const runs = await Promise.all(outs.map((out) => runCommand([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
    timeoutMs: 30_000, env: { TMPDIR: parent, HOUSEHOLD_QA_LOCK_OUT: out, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
  })));
  for (const run of runs) expect(run).toMatchObject({ ok: true });
  expect(outs.map((out) => readFileSync(out, "utf8"))).toEqual(outs.map(() => join(parent, "household-gate-mail-ports.lock")));
}, 60_000);

for (const signal of ["SIGTERM", "SIGALRM"] as const) {
  test(`a run stopped by ${signal} (a job cancelled, a timeout) removes its tree before it exits`, async () => {
    const parent = tempDir();
    const ready = join(tempDir(), "ready");
    const fixture = join(tempDir(), "locked.test.ts");
    writeFileSync(fixture, lockedFixture(ready));
    const run = Bun.spawn([process.execPath, "test", "--preload", join(import.meta.dir, "helpers.ts"), fixture], {
      env: { ...process.env, TMPDIR: parent, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    try {
      await waitFor(() => existsSync(ready), 15_000);
      expect(readdirSync(parent)).toHaveLength(1);
      run.kill(signal);
      expect(await run.exited).toBe(128 + constants.signals[signal]);
      expect(readdirSync(parent)).toEqual([]);
    } finally { run.kill("SIGKILL"); }
  });
}
