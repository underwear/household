import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { RELEASE_BUILD_ENV, releaseBuildArgv } from "../../scripts/release-build-flags";
import type { StatusReport } from "../../src/app/daemon";
import { importHousehold } from "../../src/app/import";
import { pluginsDir } from "../../src/app/plugin-host";
import { bundledFiles } from "../../src/app/plugins";
import { RUN_PATH } from "../../src/infra/plugin-process";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { callControl } from "../../src/infra/control-socket";
import { runCommand } from "../../src/infra/process";
import { tempDir, waitFor } from "../helpers";
import { mailbox } from "../plugins/mail-servers";
import { FIXTURE } from "./household-fixture";
import { bundledBut, exported, localPlugin, thisMinor } from "./plugins-gate-fixture";
import { A, W1 } from "./plugins-gate-p5-fixture";
import { digestsIn, gateCertificates, hostsGate, mailUpgradeGate, PASSWORD, quietInboxes, runner, USERNAME, V0251_OLD, V0251_SEED, type HostsGate, type Ran, type Spawned } from "./plugins-gate-p5-hosts-fixture";

/*
 * The step-5 gate, its hosts part (p5-design.md §9, P5.12c: `ctx.process` of P5.8, and plugin Mail of P5.9a, which
 * reads the mailboxes owners set up as inboxes, IMAP and POP3), each row against the real daemon on the gate's seed
 * (plugins-gate-p5-hosts-fixture.ts, on P5.12a's): plugin Mail and plugin Inboxes as Household ships them, mailboxes on
 * local fake IMAP and POP3 servers, fixture plugins with programs the registry gives the grant `process`, run by a bot's
 * tool call. The mailbox adoption and downgrade rows run over the database v0.25.1's own daemon left. Rows of P5.12a
 * (turns) and P5.12b (inboxes, previews, Telegram) are theirs.
 *
 * As decided after the design (p5-design.md, its decisions at the end): P5.9 is narrowed to Mail's mailbox inbox sources
 * (the Mail connector stays Household's own: no Mail tool, execute or approval row here), the grant `process` stays
 * refused for every local plugin, `--override` included (C4 reversed), and P5.11 (volumes) is dropped.
 *
 *   §9 row                                   test(s)
 *   (prerequisites)                          "Prerequisites: …" (python3 and openssl; required where CI runs it)
 *   Registry grants: process before P5.9     "Registry grants (M2, D17): process …" (refused for every local plugin,
 *                                            --override of Mail included, at add and at load: the decision's)
 *   Process (M9, n7): manifest and scan      "Process (M9, n7), the manifest: …"
 *   Process: ownership                       "Process (M9, n7), whose destination: …"
 *   Process: environment, argv, locale       "Process (M9, n7), the child: …" (PATH, HOME, TMPDIR, and Household's own
 *                                            SSL_CERT_FILE/SSL_CERT_DIR as decided for P5.9a; a 300 KiB script; the
 *                                            locale's guard is the exact argv: with no LANG, Python would take UTF-8 itself)
 *   Process: kills, output cap, stderr       "Process (M9, n7), bounds and kills: …"
 *   Process: budgets (17th waits)            "Process (M9, n7), budgets: …"
 *   Process: a Mail tool call during 4 polls "Process (M9, n7), four mailbox checks at once: …" (the Mail connector is
 *                                            Household's own, so: another program runs while four checks hold Mail's)
 *   Process: run folders after a kill        "Process (M9, n7), leftovers: …"
 *   Process: no python3                      "Process (M9, n7), no python3: …"
 *   Process: rebinding onto the relay port   "Process (M9, n7), a mail server's name rebinding: …"
 *   Mail: its call's own inbox (P5.9a)       "Mail (P5.9a), the inbox its check reads: …" (IMAP and POP3; Test connection)
 *   Each off under load: mail                "Each off under load (mail): …" (a check in flight; the connector's
 *                                            execute is Household's own)
 *   Mail off, then on (§4.4 "Off")           "Mail off, then on, and across a restart: …" (its cursor, its journal, the
 *   + Restart, then re-enable (mail)         due tick; the previous run's ctx dead)
 *   Zero plugins, Restore with no plugins    "Zero plugins and Restore with no plugins (mail): …" (the shared parts of
 *                                            those rows are P5.12a's and P5.12b's)
 *   Consumer's view (M8): IMAP password      "Consumer's view (M8): …"
 *   Mail inherited (`since`, P5.9a M2)       "Mail inherited from v0.25: …"
 *   Release build (mail's embedded script)   "Release build: …" (test/fixtures/plugin-release/hosts.ts)
 *   Adoption, Downgrade (mailboxes)          "Adoption and Downgrade (mailboxes, from v0.25.1): …" (its seed's ports held under a
 *                                            lock across processes: plugins-gate-p5-hosts-fixture.ts `PORTS_LOCK`)
 *   Mail: POP3 past one batch                "Mail (P5.9a), POP3 past one batch: …"
 *   Linux container                          this file runs in CI's ubuntu job too (bun test, every row)
 *
 * Snapshots (§9): rows compare what they change: household.yaml's inboxes, the inbox views and their kept states, the
 * journal and its search, the inbox messages, each plugin's ledger of programs, every program started (argv,
 * environment, input, its connect tuple, its exit), every wait for a slot, what the mail servers were sent, the live
 * children, and the event log.
 */

const PYTHON = Bun.which("python3");
const OPENSSL = Bun.which("openssl");
/** Rows that start programs or mail servers need python3 and openssl. */
const RUNS = !!PYTHON && !!OPENSSL;
const closers: (() => unknown)[] = [];
const running: { stop(): Promise<void> }[] = [];
// Every daemon a row started and did not stop itself, then every server, spy and program it made, stopped after it.
afterEach(async () => {
  const failures: unknown[] = [];
  for (const daemon of running.splice(0)) await daemon.stop().catch((error: unknown) => { failures.push(error); });
  for (const close of closers.splice(0).reverse()) { try { await close(); } catch (error) { failures.push(error); } }
  if (failures.length > 0) throw new AggregateError(failures, "a daemon, server or program the row started could not be stopped");
});
const kept = <T extends { stop(): Promise<void> }>(daemon: T): T => { running.push(daemon); return daemon; };
const stopped = async (daemon: { stop(): Promise<void> }) => {
  const index = running.indexOf(daemon);
  if (index >= 0) running.splice(index, 1);
  await daemon.stop();
};
const gate = async () => { const g = await hostsGate(); closers.push(() => g.close()); return g; };

const REFUSED = "it asks for the grant process, which Household doesn't open to other plugins yet";
const NOT_READING = "a program reaches an inbox's address only while it reads that inbox (its kind's poll or test)";
/** What a mailbox inbox says while Mail can run no program (python3 missing). */
const NO_PYTHON_WORDS = "Not checked: plugin Mail can't read it, because python3 is not installed on this computer. Install python3 where Household runs; the next check finds it";
const UNAVAILABLE = "This inbox's source (imap) is unavailable now: its settings and events are kept";
const OFF_WORDS = "not checked: it needs plugin Mail, which is off (Settings → Plugins, or `house plugin enable mail`); its settings and events are kept";
const INHERITED = "Household's own Mail can't start while a local plugin named mail from an older Household is installed: remove it (`house plugin remove mail`)";
/** A python script's text that echoes its input. */
const ECHO = "import sys, json\nprint(json.dumps(json.loads(sys.stdin.read()), ensure_ascii=False))\n";
/**
 * One that writes its pid where its input says (and `err` to its standard error), then runs until the file `until` is
 * there (forever without one).
 */
