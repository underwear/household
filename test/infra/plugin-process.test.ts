import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { RUN_PATH, runArgv, runEnvironment, runScript, runsDir, runsRoot, sweepRuns, type RunOutcome, type RunSpec } from "../../src/infra/plugin-process";
import { tempDir, waitFor } from "../helpers";

/*
 * One run of a plugin's program, the IO (p5-design.md §3.8, M9, D-73): its folder and file, argv and environment, the
 * locale, its bounds and its kills. These rows run wherever the suite runs, Linux CI included (D-73's argv and locale
 * rows): they need only python3 on the PATH.
 */

const PYTHON = Bun.which("python3");
const run = (spec: Partial<RunSpec> & { script: string }): Promise<RunOutcome> => {
  const root = spec.root ?? runsDir(join(tempDir(), "plugins"));
  return runScript({ python: PYTHON!, root, plugin: "runner", stdin: "{}", deadline: Date.now() + 20_000, maxStdout: 1024 * 1024, signal: new AbortController().signal, ...spec });
};
const text = (outcome: RunOutcome) => (outcome.ended === "exited" ? new TextDecoder().decode(outcome.stdout) : `(${outcome.ended})`);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.if(!!PYTHON)("a run of a plugin's program", () => {
  test("argv is the interpreter, -I -X utf8 and the script's path in an empty run folder, which is its working folder, HOME and TMPDIR; the environment has PATH, HOME and TMPDIR only; the folder is gone after", async () => {
    const root = runsDir(join(tempDir(), "plugins"));
    const script = [
      "import json, os, sys",
      "print(json.dumps({'argv': sys.argv, 'executable': sys.executable, 'env': dict(os.environ), 'cwd': os.getcwd(), 'files': sorted(os.listdir('.')), 'isolated': sys.flags.isolated, 'utf8': sys.flags.utf8_mode, 'path0': sys.path[0]}))",
    ].join("\n");
    // Nothing of this process's environment reaches it, whatever it holds.
    process.env.HOUSEHOLD_P5_8_LEAK = "a-value-that-must-not-reach-the-script";
    let outcome: RunOutcome;
    try { outcome = await run({ root, script }); } finally { delete process.env.HOUSEHOLD_P5_8_LEAK; }
    expect(outcome.ended).toBe("exited");
    const seen = JSON.parse(text(outcome)) as { argv: string[]; env: Record<string, string>; cwd: string; files: string[]; isolated: number; utf8: number; path0: string };
    // The run folder as Household named it (macOS reports the working folder under /private: the same folder).
    const folder = seen.env.HOME!;
    expect(folder.startsWith(join(root, "runner") + "/")).toBe(true);
    expect([folder, `/private${folder}`]).toContain(seen.cwd);
    expect(folder.split("/").at(-1)).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.argv).toEqual([join(folder, "script.py")]);
    expect(seen.files).toEqual(["script.py"]);
    expect([seen.isolated, seen.utf8]).toEqual([1, 1]);
    // Isolated: the script's own folder is not on the import path.
    expect([folder, seen.cwd]).not.toContain(seen.path0);
    // Exactly these three. What Python adds itself to what it reads: LC_CTYPE when it coerces the C locale to UTF-8
    // (PEP 538), and macOS's __CF_USER_TEXT_ENCODING; nothing of ours.
    expect(["C.UTF-8", "UTF-8", undefined]).toContain(seen.env.LC_CTYPE);
    const env = Object.fromEntries(Object.entries(seen.env).filter(([name]) => name !== "__CF_USER_TEXT_ENCODING" && name !== "LC_CTYPE"));
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "TMPDIR"]);
    expect(env.HOME).toBe(folder);
    expect(env.TMPDIR).toBe(folder);
    expect(env.PATH).toBe(`${PYTHON!.slice(0, PYTHON!.lastIndexOf("/"))}:${RUN_PATH}`);
    expect(readdirSync(join(root, "runner"))).toEqual([]);
    // What it is started with, exactly.
    expect(runEnvironment("/opt/py/bin/python3", "/runs/x")).toEqual({ PATH: `/opt/py/bin:${RUN_PATH}`, HOME: "/runs/x", TMPDIR: "/runs/x" });
    expect(runArgv("/opt/py/bin/python3", "/runs/x")).toEqual(["/opt/py/bin/python3", "-I", "-X", "utf8", "/runs/x/script.py"]);
  });

  test("argv carries no script text: a 300 KiB script runs", async () => {
    const script = `# ${"x".repeat(300 * 1024)}\nimport sys\nprint(len(sys.argv), len(open(sys.argv[0]).read()))\n`;
    const outcome = await run({ script });
    expect(text(outcome).trim()).toBe(`1 ${script.length}`);
  });

  test("non-ASCII input and output round-trip with no locale at all (-X utf8)", async () => {
    const script = "import sys, json, locale\ndata = json.loads(sys.stdin.read())\nprint(json.dumps({'echo': data['text'], 'encoding': sys.stdout.encoding, 'preferred': locale.getpreferredencoding(False)}, ensure_ascii=False))\n";
    const words = "Привет, 世界 — ünïcödé 🎉";
    const outcome = await run({ script, stdin: JSON.stringify({ text: words }) });
    const seen = JSON.parse(text(outcome)) as { echo: string; encoding: string; preferred: string };
    expect(seen.echo).toBe(words);
    expect(seen.encoding.toLowerCase().replace("-", "")).toBe("utf8");
    expect(seen.preferred.toLowerCase().replace("-", "")).toBe("utf8");
  });

  test("a non-zero exit is an exit; its standard error is counted, never returned", async () => {
    const outcome = await run({ script: "import sys\nsys.stderr.write('password=hunter2-secret\\n')\nprint('out')\nsys.exit(3)\n" });
    expect(outcome).toEqual({ ended: "exited", code: 3, stdout: new TextEncoder().encode("out\n"), stderrBytes: "password=hunter2-secret\n".length });
  });

  test("a sleeping script is killed at its deadline and at its signal, and has exited when the run returns", async () => {
    for (const how of ["timeout", "signal"] as const) {
      const pidFile = join(tempDir(), "pid");
      const script = "import sys, json, os, time\nopen(json.loads(sys.stdin.read())['pid'], 'w').write(str(os.getpid()))\ntime.sleep(60)\n";
      const controller = new AbortController();
      const started = Date.now();
      let exited: Promise<unknown> | undefined;
      const outcome = run({ script, stdin: JSON.stringify({ pid: pidFile }), deadline: Date.now() + (how === "timeout" ? 1500 : 20_000), signal: controller.signal, started: (promise) => { exited = promise; } });
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 10_000);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      if (how === "signal") controller.abort();
      expect(await outcome).toMatchObject({ ended: "stopped", why: how });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(exited).toBeDefined();
      expect(alive(pid)).toBe(false);
    }
  });

  test("a child of its own holding its output open: the run ends at its deadline or its signal, a stop, never waiting on", async () => {
    // The script's child keeps its standard output open and lives on: its author's (p5-design.md §3.8), not waited for.
    const script = "import os, sys, time\nif os.fork() == 0:\n    time.sleep(5)\n    os._exit(0)\nprint('parent done')\n";
    let started = Date.now();
    expect(await run({ script, deadline: Date.now() + 1000 })).toMatchObject({ ended: "stopped", why: "timeout" });
    expect(Date.now() - started).toBeLessThan(4000);
    const controller = new AbortController();
    started = Date.now();
    setTimeout(() => controller.abort(), 300);
    expect(await run({ script, signal: controller.signal })).toMatchObject({ ended: "stopped", why: "signal" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("4 MiB of standard error, then exit 0: read to its end, counted whole, an exit at once (Linux's pipe holds 64 KiB)", async () => {
    const started = Date.now();
    const outcome = await run({ script: "import sys\nsys.stderr.write('e' * (4 * 1024 * 1024))\nsys.stderr.flush()\nprint('result')\n", deadline: Date.now() + 10_000 });
    expect(outcome).toEqual({ ended: "exited", code: 0, stdout: new TextEncoder().encode("result\n"), stderrBytes: 4 * 1024 * 1024 });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a relative runs' folder: made absolute once, so the script's path holds from inside its run folder", async () => {
    const root = relative(process.cwd(), runsDir(join(tempDir(), "plugins")));
    expect(root.startsWith("/")).toBe(false);
    const outcome = await run({ root, script: "import os, sys\nprint(os.path.isabs(sys.argv[0]), os.environ['HOME'] == os.environ['TMPDIR'], os.path.isabs(os.environ['HOME']))\n" });
    expect(text(outcome).trim()).toBe("True True True");
    expect(readdirSync(join(resolve(root), "runner"))).toEqual([]);
    expect(runsRoot(root)).toBe(resolve(root));
  });

  test("never started: its signal aborted or its deadline passed before the spawn, or no interpreter; nothing is told started", async () => {
    let told = 0;
    const controller = new AbortController();
    controller.abort();
    expect(await run({ script: "print(1)\n", signal: controller.signal, started: () => { told++; } })).toMatchObject({ ended: "unstarted", why: "signal" });
    expect(await run({ script: "print(1)\n", deadline: Date.now() - 1, started: () => { told++; } })).toMatchObject({ ended: "unstarted", why: "timeout" });
    expect(await run({ script: "print(1)\n", python: "/nonexistent/python3", started: () => { told++; } })).toMatchObject({ ended: "unstarted", why: "failed", reason: "python3 could not be started" });
    expect(told).toBe(0);
    expect((await run({ script: "print(1)\n", started: () => { told++; } })).ended).toBe("exited");
    expect(told).toBe(1);
  });

  // Root removes a folder whatever its mode: nothing to see there.
  test.skipIf(process.getuid?.() === 0)("a run folder that can't be removed (its script took its write access away) is said: leftover", async () => {
    const root = runsDir(join(tempDir(), "plugins"));
    try {
      const outcome = await run({ root, script: "import os\nos.chmod('.', 0o500)\nprint('done')\n" });
      expect(outcome).toMatchObject({ ended: "exited", code: 0, leftover: true });
      // The next start's sweep can't remove it either: it says so (false), never throws.
      expect(sweepRuns(root)).toBe(false);
    } finally {
      for (const name of existsSync(join(root, "runner")) ? readdirSync(join(root, "runner")) : []) chmodSync(join(root, "runner", name), 0o700);
    }
    expect(sweepRuns(root)).toBe(true);
    expect(existsSync(root)).toBe(false);
  });

  test("output past its cap: killed, a stop", async () => {
    const outcome = await run({ script: "import sys\nsys.stdout.write('x' * (4 * 1024 * 1024))\nsys.stdout.flush()\nimport time\ntime.sleep(30)\n", maxStdout: 1024 * 1024 });
    expect(outcome).toMatchObject({ ended: "stopped", why: "output" });
  });

  test("a link where a run's folders go is never followed: replaced by a folder of its own", async () => {
    const plugins = join(tempDir(), "plugins");
    const root = runsDir(plugins);
    const elsewhere = tempDir();
    mkdirSync(root, { recursive: true });
    symlinkSync(elsewhere, join(root, "runner"));
    const outcome = await run({ root, script: "import os\nprint(os.getcwd())\n" });
    expect(outcome.ended).toBe("exited");
    expect(readdirSync(elsewhere)).toEqual([]);
    // And a link in place of the runs' folder itself.
    const plugins2 = join(tempDir(), "plugins");
    mkdirSync(plugins2, { recursive: true });
    symlinkSync(elsewhere, runsDir(plugins2));
    expect((await run({ root: runsDir(plugins2), script: "print(1)\n" })).ended).toBe("exited");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("the runs' folder swept: what a killed daemon left is gone", () => {
    const root = runsDir(join(tempDir(), "plugins"));
    mkdirSync(join(root, "runner", "0123"), { recursive: true });
    writeFileSync(join(root, "runner", "0123", "script.py"), "print(1)\n");
    expect(sweepRuns(root)).toBe(true);
    expect(existsSync(root)).toBe(false);
    expect(sweepRuns(root)).toBe(true);
  });
});