const SLEEPER = "import json, os, sys, time\ndata = json.loads(sys.stdin.read())['input']\nsys.stderr.write(data.get('err', '')); sys.stderr.flush()\nopen(data['pid'], 'w').write(str(os.getpid()))\nwhile not (data.get('until') and os.path.exists(data['until'])): time.sleep(0.05)\nprint('{}')\n";
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = async (file: string) => { await waitFor(() => existsSync(file) && readFileSync(file, "utf8").length > 0, 30_000); return Number(readFileSync(file, "utf8")); };
/** What `promise` gives, or the words it throws. */
const settle = async (promise: Promise<unknown>) => { try { return await promise; } catch (error) { return (error as Error).message; } };
const errorOf = (answer: unknown) => (answer as { error?: string }).error;
/** The answer of a "Check now", as the owner reads it (its error, when it failed). */
const checkError = (answer: { status: number; body: unknown }) => (answer.body as { status?: { error?: string }; error?: string }).status?.error ?? (answer.body as { error?: string }).error;
/** A check that went through: its status and no error. */
const fine = (answer: { status: number; body: unknown }) => [answer.status, checkError(answer)];
/** The program a spawn started had `words` in its input. */
const spawnWith = async (spawns: Spawned[], words: string) => { for (const each of spawns) if ((await each.stdin).includes(words)) return each; return undefined; };
/** The child's end, within a watchdog: its exit code and the signal that ended it. */
const ended = async (spawned: Spawned, ms = 30_000) => {
  const child = spawned.child!;
  await Promise.race([child.exited, Bun.sleep(ms)]);
  return { exitCode: child.exitCode, signal: child.signalCode };
};
/** W1's inboxes as household.yaml has them now. */
const writtenInboxes = (g: HostsGate) => JSON.stringify(parseDocument(readFileSync(g.paths.configFile, "utf8")).getIn(["houses", W1, "inboxes"]));
/** A local plugin's folder put in the state dir as `house plugin add` leaves it, with its record (an older Household's: `engines`). */
function installed(g: HostsGate, id: string, household: Record<string, unknown>, files: Record<string, string>, options: { override?: boolean; engines?: string } = {}) {
  const folder = join(pluginsDir(g.paths.stateDir), id);
  const manifest = { name: `household-plugin-${id}`, version: "0.1.0", type: "module", engines: { household: options.engines ?? thisMinor() }, household: { id, label: `Local ${id}`, description: "Local.", entry: { daemon: "./daemon.ts" }, grants: [], ...household } };
  for (const [path, words] of Object.entries({ "package.json": JSON.stringify(manifest), "daemon.ts": "export const activate = () => undefined;\n", ...files })) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), words);
  }
  g.read((store) => store.plugins.put({ id, version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: options.override === true, addedAt: 1 }));
}
/** The owner adds the local plugin in `folder` (`house plugin add`, over the control socket): its preview's refusal, or "previewed". */
async function added(g: HostsGate, folder: string, override = false): Promise<string> {
  const preview = (await g.api("POST", "/api/plugins", { folder, ...(override ? { override: true } : {}) }))!;
  return preview.status === 200 ? "previewed" : (preview.body as { error: string }).error;
}
/** A run's answer, its output read as JSON (or the refusal). */
const echoed = (answer: Ran | { error: string }) => ("error" in answer ? answer : { code: answer.code, out: JSON.parse(answer.stdout) as unknown });
/**
 * A timer observer: the delay each slot wait asks for its give-up (`Slots.take`'s timer, its callback `giveUp`), from now
 * until `restore`; every timer still made as asked.
 */
function observeGiveUps() {
  const delays: number[] = [];
  const timeout = globalThis.setTimeout;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: unknown, ms?: number, ...rest: unknown[]) => {
    if (typeof callback === "function" && callback.name === "giveUp") delays.push(ms ?? 0);
    return (timeout as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>)(callback, ms, ...rest);
  }) as unknown as typeof setTimeout);
  return { delays, restore: () => spy.mockRestore() };
}
/** A message as a fake mail server holds it. */
const mail = (subject: string, body = `about ${subject}`) => `Subject: ${subject}\r\nFrom: sender@example.com\r\n\r\n${body}`;

test("Prerequisites: python3 and openssl, which the gate's programs and mail servers need, are installed where CI runs it", () => {
  // Elsewhere a row that needs them skips; on CI (the Linux container row) their absence fails the job.
  if (process.env.CI) expect({ python3: !!PYTHON, openssl: !!OPENSSL }).toEqual({ python3: true, openssl: true });
});

test("Registry grants (M2, D17): process stays the registry's: a local plugin asking for it is refused at add and at load, and so is a local --override of Mail; once the copy is removed, Household's own Mail is on with the grant in the owner's words", async () => {
  const g = await gate();
  const asking = { grants: ["process"], processes: [{ id: "driver", run: "python3", script: "./driver.py" }] };
  // At load: a local plugin and a local copy of Mail added with --override, both asking for it, installed before the start.
  installed(g, "squat", asking, { "driver.py": ECHO });
  installed(g, "mail", { ...asking, label: "My Mail", grants: ["process", "inbox-source"], provides: { inboxSources: ["imap", "pop3"] } }, { "driver.py": ECHO }, { override: true });
  const daemon = kept(await g.started());
  expect(await g.stateOf("squat")).toBe(`failed: ${REFUSED}`);
  const mail = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string; source: string; override?: boolean }[] }).plugins).find((each) => each.id === "mail");
  expect(mail).toMatchObject({ state: "failed", reason: REFUSED, source: "local", override: true });
  // At add: another, and Mail's id with --override, refused before anything is kept.
  expect(await added(g, localPlugin("other", "export const activate = () => undefined;\n", asking, { "driver.py": ECHO }))).toBe(REFUSED);
  expect(await added(g, localPlugin("mail", "export const activate = () => undefined;\n", { ...asking, grants: ["process", "inbox-source"], provides: { inboxSources: ["imap", "pop3"] } }, { "driver.py": ECHO }), true)).toBe(REFUSED);
  await stopped(daemon);
  // The copy removed: Household's own Mail, its grant in the owner's words (degraded where python3 is missing).
  g.read((store) => store.plugins.markRemoved("mail", 2));
  kept(await g.start());
  const own = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; source: string; grants: { grant: string; words: string }[] }[] }).plugins).find((each) => each.id === "mail")!;
  expect([own.state, own.source]).toEqual([PYTHON ? "active" : "degraded", "bundled"]);
  expect(own.grants).toContainEqual({ grant: "process", words: "runs these programs as you, with your files: python3 inbox-mail.py" });
  expect(g.spawns).toEqual([]);
}, 60_000);

test("Process (M9, n7), the manifest: a fifth program, a .py it does not declare or one it imports, a script over 512 KiB are refused (at add, and at load); a run in activate is refused, nothing started", async () => {
  const g = await gate();
  const inActivate: string[] = [];
  const fiver = runner("fiver", { a: ECHO, b: ECHO, c: ECHO, d: ECHO, e: ECHO });
  const big = runner("big", { huge: `# ${"x".repeat(512 * 1024)}\n${ECHO}` });
  const eager = runner("eager", { driver: ECHO }, { activating: (ctx) => { void ctx.process!.run("driver", { stdin: {} }).catch((error: Error) => inActivate.push(error.message)); } });
  // At load: local plugins holding a .py they do not declare, and one importing it.
  installed(g, "stray", {}, { "stray.py": ECHO });
  installed(g, "importer", {}, { "daemon.ts": 'import "./helper.py";\nexport const activate = () => undefined;\n', "helper.py": ECHO });
  kept(await g.started({ runners: [fiver, big, eager] }));
  expect(await g.stateOf("fiver")).toBe("failed: its manifest: household.processes: at most 4 programs");
  expect(await g.stateOf("big")).toBe("failed: its program huge's script is larger than 512 KiB");
  expect(await g.stateOf("stray")).toBe("failed: stray.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)");
  expect(await g.stateOf("importer")).toContain('"./helper.py": a script (.py) is run by Household for the plugin (ctx.process), never imported');
  await waitFor(() => inActivate.length === 1, 10_000);
  expect(inActivate).toEqual(["a program runs for a call, a timer or a route, never as the plugin is turned on (activate)"]);
  expect([await g.stateOf("eager"), await g.ledger("eager"), g.spawns.length]).toEqual([PYTHON ? "active" : "degraded: python3 is not installed on this computer", { runs: 0, stopped: 0, refused: 0, stderrBytes: 0, leftovers: 0 }, 0]);
  // At add: an undeclared .py, an import of one, a declared script over 512 KiB.
  const daemon = "export const activate = () => undefined;\n";
  expect(await added(g, localPlugin("strayer", daemon, {}, { "helper.py": ECHO }))).toBe("refused: helper.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)");
  expect(await added(g, localPlugin("importer", 'import "./helper.py";\nexport const activate = () => undefined;\n', {}, { "helper.py": ECHO }))).toContain("a script (.py) is run by Household for the plugin (ctx.process), never imported");
  expect(await added(g, localPlugin("huge", daemon, { processes: [{ id: "huge", run: "python3", script: "./huge.py" }] }, { "huge.py": `# ${"x".repeat(512 * 1024)}\n` }))).toBe("refused: huge.py: 524291 bytes: a script is at most 512 KiB");
}, 60_000);

test.if(RUNS)("Process (M9, n7), whose destination: a run naming another plugin's connection, an inbox by its name, or the inbox outside an inbox's check is refused before anything starts", async () => {
  const g = await gate();
  const server = await g.mailServer();
  const fixture = runner("runner", { driver: ECHO });
  kept(await g.started({ runners: [fixture] }));
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  for (const [resource, words] of [
    [`connector:google/${W1}/google-fixture`, "the destination google connection work/google-fixture is not one of plugin Fixture runner's"],
    [`inbox:${W1}/mailbox`, "a program reaches an inbox only as the one its call reads (inbox), never by its name"],
    ["inbox", NOT_READING],
    [`127.0.0.1:${server.port}`, "a destination must name its resource"],
  ] as const) expect([resource, errorOf(await g.run("runner", { program: "driver", stdin: {}, destinations: [{ resource }] }))]).toEqual([resource, expect.stringContaining(words)]);
  // Nothing started: no run counted, nothing reached the mailbox.
  expect(await g.ledger("runner")).toEqual({ runs: 0, stopped: 0, refused: 4, stderrBytes: 0, leftovers: 0 });
  expect(server.connections()).toBe(0);
  // Mail's own program, outside any check of an inbox (a call of no inbox): refused alike, nothing started.
  expect(await settle(g.hooks.mail!.process!.run("inbox", { stdin: {}, destinations: [{ resource: "inbox" }] }))).toBe(NOT_READING);
  expect([(await g.ledger())!.runs, g.spawns.length]).toEqual([0, 0]);
}, 60_000);

test.if(RUNS)("Process (M9, n7), the child: its environment is PATH, HOME and TMPDIR (and Household's own certificate paths), HOME its empty run folder, removed after; argv holds no script text, a 300 KiB script runs; non-ASCII in and out with no locale", async () => {
  const g = await gate();
  const script = [
    `# ${"x".repeat(300 * 1024)}`,
    "import json, os, sys",
    "data = json.loads(sys.stdin.read())",
    "home = os.environ.get('HOME', '')",
    "print(json.dumps({'argv': sys.argv, 'orig': getattr(sys, 'orig_argv', None), 'env': dict(os.environ), 'cwd': os.getcwd(), 'files': sorted(os.listdir(home)), 'isolated': sys.flags.isolated, 'utf8': sys.flags.utf8_mode, 'size': len(open(sys.argv[0], encoding='utf-8').read()), 'input': data['input'], 'connect': data['household']['connect'], 'encoding': sys.stdout.encoding}, ensure_ascii=False))",
    "",
  ].join("\n");
  const fixture = runner("runner", { env: script });
  // Something of the daemon's own environment a run must never get.
  process.env.HOUSEHOLD_GATE_LEAK = "a-value-that-must-not-reach-a-program";
  try {
    kept(await g.started({ runners: [fixture], plugins: { certificates: { SSL_CERT_FILE: "/etc/ssl/gate.pem" } } }));
    const words = "Μνήμη — ünïcødé, 家, 🏠";
    const ran = await g.run("runner", { program: "env", stdin: { text: words } }) as Ran;
    expect(ran.code).toBe(0);
    const seen = JSON.parse(ran.stdout) as { argv: string[]; orig: string[] | null; env: Record<string, string>; cwd: string; files: string[]; isolated: number; utf8: number; size: number; input: { text: string }; connect: unknown[]; encoding: string };
    const folder = seen.env.HOME!;
    expect(folder.startsWith(join(pluginsDir(g.paths.stateDir), ".run", "runner") + "/")).toBe(true);
    expect([folder, `/private${folder}`]).toContain(seen.cwd);
    expect(seen.files).toEqual(["script.py"]);
    expect(seen.argv).toEqual([join(folder, "script.py")]);
    if (seen.orig) expect(seen.orig.slice(1)).toEqual(["-I", "-X", "utf8", join(folder, "script.py")]);
    expect([seen.isolated, seen.utf8, seen.size, seen.encoding.toLowerCase()]).toEqual([1, 1, script.length, "utf-8"]);
    // Exactly these (what Python adds itself to what it reads apart: PEP 538's LC_CTYPE, macOS's __CF_USER_TEXT_ENCODING).
    const env = Object.fromEntries(Object.entries(seen.env).filter(([name]) => name !== "__CF_USER_TEXT_ENCODING" && name !== "LC_CTYPE"));
    expect(env).toEqual({ PATH: `${dirname(PYTHON!)}:${RUN_PATH}`, HOME: folder, TMPDIR: folder, SSL_CERT_FILE: "/etc/ssl/gate.pem" });
    expect([seen.input.text, seen.connect]).toEqual([words, []]);
    // As Household started it: argv the interpreter, its flags and the script's path (no script text), that environment.
    expect(g.spawns.map(({ argv, env }) => ({ argv, env }))).toEqual([{ argv: [PYTHON!, "-I", "-X", "utf8", join(folder, "script.py")], env }]);
    // Its folder is gone once it has exited.
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(join(pluginsDir(g.paths.stateDir), ".run", "runner"))).toEqual([]);
  } finally { delete process.env.HOUSEHOLD_GATE_LEAK; }
}, 60_000);

test.if(RUNS)("Process (M9, n7), bounds and kills: a program past its output cap is killed (observed) and refused; a sleeping one is killed at its timeout, at disable and at Household's stop, no direct child left; its error output, marked or not, is never logged, answered or put in a refusal", async () => {
  const g = await gate();
  const canary = `stderr-canary-${crypto.randomUUID()}`;
  const loud = "import json, os, sys, time\ndata = json.loads(sys.stdin.read())['input']\nopen(data['pid'], 'w').write(str(os.getpid()))\nsys.stdout.write('x' * (1024 * 1024)); sys.stdout.flush()\nwhile True: time.sleep(0.05)\n";
  const fixture = runner("runner", {
    sleeper: SLEEPER, loud,
    noisy: `import sys\nsys.stderr.write('the password is ${PASSWORD}; ${canary}\\n')\nprint('{}')\n`,
    failing: `import sys\nsys.stderr.write('${canary} went wrong\\n')\nprint('{"ok": false}')\nsys.exit(3)\n`,
  }, { concurrency: { sleeper: 4 }, activating: (ctx) => { ctx.secrets.mark("gate-password", PASSWORD); } });
  const daemon = kept(await g.started({ runners: [fixture] }));
  const dir = tempDir();
  // Its output past its cap: refused, and the child itself killed then (it would run on, writing nothing more).
  // Its deadline far off (180 s): only the cap can stop it before the watchdog (45 s, generous for a loaded machine).
  const refusedLoud = await Promise.race([
    g.run("runner", { program: "loud", stdin: { pid: join(dir, "loud") }, maxStdout: 1024, timeoutMs: 180_000 }).catch((error: unknown) => ({ error: String(error) })),
    Bun.sleep(45_000).then(() => ({ error: "the program past its cap was not stopped within 45 s" })),
  ]);
  expect(errorOf(refusedLoud)).toContain("its program loud wrote more than 1024 bytes of output, and was stopped");
  const loudChild = (await spawnWith(g.spawns, join(dir, "loud")))!;
  expect(await ended(loudChild)).toEqual({ exitCode: null, signal: "SIGKILL" });
  expect(alive(await pidIn(join(dir, "loud")))).toBe(false);
  // Its timeout (with error output of its own on the way).
  const timed = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "timeout"), err: canary }, timeoutMs: 5_000 }).catch((error: unknown) => ({ error: String(error) }));
  const first = await pidIn(join(dir, "timeout"));
  const timedOut = await timed;
  expect(errorOf(timedOut)).toContain("its program sleeper did not finish within 5 s, and was stopped");
  expect(alive(first)).toBe(false);
  // Its error output: counted, never answered (exit 0 or not) nor in a refusal.
  expect(await g.run("runner", { program: "noisy", stdin: {} })).toEqual({ code: 0, stdout: "{}\n" });
  expect(await g.run("runner", { program: "failing", stdin: {} })).toEqual({ code: 3, stdout: '{"ok": false}\n' });
  expect((await g.ledger("runner"))!.stderrBytes).toBe(Buffer.byteLength(canary) + Buffer.byteLength(`the password is ${PASSWORD}; ${canary}\n`) + Buffer.byteLength(`${canary} went wrong\n`));
  expect(JSON.stringify([refusedLoud, timedOut]).includes(canary)).toBe(false);
  // At disable: the call parked in it ends, its child killed and awaited.
  const parked = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "disable") } }).catch((error: unknown) => ({ error: String(error) }));
  const second = await pidIn(join(dir, "disable"));
  expect((await g.api("POST", "/api/plugins/runner/disable", {}))!.status).toBe(200);
  await waitFor(() => !alive(second), 30_000);
  expect(errorOf(await parked)).toBeDefined();
  expect((await g.api("POST", "/api/plugins/runner/enable", {}))!.status).toBe(200);
  // At Household's stop: killed and awaited before the stop returns.
  const left = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "stop") } }).catch((error: unknown) => ({ error: String(error) }));
  const third = await pidIn(join(dir, "stop"));
  await stopped(daemon);
  expect(alive(third)).toBe(false);
  await settle(left);
  // Every child it started has ended; neither the password nor the unmarked canary in any line Household wrote.
  expect(g.spawns.every((each) => each.child!.exitCode !== null || each.child!.signalCode !== null)).toBe(true);
  const log = [...g.lines, ...(existsSync(g.paths.eventLog) ? [readFileSync(g.paths.eventLog, "utf8")] : [])].join("\n");
  expect(log.length).toBeGreaterThan(0);
  expect([log.includes(PASSWORD), log.includes(canary)]).toEqual([false, false]);
}, 120_000);

test.if(RUNS)("Process (M9, n7), budgets: 16 programs run at once across plugins; a 17th waits within its deadline, then is refused, never started; one waiting longer runs once one slot frees, the other fifteen still running; every slot comes back", async () => {
  const g = await gate();
  const busy = runner("busy", { p1: SLEEPER, p2: SLEEPER, p3: SLEEPER, p4: SLEEPER }, { concurrency: { p1: 4, p2: 4, p3: 4, p4: 4 } });
  const spare = runner("spare", { driver: ECHO }, { concurrency: { driver: 1 } });
  kept(await g.started({ runners: [busy, spare] }));
  const dir = tempDir();
  const until = (at: number) => join(dir, `free-${at}`);
  const sixteen = Array.from({ length: 16 }, (_, at) => g.run("busy", { program: `p${(at % 4) + 1}`, stdin: { pid: join(dir, `pid-${at}`), until: until(at) }, timeoutMs: 120_000 }).catch((error: unknown) => ({ error: String(error) })));
  const pids = await Promise.all(Array.from({ length: 16 }, (_, at) => pidIn(join(dir, `pid-${at}`))));
  expect(pids.every(alive)).toBe(true);
  expect([(await g.ledger("busy"))!.runs, g.spawns.length]).toEqual([16, 16]);
  const hostWaits = () => g.observed.waits.filter((each) => each.pool === "host");
  expect(hostWaits().map((each) => each.settled?.granted)).toEqual(Array.from({ length: 16 }, () => true));
  // The 17th, another plugin's: its program's slot taken, it waits for the host's within its deadline, then is refused.
  // The timer its wait asks for (a timer observer: the delay requested for its give-up), and when it gave up.
  const giveUps = observeGiveUps();
  let short: Ran | { error: string };
  try { short = await g.run("spare", { program: "driver", stdin: {}, timeoutMs: 2_000 }); } finally { giveUps.restore(); }
  expect(errorOf(short)).toContain("its program driver didn't start within 2 s (no free slot: at most 16 programs run at once on this computer)");
  const shortWait = hostWaits()[16]!;
  const budget = shortWait.deadline - shortWait.at;
  // Its give-up asked for all of the budget left (never less), and came no earlier than its deadline (the clock's
  // resolution apart); not long after it either (a generous watchdog: a loaded machine's timers are late, never seconds).
  expect(giveUps.delays.length).toBe(1);
  expect([shortWait.settled?.granted, budget <= 2_000, giveUps.delays[0]! >= budget - 50 && giveUps.delays[0]! <= budget, shortWait.settled!.at >= shortWait.deadline - 15, shortWait.settled!.at - shortWait.deadline < 2_000]).toEqual([false, true, true, true, true]);
  expect([await g.ledger("spare"), g.spawns.length]).toEqual([{ runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 }, 16]);
  // One waiting longer: it reaches the full pool and waits there.
  const long = g.run("spare", { program: "driver", stdin: { late: true }, timeoutMs: 60_000 }).catch((error: unknown) => ({ error: String(error) }));
  await waitFor(() => hostWaits().length === 18, 30_000);
  expect([hostWaits()[17]!.settled, g.spawns.length]).toEqual([undefined, 16]);
  // One slot freed: the long waiter runs; the other fifteen run on.
  writeFileSync(until(0), "");
  expect(echoed(await long)).toEqual({ code: 0, out: { input: { late: true }, household: { connect: [] } } });
  expect(await sixteen[0]).toEqual({ code: 0, stdout: "{}\n" });
  expect(pids.slice(1).every(alive)).toBe(true);
  for (let at = 1; at < 16; at++) writeFileSync(until(at), "");
  expect(await Promise.all(sixteen)).toEqual(Array.from({ length: 16 }, () => ({ code: 0, stdout: "{}\n" })));
  await waitFor(() => pids.every((pid) => !alive(pid)), 30_000);
  // Every slot back, every pool empty: after the refusal, the long waiter and the sixteen.
  await waitFor(() => Object.values(g.observed.pools()).every((pool) => pool.used === 0 && pool.waiting === 0), 10_000);
  expect(Object.keys(g.observed.pools()).sort()).toEqual(["busy/p1", "busy/p2", "busy/p3", "busy/p4", "host", "spare/driver"]);
}, 180_000);

test.if(RUNS)("Process (M9, n7), four mailbox checks at once (two IMAP, two POP3, each its own server): Mail's program runs two at a time, the other two wait for its slots; another plugin's program runs meanwhile; each check reads its own server once it answers", async () => {
  const g = await gate();
  const servers = [await g.mailServer("imap", { stalled: true }), await g.mailServer("imap", { stalled: true }), await g.mailServer("pop3", { stalled: true }), await g.mailServer("pop3", { stalled: true })];
  const names = ["one", "two", "three", "four"];
  servers.forEach((server, at) => { server.messages[0] = mail(`Mail for ${names[at]}`); });
  const fixture = runner("runner", { driver: ECHO });
  kept(await g.started({ runners: [fixture] }));
  for (const [at, name] of names.entries()) expect((await g.addMailbox(name, servers[at]!)).status).toBe(201);
  const checks = names.map((name) => g.check(name).catch((error: unknown) => ({ status: 0, body: { error: String(error) } })));
  // All four reached Mail's program's pool: two have its slots, two wait for them; two programs started.
  const mailWaits = () => g.observed.waits.filter((each) => each.pool === "mail/inbox");
  await waitFor(() => mailWaits().length === 4 && g.spawns.length === 2, 30_000);
  expect([mailWaits().filter((each) => each.settled?.granted).length, mailWaits().filter((each) => !each.settled).length, mailWaits()[0]!.size]).toEqual([2, 2, 2]);
  // Another program, of another plugin, runs at once.
  expect(echoed(await g.run("runner", { program: "driver", stdin: { meanwhile: true } }))).toEqual({ code: 0, out: { input: { meanwhile: true }, household: { connect: [] } } });
  expect([mailWaits().filter((each) => !each.settled).length, g.spawns.filter((each) => (each.argv.at(-1) ?? "").includes("/mail/")).length]).toEqual([2, 2]);
  for (const server of servers) server.release();
  expect((await Promise.all(checks)).map(fine)).toEqual(names.map(() => [200, undefined]));
  // Four runs, each told its own inbox's server and connected to it alone.
  const mailRuns = g.spawns.filter((each) => (each.argv.at(-1) ?? "").includes("/mail/"));
  const told = await Promise.all(mailRuns.map(async (each) => { const stdin = JSON.parse(await each.stdin) as { input: { source: { kind: string; port: number } }; household: { connect: { port: number; address: string }[] } }; return [stdin.input.source.kind, stdin.input.source.port, stdin.household.connect.map((tuple) => `${tuple.address}:${tuple.port}`)]; }));
  expect(told.sort()).toEqual(servers.map((server) => [server.source.kind, server.port, [`127.0.0.1:${server.port}`]]).sort());
  expect(servers.map((server) => server.connections())).toEqual([1, 1, 1, 1]);
  await g.answered(names.map((name) => `Mail for ${name}`));
  expect(names.map((name) => g.given(`Mail for ${name}`))).toEqual([1, 1, 1, 1]);
  expect(g.journal().map((row) => [row.inbox, row.title]).sort()).toEqual(names.map((name) => [name, `Mail for ${name}`]).sort());
  await waitFor(() => Object.values(g.observed.pools()).every((pool) => pool.used === 0 && pool.waiting === 0), 10_000);
}, 120_000);

test("Process (M9, n7), leftovers: run folders a killed daemon left are gone after the next start, before any plugin activates", async () => {
  const g = await gate();
  const leftover = join(pluginsDir(g.paths.stateDir), ".run", "mail", "0123456789abcdef0123456789abcdef");
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "script.py"), ECHO);
  const seenAtActivation: boolean[] = [];
  const fixture = runner("runner", { driver: ECHO }, { activating: () => { seenAtActivation.push(existsSync(leftover)); } });
  kept(await g.started({ runners: [fixture] }));
  expect(seenAtActivation).toEqual([false]);
  expect(existsSync(join(pluginsDir(g.paths.stateDir), ".run", "mail"))).toBe(false);
}, 60_000);

test.if(!!OPENSSL)("Process (M9, n7), no python3: Mail is degraded with the words and a check spawns nothing; python3 found at a later run, it works fully again, no restart", async () => {
  const g = await gate();
  const server = await g.mailServer();
  let found: string | undefined;
  kept(await g.started({ plugins: { python: undefined, findPython: () => found } }));
  expect(await g.stateOf("mail")).toBe("degraded: python3 is not installed on this computer");
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  // The inbox says why (Mail's own reason), never the failed read's words that send the owner to the server (QA m1).
  expect(checkError(await g.check("mailbox"))).toBe(NO_PYTHON_WORDS);
  expect((await g.inbox("mailbox"))?.status.error).toBe(NO_PYTHON_WORDS);
  expect([server.connections(), await g.ledger(), g.spawns.length, g.given("Old mail")]).toEqual([0, { runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 }, 0, 0]);
  if (!PYTHON) return;
  // Installed since: the next check finds it.
  found = PYTHON;
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  expect(await g.stateOf("mail")).toBe("active");
  await g.delivered("Old mail");
  expect([server.connections(), g.spawns.length]).toEqual([1, 1]);
}, 60_000);

test.if(!!OPENSSL && !!PYTHON)("Process (M9, n7), python3 gone while Household runs: the run that finds it gone makes it not ready (status, Mail degraded), the inbox says why; back, the next check finds it", async () => {
  const g = await gate();
  const server = await g.mailServer();
  // python3 as found at the start: a link that goes away while Household runs.
  const link = join(tempDir(), "python3");
  symlinkSync(PYTHON!, link);
  let found: string | undefined = link;
  kept(await g.started({ plugins: { python: link, findPython: () => (existsSync(link) ? found : undefined) } }));
  expect(await g.stateOf("mail")).toBe("active");
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  rmSync(link);
  found = undefined;
  expect(checkError(await g.check("mailbox"))).toBe(NO_PYTHON_WORDS);
  expect(await g.stateOf("mail")).toBe("degraded: python3 is not installed on this computer");
  expect((await callControl<StatusReport>(g.paths.socket, "/status"))!.python).toBeNull();
  // Back: the next check finds it, and Mail works fully again.
  symlinkSync(PYTHON!, link);
  found = link;
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  expect([await g.stateOf("mail"), (await callControl<StatusReport>(g.paths.socket, "/status"))!.python]).toEqual(["active", link]);
}, 60_000);

test.if(RUNS)("Process (M9, n7), a mail server's name rebinding: public when saved and at Household's check, 127.0.0.1's relay port at the run's own screen: refused, the program never started; the owner reads why, the bots get nothing", async () => {
  const g = await gate();
  kept(await g.started());
  // No program may start in this row (none should): a broken pin could not dial a stale answer either.
  g.observed.control.block = true;
  const relay = Number(new URL(g.gateway.relayUrl).port);
  const host = "imap.rebinding.example";
  g.answers.set(host, ["93.184.215.14"]);
  const server = await g.mailServer();
  expect((await g.addMailbox("mailbox", server, { host, port: relay })).status).toBe(201);
  const asked = g.lookups.length;
  // Inside Mail's check (after Household's own screen of the inbox), the name answers this computer now.
  g.hooks.polling = () => { g.answers.set(host, ["127.0.0.1"]); };
  const checked = await g.check("mailbox");
  expect(checkError(checked)).toContain(`${host} now resolves to an address outside the internet`);
  expect((await g.inbox("mailbox"))!.status.error).toContain(`${host} now resolves to an address outside the internet`);
  // Household's check saw it public; the run's screen alone saw this computer, and refused it.
  expect(g.lookups.slice(asked).filter((each) => each.host === host).map((each) => each.answer)).toEqual([["93.184.215.14"], ["127.0.0.1"]]);
  expect([g.spawns.length, g.observed.control.blocked, await g.ledger()]).toEqual([0, 0, { runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 }]);
  expect([g.inboxMessages(), g.journal()]).toEqual([[], []]);
}, 60_000);

test.if(RUNS)("Mail (P5.9a), the inbox its check reads: its own server only (IMAP and POP3, each on its own port, the second checked first), at the address its record pins, TLS checked by its name; Test connection its draft's; never another inbox, by name or after its check is over", async () => {
  const g = await gate();
  const imap = await g.mailServer("imap"), pop = await g.mailServer("pop3"), draft = await g.mailServer("imap");
  imap.messages[0] = mail("For the IMAP mailbox");
  pop.messages[0] = mail("For the POP3 mailbox");
  draft.messages[0] = mail("For the draft");
  kept(await g.started());
  // The IMAP one saved by the name a mail bridge on this computer has (`localhost`: a name that answers this computer is
  // refused at the save otherwise, "use 127.0.0.1 or localhost"), the POP3 one by its address.
  expect((await g.addMailbox("mailbox", imap, { host: "localhost" })).status).toBe(201);
  expect((await g.addMailbox("popbox", pop)).status).toBe(201);
  const commands = (server: { commands: { line: string }[] }) => server.commands.map((each) => each.line);
  // The second one first: its own server, told only its own.
  expect(fine(await g.check("popbox"))).toEqual([200, undefined]);
  await g.answered(["For the POP3 mailbox"]);
  expect(await g.connects()).toEqual([[{ host: "127.0.0.1", port: pop.port, address: "127.0.0.1", addresses: ["127.0.0.1"] }]]);
  expect(((await g.inputs())[0] as { source: Record<string, unknown> }).source).toMatchObject({ kind: "pop3", host: "127.0.0.1", port: pop.port, username: USERNAME, password: PASSWORD });
  expect([commands(imap), commands(pop)]).toEqual([[], expect.arrayContaining([`USER ${USERNAME}`, `PASS ${PASSWORD}`])]);
  const popSent = commands(pop).length;
  const attempts: unknown[] = [];
  let over!: () => void;
  const afterwards = new Promise<void>((resolve) => { over = resolve; });
  let late: Promise<unknown> | undefined;
  g.hooks.polling = async (ctx) => {
    g.hooks.polling = undefined;
    // In its check: another inbox by its name, a connection that is not its own.
    attempts.push(await settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: `inbox:${W1}/popbox` }] })));
    attempts.push(await settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: `connector:mail/${W1}/mailbox` }] })));
    // After its check is over (a continuation of it, carrying its call): its inbox no more.
    late = afterwards.then(() => settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: "inbox" }] })));
  };
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  await g.answered(["For the IMAP mailbox"]);
  over();
  expect(await late).toBe("the inbox read this program was for is over");
  expect(attempts).toEqual([
    "a program reaches an inbox only as the one its call reads (inbox), never by its name",
    `the destination mail connection ${W1}/mailbox is not one of plugin Mail's`,
  ]);
  expect((await g.connects())[1]).toEqual([{ host: "localhost", port: imap.port, address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] }]);
  expect(((await g.inputs())[1] as { source: Record<string, unknown> }).source).toMatchObject({ kind: "imap", host: "localhost", port: imap.port });
  expect([imap.servernames, commands(pop).length]).toEqual([["localhost"], popSent]);
  expect(commands(imap).some((line) => line.includes("LOGIN") && line.includes(USERNAME) && line.includes(PASSWORD))).toBe(true);
  // Test connection of an unsaved draft: its own server alone.
  const tested = (await g.api("POST", `/api/houses/${W1}/inboxes/test`, { name: "draft", title: "Draft", channel: FIXTURE.chat, pets: [A], source: { ...draft.source, username: USERNAME, password: PASSWORD } }))!;
  expect(tested.status).toBe(200);
  expect((await g.connects())[2]).toEqual([{ host: "127.0.0.1", port: draft.port, address: "127.0.0.1", addresses: ["127.0.0.1"] }]);
  expect([imap.connections(), pop.connections(), draft.connections(), g.spawns.length]).toEqual([1, 1, 1, 3]);
  expect(await g.ledger()).toEqual({ runs: 3, stopped: 0, refused: 3, stderrBytes: 0, leftovers: 0 });
  // Each inbox's own event in the journal, for A; nothing of the draft's, nothing twice.
  expect(g.journal().map((row) => [row.inbox, row.title, row.pets])).toEqual([["popbox", "For the POP3 mailbox", A], ["mailbox", "For the IMAP mailbox", A]]);
  expect([g.given("For the POP3 mailbox"), g.given("For the IMAP mailbox"), g.given("For the draft")]).toEqual([1, 1, 0]);
}, 90_000);

test.if(RUNS)("Each off under load (mail): Mail turned off while a check's program waits on its server: the program is killed, the check ends as an administrative stop (no failure counted, no incident, its cursor kept, nothing queued or journaled); on again, the next check reads the new mail once", async () => {
  const g = await gate();
  const server = await g.mailServer();
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  await g.answered(["Old mail"]);
  const before = g.inboxState("mailbox")!;
  expect([before.cursor, before.failures]).toEqual([expect.any(String), 0]);
  const queued = g.inboxMessages(), journal = g.journal();
  // The next check waits on its server.
  server.stall();
  server.messages.push(mail("Second mail"));
  const sent = server.commands.length;
  const checking = g.check("mailbox").catch((error: unknown) => ({ status: 0, body: { error: String(error) } }));
  await waitFor(() => server.connections() === 2 && g.spawns.length === 2, 30_000);
  expect((await g.api("POST", "/api/plugins/mail/disable", {}))!.status).toBe(200);
  expect(fine(await checking)).toEqual([200, undefined]);
  // Its program killed: nothing logged in, its connection closed.
  expect(await ended(g.spawns[1]!)).toEqual({ exitCode: null, signal: "SIGKILL" });
  await waitFor(() => server.connectedNow() === 0, 30_000);
  expect(server.commands.length).toBe(sent);
  expect(await g.ledger()).toEqual({ runs: 2, stopped: 1, refused: 0, stderrBytes: 0, leftovers: 0 });
  // Before Mail is on again: as it was, no failure, no incident, the same cursor; nothing queued, nothing journaled.
  const after = g.inboxState("mailbox")!;
  expect({ cursor: after.cursor, failures: after.failures, incident: after.incident, problemSince: after.problemSince, error: after.error }).toEqual({ cursor: before.cursor, failures: 0, incident: undefined, problemSince: undefined, error: undefined });
  const view = (await g.inbox("mailbox"))!.status;
  expect([view.failures, view.error, view.incident]).toEqual([0, undefined, undefined]);
  expect([g.inboxMessages(), g.journal()]).toEqual([queued, journal]);
  server.release();
  expect((await g.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  await g.answered(["Second mail"]);
  expect([g.given("Old mail"), g.given("Second mail")]).toEqual([1, 1]);
}, 90_000);

test.if(RUNS)("Mail off, then on, and across a restart: its inboxes not checked and said so, their settings kept, nothing reaches the server, the previous run's ctx dead; Household restarted while it is off keeps it off; on again, its due check goes on from the cursor it kept (that cursor its input), its journal and search continue, each mail delivered once", async () => {
  const g = await gate();
  const server = await g.mailServer();
  let daemon = kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  // Its first check as its loop runs it: due at once.
  await g.inboxTick();
  expect(g.spawns.length).toBe(1);
  await g.answered(["Old mail"]);
  const saved = g.inboxState("mailbox")!.cursor!;
  expect(JSON.parse(saved)).toEqual({ validity: "99", uid: 1 });
  const before = writtenInboxes(g);
  // Off and on while Household runs.
  const previous = g.hooks.mail!;
  expect((await g.api("POST", "/api/plugins/mail/disable", {}))!.status).toBe(200);
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe(OFF_WORDS);
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  await g.inboxTick(3_601_000);
  expect([server.connections(), g.spawns.length, writtenInboxes(g)]).toEqual([1, 1, before]);
  expect((await g.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
  expect(g.hooks.mail).not.toBe(previous);
  expect(await settle(previous.process!.run("inbox", { stdin: {}, destinations: [{ resource: "inbox" }] }))).toBe("plugin Mail is turned off");
  // Off, and Household restarted over the same database: still off, its inbox said so, nothing read.
  expect((await g.api("POST", "/api/plugins/mail/disable", {}))!.status).toBe(200);
  await stopped(daemon);
  daemon = kept(await g.start());
  expect(await g.stateOf("mail")).toBe("disabled");
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe(OFF_WORDS);
  server.messages.push(mail("Second mail"));
  await g.inboxTick(3_601_000);
  expect([server.connections(), g.spawns.length, g.inboxState("mailbox")!.cursor]).toEqual([1, 1, saved]);
  // On again: its due check, from the cursor it kept.
  expect((await g.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
  await g.inboxTick(3_601_000);
  expect(g.spawns.length).toBe(2);
  expect(((await g.inputs())[1] as { cursor?: string }).cursor).toBe(saved);
  expect(server.commands.map((each) => each.line).filter((line) => line.includes("UID SEARCH"))).toEqual([expect.stringMatching(/UID SEARCH ALL$/), expect.stringMatching(/UID SEARCH UID 2:\*$/)]);
  await g.answered(["Second mail"]);
  expect([g.given("Old mail"), g.given("Second mail")]).toEqual([1, 1]);
  expect(g.journal().map((row) => [row.title, row.pets])).toEqual([["Old mail", A], ["Second mail", A]]);
  expect(g.search("Second")).toEqual(["Second mail"]);
  expect(g.inboxMessages().map((each) => each.pet)).toEqual([A, A]);
  expect(JSON.parse(g.inboxState("mailbox")!.cursor!)).toEqual({ validity: "99", uid: 2 });
}, 120_000);

test.if(RUNS)("Zero plugins and Restore with no plugins (mail): with no Mail in the build, its mailbox is kept and said unavailable, nothing spawned; an archive restored where no plugin runs keeps its settings, cursor and journal parked; Mail and Inboxes back, the next mail comes once", async () => {
  const g = await gate();
  const server = await g.mailServer();
  let daemon = kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  await g.inboxTick();
  await g.answered(["Old mail"]);
  await stopped(daemon);
  const settings = writtenInboxes(g), state = g.rawState("mailbox")!, journal = g.journal();
  // No Mail in Household's build.
  daemon = kept(await g.start({ bundled: [...bundledBut("cron", "inbox", "mail"), g.cron(), quietInboxes(g.hooks)] }));
  expect(await g.stateOf("mail")).toBeUndefined();
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe("not checked: no plugin on now reads imap sources; its settings and events are kept");
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  await g.inboxTick(3_601_000);
  expect([server.connections(), g.spawns.length, writtenInboxes(g), g.rawState("mailbox")]).toEqual([1, 1, settings, state]);
  await stopped(daemon);
  // An archive of it, restored on another computer where no plugin runs (the restore itself knowing none).
  const archive = await exported(g, "mailbox.tar.gz");
  g.read((store) => { (store as unknown as { db: { run(sql: string): void } }).db.run("DELETE FROM inbox_events"); store.set(`house.inboxes.v1.${W1}/mailbox`, "{}"); });
  expect(g.journal()).toEqual([]);
  g.runtime.containers.clear();
  await importHousehold({ paths: g.paths, runtime: g.runtime, log: () => {}, bundled: [] }, archive, { force: true });
  daemon = kept(await g.start({ bundled: [] }));
  // Parked: its settings, its state with its cursor, its journal, as they were; nothing read.
  expect([writtenInboxes(g), g.rawState("mailbox"), g.journal()]).toEqual([settings, state, journal]);
  expect(g.spawns.length).toBe(1);
  await stopped(daemon);
  // Mail and Inboxes back: the next mail once, the old one never again.
  server.messages.push(mail("Mail after the restore"));
  g.runtime.containers.clear();
  daemon = kept(await g.start());
  await g.inboxTick(3_601_000);
  expect(((await g.inputs())[1] as { cursor?: string }).cursor).toBe(JSON.parse(state).cursor);
  await g.answered(["Mail after the restore"]);
  expect([g.given("Old mail"), g.given("Mail after the restore")]).toEqual([1, 1]);
  expect(g.journal().map((row) => row.title)).toEqual(["Old mail", "Mail after the restore"]);
}, 120_000);

test.if(RUNS)("Consumer's view (M8): plugin Inboxes never receives the mailbox's password, user or server, through a save, a check, a failing check or a Test connection (a spy on every value and error core hands it, envelopes of the allowed fields only); mail quoting the password reaches it and the journal masked", async () => {
  const g = await gate();
  const server = await g.mailServer();
  server.messages[0] = mail(`Your code is ${PASSWORD}`, `The password ${PASSWORD} was used.`);
  const rejecting = await g.mailServer("imap", { rejectLogin: true });
  const draft = await g.mailServer();
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect((await g.addMailbox("refused", rejecting)).status).toBe(201);
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  expect(checkError(await g.check("refused"))).toBe("Mail login was rejected. Check the username and app password. For Proton Bridge, use the password shown in Bridge, not your Proton account password.");
  const tested = (await g.api("POST", `/api/houses/${W1}/inboxes/test`, { name: "draft", title: "Draft", channel: FIXTURE.chat, pets: [A], source: { ...draft.source, password: PASSWORD, username: USERNAME } }))!;
  expect(tested.status).toBe(200);
  // Mail itself was given them, and logged in with them.
  expect(server.commands.some(({ line }) => line.includes("LOGIN") && line.includes(USERNAME) && line.includes(PASSWORD))).toBe(true);
  // What Inboxes saw: this inbox's envelope (its allowed fields only) and its poll's result, the failing one's words.
  const text = JSON.stringify(g.hooks.seen);
  const envelopes = g.hooks.seen.flatMap((value) => (Array.isArray(value) ? value : [value])).filter((value): value is Record<string, unknown> => !!value && typeof value === "object" && "fingerprint" in value && "kind" in value && "channel" in value);
  expect(envelopes.some((each) => each.name === "mailbox" && each.kind === "imap")).toBe(true);
  for (const envelope of envelopes) expect(Object.keys(envelope).filter((key) => !["name", "title", "enabled", "intervalSeconds", "channel", "pets", "quiet", "delivery", "initial", "kind", "fingerprint", "available", "generation"].includes(key))).toEqual([]);
  expect(text).toContain("Your code is");
  expect(g.hooks.errors).toContainEqual(expect.stringContaining("Mail login was rejected"));
  // Never the password, the user or the server's address: in a value, in an error.
  const errors = JSON.stringify(g.hooks.errors);
  for (const secret of [PASSWORD, USERNAME, "127.0.0.1", `"host"`, `"username"`, `"password"`]) expect([secret, text.includes(secret), errors.includes(secret)]).toEqual([secret, false, false]);
  // The mail quoting the password: masked where bots and the journal have it.
  const rows = g.journal();
  expect(rows.map((row) => row.inbox)).toEqual(["mailbox"]);
  expect(JSON.stringify(rows).includes(PASSWORD)).toBe(false);
  await g.delivered("Your code is");
  expect(g.sentTo(`household.${W1}.${A}`).some((exec) => exec.includes(PASSWORD))).toBe(false);
  // Nor the user, unmarked, in any line Household wrote.
  expect(g.lines.some((line) => line.includes(USERNAME))).toBe(false);
}, 90_000);

test.if(RUNS)("Mail inherited from v0.25: a local plugin `mail` still installed keeps Household's own from starting, its mailboxes unread and nothing spawned; removed, Mail starts and reads them", async () => {
  const g = await gate();
  const server = await g.mailServer();
  installed(g, "mail", { label: "My mail notes" }, {}, { engines: ">=0.25.0 <0.26.0" });
  kept(await g.started());
  expect(await g.stateOf("mail")).toBe(`failed: ${INHERITED}`);
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe("not checked: it needs plugin Mail, which is not working; its settings and events are kept");
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  expect([server.connections(), g.given("Old mail"), g.spawns.length]).toEqual([0, 0, 0]);
  expect((await g.api("DELETE", "/api/plugins/mail"))!.status).toBe(200);
  expect(await g.stateOf("mail")).toBe("active");
  expect(fine(await g.check("mailbox"))).toEqual([200, undefined]);
  await g.delivered("Old mail");
}, 60_000);

test.if(RUNS)("Release build: the compiled binary loads Household's bundled Mail with the script it carries, a mailbox check runs that script through ctx.process at the address its target pins; a local copy passes the import scan and is still refused the grant; an error from its code is attributed to it by its frame", async () => {
  const REPO = join(import.meta.dir, "..", "..");
  const out = tempDir();
  const binary = join(out, "hosts");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/plugin-release/hosts.ts", pluginFiles: { mail: bundledFiles("mail") } });
  const built = Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  expect({ code: built.exitCode, stderr: built.exitCode === 0 ? "" : built.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const server = await mailbox(await gateCertificates(), "imap", "tls", { dispose: (close) => closers.push(close) });
  server.messages[0] = mail("Read by the release");
  // A local copy, as an owner adds it with --override: the same files, its manifest saying which Household it runs on.
  const copy = join(tempDir(), "mail");
  cpSync(join(REPO, "src", "plugins", "mail"), copy, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(copy, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...manifest, engines: { household: thisMinor() } }, null, 2));
  const sourceFile = join(out, "source.json"), report = join(out, "report.json");
  writeFileSync(sourceFile, JSON.stringify({ ...server.source, host: "localhost" }));
  // Run away from the checkout: what it loads is what the binary carries.
  const spawned = Bun.spawn([binary, tempDir(), PYTHON!, sourceFile, copy, report], { cwd: tempDir(), env: { PATH: process.env.PATH ?? "", HOME: tempDir() }, stdout: "pipe", stderr: "pipe" });
  closers.push(() => { spawned.kill("SIGKILL"); });
  const code = await Promise.race([spawned.exited, Bun.sleep(60_000).then(() => "watchdog" as const)]);
  expect({ code, stderr: code === 0 ? "" : await new Response(spawned.stderr).text() }).toEqual({ code: 0, stderr: "" });
  const shown = JSON.parse(readFileSync(report, "utf8")) as { states: { id: string; state: string; source: string }[]; script: string; titles: string[]; error?: string; ledger: { runs: number }; copy: { scan: unknown[]; refused?: string; preview?: string }; attributed: string };
  expect(shown.states.map(({ id, state, source }) => [id, state, source])).toEqual([["mail", "active", "bundled"]]);
  expect(shown.script).toBe(createHash("sha256").update(readFileSync(join(REPO, "src", "plugins", "mail", "inbox-mail.py"), "utf8")).digest("hex"));
  expect([shown.error, shown.titles, shown.ledger.runs]).toEqual([undefined, ["Read by the release"], 1]);
  expect(server.servernames).toEqual(["localhost"]);
  expect(shown.copy).toEqual({ scan: [], refused: REFUSED });
  expect(shown.attributed).toBe("mail");
}, 180_000);

test.if(RUNS)("Adoption and Downgrade (mailboxes, from v0.25.1): the IMAP and POP3 mailboxes v0.25.1's own reader kept are taken over by plugin Mail as they were (identity, kept state, every journal row, its audience and its search byte-equal before the first check and after it, the destination adopted at the start); what v0.25.1 queued goes once; its first checks go on from v0.25.1's cursors, fetching only the new mail, each once; v0.25.1's reader goes on from the cursors Mail left", async () => {
  const g = await mailUpgradeGate((close) => closers.push(close));
  // Read from a copy (the seed is a WAL database: opened read-only in place, it could not be read).
  const copied = join(tempDir(), "seed.db");
  cpSync(V0251_SEED, copied);
  const seed = new Database(copied);
  const EVENTS = "SELECT * FROM inbox_events ORDER BY id", AUDIENCE = "SELECT * FROM inbox_event_pets ORDER BY event, pet";
  const SEARCH = "SELECT s.rowid AS rowid, e.title AS title FROM inbox_event_search s JOIN inbox_events e ON e.id = s.rowid WHERE inbox_event_search MATCH ? ORDER BY s.rowid";
  const seeded = (name: string) => (seed.query("SELECT value FROM state WHERE key = ?").get(`house.inboxes.v1.work/${name}`) as { value: string }).value;
  const seedEvents = seed.query(EVENTS).all(), seedAudience = seed.query(AUDIENCE).all();
  const seedSearch = { imap: seed.query(SEARCH).all("IMAP"), pop3: seed.query(SEARCH).all("POP3") };
  const seedRefs = seed.query("SELECT ref FROM messages WHERE origin = 'inbox' ORDER BY id").all() as { ref: string }[];
  const seedState = { mailbox: seeded("mailbox"), popbox: seeded("popbox") };
  seed.close();
  expect([JSON.parse(seedState.mailbox).cursor, JSON.parse(seedState.popbox).cursor]).toEqual(['{"validity": "99", "uid": 1}', '{"uids": ["stable-1"]}']);
  const idOf = (title: string) => (seedEvents as { id: number; title: string }[]).find((each) => each.title === title)?.id;
  expect([seedEvents.length, seedSearch.imap, seedSearch.pop3, seedRefs.length]).toEqual([2, [{ rowid: idOf(V0251_OLD.imap), title: V0251_OLD.imap }], [{ rowid: idOf(V0251_OLD.pop3), title: V0251_OLD.pop3 }], 2]);
  // The journal as v0.25.1 kept it: every column of every event (its metadata with the UID or UIDL), its audience, its search.
  const history = () => ({ events: g.query(EVENTS).slice(0, seedEvents.length), audience: g.query(AUDIENCE).slice(0, seedAudience.length), imap: g.query(SEARCH, "IMAP").filter((row) => (row as { title: string }).title === V0251_OLD.imap), pop3: g.query(SEARCH, "POP3").filter((row) => (row as { title: string }).title === V0251_OLD.pop3) });
  const kept025 = { events: seedEvents, audience: seedAudience, imap: seedSearch.imap, pop3: seedSearch.pop3 };
  kept(await g.start());
  await waitFor(() => g.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 15_000);
  // Before any check: what v0.25.1 kept, byte for byte; core's identity of each source the one it kept.
  expect([g.rawState("mailbox"), g.rawState("popbox")]).toEqual([seedState.mailbox, seedState.popbox]);
  expect(history()).toEqual(kept025);
  expect(g.query(EVENTS).length).toBe(seedEvents.length);
  const envelopes = g.hooks.inboxes!.ctx.inbox!.list(W1);
  expect(Object.fromEntries(envelopes.map((each) => [each.name, each.fingerprint]))).toEqual({ mailbox: JSON.parse(seedState.mailbox).fingerprint, popbox: JSON.parse(seedState.popbox).fingerprint });
  // Their destinations had no record: adopted at the start (in its turn), as this computer's.
  for (const deadline = Date.now() + 15_000; (await g.inbox("mailbox"))!.destination?.state === "waiting" || (await g.inbox("popbox"))!.destination?.state === "waiting";) { if (Date.now() > deadline) throw new Error("destinations still waiting"); await Bun.sleep(50); }
  for (const name of ["mailbox", "popbox"]) expect([name, (await g.inbox(name))!.destination]).toEqual([name, expect.objectContaining({ state: "classified", class: "loopback", adopted: true })]);
  // What v0.25.1 queued for A goes once: one catch-up of the two old events, one of each inbox; nothing else carries them.
  await g.answerUntil([V0251_OLD.imap, V0251_OLD.pop3]);
  const digests = digestsIn(g.sends());
  expect(digests.reduce((sum, each) => sum + each.count, 0)).toBe(2);
  expect(digests.flatMap((each) => each.inboxes.map((inbox) => [inbox.inbox, inbox.count, inbox.examples.map((example) => example.title)])).sort()).toEqual([["mailbox", 1, [V0251_OLD.imap]], ["popbox", 1, [V0251_OLD.pop3]]]);
  expect(g.sends().filter((text) => !text.includes('"kind":"inbox_catchup"') && (text.includes(V0251_OLD.imap) || text.includes(V0251_OLD.pop3)))).toEqual([]);
  // New mail at each; their checks as their loop runs them: from v0.25.1's cursors, fetching only the new message.
  g.servers.imap.messages.push(mail("New IMAP mail"));
  g.servers.pop3.messages.push(mail("New POP3 mail"));
  await g.inboxTick(3_601_000);
  const inputs = (await g.inputs()) as { source: { kind: string }; cursor?: string }[];
  expect(Object.fromEntries(inputs.map((each) => [each.source.kind, each.cursor]))).toEqual({ imap: JSON.parse(seedState.mailbox).cursor, pop3: JSON.parse(seedState.popbox).cursor });
  expect(g.servers.imap.commands.map((each) => each.line).filter((line) => line.includes("UID SEARCH") || line.includes("UID FETCH"))).toEqual([expect.stringMatching(/UID SEARCH UID 2:\*$/), expect.stringMatching(/UID FETCH 2 /)]);
  expect(g.servers.pop3.commands.map((each) => each.line).filter((line) => line.startsWith("RETR"))).toEqual(["RETR 2"]);
  await g.answerUntil(["New IMAP mail", "New POP3 mail"], { tick: true });
  // Every event delivered once, whichever way (as itself, or in a catch-up digest while A was busy): four in all.
  const plain = g.sends().filter((text) => !text.includes('"kind":"inbox_catchup"'));
  const all = digestsIn(g.sends());
  const titles = [...plain.flatMap((text) => [...text.matchAll(/"eventTitle":"([^"]+)"/g)].map((match) => match[1]!)), ...all.flatMap((each) => each.inboxes.flatMap((inbox) => inbox.examples.map((example) => example.title)))];
  expect(titles.sort()).toEqual(["New IMAP mail", "New POP3 mail", V0251_OLD.imap, V0251_OLD.pop3].sort());
  expect(plain.reduce((sum, text) => sum + [...text.matchAll(/"eventTitle":"/g)].length, 0) + all.reduce((sum, each) => sum + each.count, 0)).toBe(4);
  // Every turn over: v0.25.1's two refs and the two new ones answered, nothing left queued.
  await waitFor(() => g.inboxMessages().every((each) => each.status === "answered"), 15_000);
  const refs = g.inboxMessages();
  expect(refs.slice(0, 2).map((each) => each.ref)).toEqual(seedRefs.map((each) => each.ref));
  expect([refs.length, refs.slice(2).map((each) => each.ref.split(":")[1]).sort(), refs.every((each) => each.status === "answered" && each.pet === FIXTURE.bot)]).toEqual([4, ["mailbox", "popbox"], true]);
  // After the first checks: v0.25.1's journal as it was, the new events after it.
  expect(history()).toEqual(kept025);
  expect(g.journal().slice(seedEvents.length).map((row) => [row.inbox, row.title, row.pets]).sort()).toEqual([["mailbox", "New IMAP mail", FIXTURE.bot], ["popbox", "New POP3 mail", FIXTURE.bot]]);
  // Downgrade: v0.25.1's own reader, from the cursor each mailbox's state holds now, reads only what came since.
  await stopped(running.at(-1)!);
  const released = readFileSync(join(import.meta.dir, "..", "fixtures", "inbox-mail-v0.25.1", "inbox-mail.py"), "utf8");
  g.servers.imap.messages.push(mail("Newest IMAP mail"));
  g.servers.pop3.messages.push(mail("Newest POP3 mail"));
  for (const [name, server, newest] of [["mailbox", g.servers.imap, "Newest IMAP mail"], ["popbox", g.servers.pop3, "Newest POP3 mail"]] as const) {
    const cursor = g.inboxState(name)!.cursor;
    const result = await runCommand([PYTHON!, "-I", "-X", "utf8", "-c", released], { stdin: JSON.stringify({ source: { ...server.source, username: "gate@example.com", password: "gate-mail-password-0251" }, cursor, initial: "new" }), timeoutMs: 30_000 });
    expect([name, result.ok]).toEqual([name, true]);
    expect([name, (JSON.parse(result.stdout) as { items: { title: string }[] }).items.map((item) => item.title)]).toEqual([name, [newest]]);
  }
}, 240_000);

test.if(RUNS)("Mail (P5.9a), POP3 past one batch: 51 new messages read over two due checks from the cursor, the oldest unseen first: each once in the journal, none skipped", async () => {
  const g = await gate();
  const pop = await g.mailServer("pop3");
  kept(await g.started());
  expect((await g.addMailbox("popbox", pop)).status).toBe(201);
  await g.inboxTick();
  expect(g.journal().map((row) => row.title)).toEqual(["Old mail"]);
  const titles = Array.from({ length: 51 }, (_, at) => `POP3 mail ${String(at + 2).padStart(2, "0")}`);
  for (const title of titles) pop.messages.push(mail(title));
  const retrieved = () => pop.commands.map((each) => each.line).filter((line) => line.startsWith("RETR"));
  const before = retrieved().length;
  await g.inboxTick(3_601_000);
  expect(retrieved().slice(before)).toEqual(Array.from({ length: 50 }, (_, at) => `RETR ${at + 2}`));
  await g.inboxTick(3_601_000);
  expect(retrieved().slice(before + 50)).toEqual(["RETR 52"]);
  expect(g.journal().map((row) => row.title)).toEqual(["Old mail", ...titles]);
}, 90_000);
