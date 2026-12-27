import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { RELEASE_BUILD_ENV, releaseBuildArgv } from "../../scripts/release-build-flags";
import { pluginsDir } from "../../src/app/plugin-host";
import { bundledFiles } from "../../src/app/plugins";
import { RUN_PATH } from "../../src/infra/plugin-process";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { tempDir, waitFor } from "../helpers";
import { mailbox, mailCertificates } from "../plugins/mail-servers";
import { FIXTURE } from "./household-fixture";
import { bundledBut, localPlugin, thisMinor } from "./plugins-gate-fixture";
import { A, W1 } from "./plugins-gate-p5-fixture";
import { hostsGate, PASSWORD, quietInboxes, runner, type HostsGate, type Ran } from "./plugins-gate-p5-hosts-fixture";

/*
 * The step-5 gate, its hosts part (p5-design.md §9, P5.12c: `ctx.process` of P5.8, and plugin Mail of P5.9a, which
 * reads the mailboxes owners set up as inboxes), each row against the real daemon on the gate's seed
 * (plugins-gate-p5-hosts-fixture.ts, on P5.12a's): plugin Mail and plugin Inboxes as Household ships them, mailboxes on
 * local fake IMAP servers, fixture plugins with programs the registry gives the grant `process`, run by a bot's tool
 * call. Rows of P5.12a (turns) and P5.12b (inboxes, previews, Telegram) are theirs.
 *
 * As decided after the design (p5-design.md, its decisions at the end): P5.9 is narrowed to Mail's mailbox inbox sources
 * (the Mail connector stays Household's own: no Mail tool, execute or approval row here), the grant `process` stays
 * refused for every local plugin, `--override` included (C4 reversed), and P5.11 (volumes) is dropped.
 *
 *   §9 row                                   test(s)
 *   Registry grants: process before P5.9     "Registry grants (M2, D17): process …" (refused for every local plugin,
 *                                            --override of Mail included, at add and at load: the decision's)
 *   Process (M9, n7): manifest and scan      "Process (M9, n7), the manifest: …" (a fifth program, an undeclared or
 *                                            imported .py, a script over 512 KiB, a run in activate)
 *   Process: ownership                       "Process (M9, n7), whose destination: …" (another plugin's connection, an
 *                                            inbox by its name, `inbox` outside an inbox's check)
 *   Process: environment, argv, locale       "Process (M9, n7), the child: …" (PATH, HOME, TMPDIR, and Household's own
 *                                            SSL_CERT_FILE/SSL_CERT_DIR as decided for P5.9a; a 300 KiB script;
 *                                            non-ASCII under no locale)
 *   Process: kills, output cap, stderr       "Process (M9, n7), bounds and kills: …"
 *   Process: budgets (17th waits)            "Process (M9, n7), budgets: …"
 *   Process: a Mail tool call during 4 polls "Process (M9, n7), four mailbox checks at once: …" (the Mail connector is
 *                                            Household's own, so: another program runs while four checks hold Mail's)
 *   Process: run folders after a kill        "Process (M9, n7), leftovers: …"
 *   Process: no python3                      "Process (M9, n7), no python3: …" (Mail degraded, nothing spawned; found
 *                                            again at a later run, as P5.9a's fix round made it)
 *   Process: rebinding onto the relay port   "Process (M9, n7), a mail server's name rebinding: …"
 *   Mail: its call's own inbox (P5.9a)       "Mail (P5.9a), the inbox its check reads: …" (pinned; only while the call
 *                                            lives; the pinned address and server_hostname reach the script)
 *   Each off under load: mail                "Each off under load (mail): …" (a check in flight; the connector's
 *                                            execute is Household's own)
 *   Mail off, then on (§4.4 "Off")           "Mail off, then on: …" (from its cursor, nothing twice; the previous run's
 *   + Restart, then re-enable (mail)         ctx.process dead after it)
 *   Zero plugins (mail)                      "Zero plugins (mail): …" (none in the build; its mailboxes unavailable)
 *   Consumer's view (M8): IMAP password      "Consumer's view (M8): …"
 *   Mail inherited (`since`, P5.9a M2)       "Mail inherited from v0.25: …"
 *   Release build (mail's embedded script)   "Release build: …" (test/fixtures/plugin-release/hosts.ts)
 *   Linux container                          this file runs in CI's ubuntu job too (bun test, every row)
 *
 * Snapshots (§9): rows compare what they change: household.yaml's inboxes, the inbox views, each plugin's ledger of
 * programs (runs, stopped, refused, error output), what the mail servers were sent, the live children (their pids), and
 * the event log (the password never in it).
 */

const PYTHON = Bun.which("python3");
const gates: HostsGate[] = [];
const running: { stop(): Promise<void> }[] = [];
// Every daemon a row started and did not stop itself, and every mail server it made, stopped after it.
afterEach(async () => {
  const failures: unknown[] = [];
  for (const daemon of running.splice(0)) await daemon.stop().catch((error: unknown) => { failures.push(error); });
  for (const g of gates.splice(0)) await g.close().catch((error: unknown) => { failures.push(error); });
  for (const server of servers.splice(0)) await server.close().catch((error: unknown) => { failures.push(error); });
  if (failures.length > 0) throw new AggregateError(failures, "a daemon or server the row started could not be stopped");
});
const kept = <T extends { stop(): Promise<void> }>(daemon: T): T => { running.push(daemon); return daemon; };
const stopped = async (daemon: { stop(): Promise<void> }) => {
  const index = running.indexOf(daemon);
  if (index >= 0) running.splice(index, 1);
  await daemon.stop();
};
const gate = async () => { const g = await hostsGate(); gates.push(g); return g; };
/** Mail servers a row made outside a gate. */
const servers: { close(): Promise<void> }[] = [];

const REFUSED = "it asks for the grant process, which Household doesn't open to other plugins yet";
const NOT_READING = "a program reaches an inbox's address only while it reads that inbox (its kind's poll or test)";
const MAIL_FAILED = "Mail polling failed. Check server, port, connection security, credentials and folder; stable UIDs are required.";
const UNAVAILABLE = "This inbox's source (imap) is unavailable now: its settings and events are kept";
const INHERITED = "Household's own Mail can't start while a local plugin named mail from an older Household is installed: remove it (`house plugin remove mail`)";
/** A python script's text that echoes its input. */
const ECHO = "import sys, json\nprint(json.dumps(json.loads(sys.stdin.read()), ensure_ascii=False))\n";
/** One that writes its pid where its input says, then runs until the file `until` is there (forever without one). */
const SLEEPER = "import json, os, sys, time\ndata = json.loads(sys.stdin.read())['input']\nopen(data['pid'], 'w').write(str(os.getpid()))\nwhile not (data.get('until') and os.path.exists(data['until'])): time.sleep(0.05)\nprint('{}')\n";
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = async (file: string) => { await waitFor(() => existsSync(file) && readFileSync(file, "utf8").length > 0, 15_000); return Number(readFileSync(file, "utf8")); };
/** What `promise` gives, or the words it throws. */
const settle = async (promise: Promise<unknown>) => { try { return await promise; } catch (error) { return (error as Error).message; } };
const errorOf = (answer: unknown) => (answer as { error?: string }).error;
/** The answer of a "Check now", as the owner reads it (its error, when it failed). */
const checkError = (answer: { status: number; body: unknown }) => (answer.body as { status?: { error?: string }; error?: string }).status?.error ?? (answer.body as { error?: string }).error;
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
const stateOf = async (g: HostsGate, id: string) => g.pluginState(id);

test.if(!!PYTHON)("Registry grants (M2, D17): process stays the registry's: a local plugin asking for it is refused at add and at load, and so is a local --override of Mail; Household's own Mail runs its program", async () => {
  const g = await gate();
  const asking = { grants: ["process"], processes: [{ id: "driver", run: "python3", script: "./driver.py" }] };
  // At load: a local plugin and a local copy of Mail added with --override, both asking for it, installed before the start.
  installed(g, "squat", asking, { "driver.py": ECHO });
  installed(g, "mail", { ...asking, label: "My Mail", grants: ["process", "inbox-source"], provides: { inboxSources: ["imap", "pop3"] } }, { "driver.py": ECHO }, { override: true });
  const daemon = kept(await g.started());
  expect(await stateOf(g, "squat")).toBe(`failed: ${REFUSED}`);
  const mail = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string; source: string; override?: boolean }[] }).plugins).find((each) => each.id === "mail");
  expect(mail).toMatchObject({ state: "failed", reason: REFUSED, source: "local", override: true });
  // At add: another, and Mail's id with --override, refused before anything is kept.
  expect(await added(g, localPlugin("other", "export const activate = () => undefined;\n", asking, { "driver.py": ECHO }))).toBe(REFUSED);
  expect(await added(g, localPlugin("mail", "export const activate = () => undefined;\n", { ...asking, grants: ["process", "inbox-source"], provides: { inboxSources: ["imap", "pop3"] } }, { "driver.py": ECHO }), true)).toBe(REFUSED);
  await stopped(daemon);
  // The copy removed: Household's own Mail runs its program, its grant in the owner's words.
  g.read((store) => store.plugins.markRemoved("mail", 2));
  kept(await g.start());
  const own = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; source: string; grants: { grant: string; words: string }[] }[] }).plugins).find((each) => each.id === "mail")!;
  expect([own.state, own.source]).toEqual(["active", "bundled"]);
  expect(own.grants).toContainEqual({ grant: "process", words: "runs these programs as you, with your files: python3 inbox-mail.py" });
}, 60_000);

test.if(!!PYTHON)("Process (M9, n7), the manifest: a fifth program, a .py it does not declare or one it imports, a script over 512 KiB are refused (at add, and at load); a run in activate is refused, nothing started", async () => {
  const g = await gate();
  const inActivate: string[] = [];
  const fiver = runner("fiver", { a: ECHO, b: ECHO, c: ECHO, d: ECHO, e: ECHO });
  const big = runner("big", { huge: `# ${"x".repeat(512 * 1024)}\n${ECHO}` });
  const eager = runner("eager", { driver: ECHO }, { activating: (ctx) => { void ctx.process!.run("driver", { stdin: {} }).catch((error: Error) => inActivate.push(error.message)); } });
  // At load: a local plugin holding a .py it does not declare.
  installed(g, "stray", {}, { "stray.py": ECHO });
  installed(g, "importer", {}, { "daemon.ts": 'import "./helper.py";\nexport const activate = () => undefined;\n', "helper.py": ECHO });
  kept(await g.started({ runners: [fiver, big, eager] }));
  expect(await stateOf(g, "fiver")).toBe("failed: its manifest: household.processes: at most 4 programs");
  expect(await stateOf(g, "big")).toBe("failed: its program huge's script is larger than 512 KiB");
  expect(await stateOf(g, "stray")).toBe("failed: stray.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)");
  expect(await stateOf(g, "importer")).toContain('"./helper.py": a script (.py) is run by Household for the plugin (ctx.process), never imported');
  await waitFor(() => inActivate.length === 1, 5_000);
  expect(inActivate).toEqual(["a program runs for a call, a timer or a route, never as the plugin is turned on (activate)"]);
  expect([await stateOf(g, "eager"), await g.ledger("eager")]).toEqual(["active", { runs: 0, stopped: 0, refused: 0, stderrBytes: 0, leftovers: 0 }]);
  // At add: an undeclared .py, an import of one, a declared script over 512 KiB.
  const daemon = "export const activate = () => undefined;\n";
  expect(await added(g, localPlugin("strayer", daemon, {}, { "helper.py": ECHO }))).toBe("refused: helper.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)");
  expect(await added(g, localPlugin("importer", 'import "./helper.py";\nexport const activate = () => undefined;\n', {}, { "helper.py": ECHO }))).toContain("a script (.py) is run by Household for the plugin (ctx.process), never imported");
  expect(await added(g, localPlugin("huge", daemon, { processes: [{ id: "huge", run: "python3", script: "./huge.py" }] }, { "huge.py": `# ${"x".repeat(512 * 1024)}\n` }))).toBe("refused: huge.py: 524291 bytes: a script is at most 512 KiB");
}, 60_000);

test.if(!!PYTHON)("Process (M9, n7), whose destination: a run naming another plugin's connection, an inbox by its name, or the inbox outside an inbox's check is refused before anything starts", async () => {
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

test.if(!!PYTHON)("Process (M9, n7), the child: its environment is PATH, HOME and TMPDIR (and Household's own certificate paths), HOME its empty run folder, removed after; argv holds no script text, a 300 KiB script runs; non-ASCII in and out with no locale", async () => {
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

test.if(!!PYTHON)("Process (M9, n7), bounds and kills: a sleeping program is killed at its timeout, at disable and at Household's stop, no direct child left; output over its cap is killed and refused; its error output, a password in it, reaches no log", async () => {
  const g = await gate();
  const fixture = runner("runner", { sleeper: SLEEPER, loud: "import sys\nsys.stdout.write('x' * (1024 * 1024))\n", noisy: `import sys\nsys.stderr.write('the password is ${PASSWORD}\\n')\nprint('{}')\n` }, { concurrency: { sleeper: 4 }, activating: (ctx) => { ctx.secrets.mark("gate-password", PASSWORD); } });
  const daemon = kept(await g.started({ runners: [fixture] }));
  const dir = tempDir();
  // Its timeout.
  const timed = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "timeout") }, timeoutMs: 1500 });
  const first = await pidIn(join(dir, "timeout"));
  expect(errorOf(await timed)).toContain("its program sleeper did not finish within 1.5 s, and was stopped");
  expect(alive(first)).toBe(false);
  // Its output past its cap.
  expect(errorOf(await g.run("runner", { program: "loud", stdin: {}, maxStdout: 1024 }))).toContain("its program loud wrote more than 1024 bytes of output, and was stopped");
  // Its error output: counted, never shown or logged.
  expect((await g.run("runner", { program: "noisy", stdin: {} }) as Ran).stdout).toBe("{}\n");
  expect((await g.ledger("runner"))!.stderrBytes).toBe(Buffer.byteLength(`the password is ${PASSWORD}\n`));
  // At disable: the call parked in it ends, its child killed and awaited.
  const parked = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "disable") } });
  const second = await pidIn(join(dir, "disable"));
  expect((await g.api("POST", "/api/plugins/runner/disable", {}))!.status).toBe(200);
  await waitFor(() => !alive(second), 10_000);
  expect(errorOf(await parked)).toBeDefined();
  expect((await g.api("POST", "/api/plugins/runner/enable", {}))!.status).toBe(200);
  // At Household's stop: killed and awaited before the stop returns.
  const left = g.run("runner", { program: "sleeper", stdin: { pid: join(dir, "stop") } });
  const third = await pidIn(join(dir, "stop"));
  await stopped(daemon);
  expect(alive(third)).toBe(false);
  await settle(left);
  // The password in no line Household wrote.
  const log = [...g.lines, ...(existsSync(g.paths.eventLog) ? [readFileSync(g.paths.eventLog, "utf8")] : [])].join("\n");
  expect(log.length).toBeGreaterThan(0);
  expect(log.includes(PASSWORD)).toBe(false);
}, 90_000);

test.if(!!PYTHON)("Process (M9, n7), budgets: 16 programs run at once across plugins; a 17th waits within its deadline, then is refused, never started; one waiting longer runs once a slot frees", async () => {
  const g = await gate();
  const busy = runner("busy", { p1: SLEEPER, p2: SLEEPER, p3: SLEEPER, p4: SLEEPER }, { concurrency: { p1: 4, p2: 4, p3: 4, p4: 4 } });
  const spare = runner("spare", { driver: ECHO });
  kept(await g.started({ runners: [busy, spare] }));
  const dir = tempDir(), until = join(dir, "free");
  const sixteen = Array.from({ length: 16 }, (_, at) => g.run("busy", { program: `p${(at % 4) + 1}`, stdin: { pid: join(dir, `pid-${at}`), until }, timeoutMs: 60_000 }));
  const pids = await Promise.all(Array.from({ length: 16 }, (_, at) => pidIn(join(dir, `pid-${at}`))));
  expect(pids.every(alive)).toBe(true);
  expect((await g.ledger("busy"))!.runs).toBe(16);
  // The 17th, another plugin's: it waits within its deadline, then is refused; nothing of it started.
  const waitedFrom = Date.now();
  expect(errorOf(await g.run("spare", { program: "driver", stdin: {}, timeoutMs: 1_500 }))).toContain("its program driver didn't start within 1.5 s (no free slot: at most 16 programs run at once on this computer)");
  expect(Date.now() - waitedFrom).toBeGreaterThanOrEqual(1_400);
  expect(await g.ledger("spare")).toEqual({ runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 });
  // One waiting longer runs once slots free.
  const waiting = g.run("spare", { program: "driver", stdin: { late: true }, timeoutMs: 30_000 });
  await Bun.sleep(300);
  expect((await g.ledger("spare"))!.runs).toBe(0);
  writeFileSync(until, "");
  expect(JSON.parse(((await waiting) as Ran).stdout).input).toEqual({ late: true });
  await Promise.all(sixteen);
  await waitFor(() => pids.every((pid) => !alive(pid)), 10_000);
}, 90_000);

test.if(!!PYTHON)("Process (M9, n7), four mailbox checks at once: Mail's own program runs two at a time, the others wait for its slots; another plugin's program runs meanwhile; all four checks end once the server answers", async () => {
  const g = await gate();
  const server = await g.mailServer("imap", { stalled: true });
  const fixture = runner("runner", { driver: ECHO });
  kept(await g.started({ runners: [fixture] }));
  const names = ["one", "two", "three", "four"];
  for (const name of names) expect((await g.addMailbox(name, server, { initial: "new" })).status).toBe(201);
  const checks = names.map((name) => g.check(name));
  await waitFor(() => server.connections() === 2, 15_000);
  expect((await g.ledger())!.runs).toBe(2);
  // Another program, of another plugin, runs at once.
  const ran = await g.run("runner", { program: "driver", stdin: { meanwhile: true } }) as Ran;
  expect(JSON.parse(ran.stdout).input).toEqual({ meanwhile: true });
  await Bun.sleep(200);
  expect([server.connections(), (await g.ledger())!.runs]).toEqual([2, 2]);
  server.release();
  const answers = await Promise.all(checks);
  expect(answers.map((answer) => [answer.status, checkError(answer)])).toEqual(names.map(() => [200, undefined]));
  expect([server.connections(), (await g.ledger())!.runs]).toEqual([4, 4]);
}, 90_000);

test.if(!!PYTHON)("Process (M9, n7), leftovers: run folders a killed daemon left are gone after the next start, before any plugin activates", async () => {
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

test.if(!!PYTHON)("Process (M9, n7), no python3: Mail is degraded with the words and a check spawns nothing; python3 found at a later run, it works fully again, no restart", async () => {
  const g = await gate();
  const server = await g.mailServer();
  let found: string | undefined;
  kept(await g.started({ plugins: { python: undefined, findPython: () => found } }));
  expect(await stateOf(g, "mail")).toBe("degraded: python3 is not installed on this computer");
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  const checked = await g.check("mailbox");
  expect(checkError(checked)).toBe(MAIL_FAILED);
  expect([server.connections(), await g.ledger()]).toEqual([0, { runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 }]);
  expect(g.given("Old mail")).toBe(0);
  // Installed since: the next check finds it.
  found = PYTHON!;
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  expect(await stateOf(g, "mail")).toBe("active");
  await g.delivered("Old mail");
  expect(server.connections()).toBe(1);
}, 60_000);

test.if(!!PYTHON)("Process (M9, n7), a mail server's name rebinding: public when saved, 127.0.0.1's relay port at the run's own screen: refused, the program never started; the owner reads why, the bots get nothing", async () => {
  const g = await gate();
  const server = await g.mailServer();
  kept(await g.started());
  const relay = Number(new URL(g.gateway.relayUrl).port);
  const host = "imap.rebinding.example";
  expect((await g.addMailbox("mailbox", server, { host, port: relay })).status).toBe(201);
  // Inside Mail's check (after core's own screen of the inbox), the name answers this computer now.
  g.hooks.polling = () => { g.answers.set(host, ["127.0.0.1"]); };
  const checked = await g.check("mailbox");
  expect(checkError(checked)).toContain(`${host} now resolves to an address outside the internet`);
  expect((await g.inbox("mailbox"))!.status.error).toContain(`${host} now resolves to an address outside the internet`);
  expect([server.connections(), await g.ledger()]).toEqual([0, { runs: 0, stopped: 0, refused: 1, stderrBytes: 0, leftovers: 0 }]);
  expect(g.query<{ n: number }>("SELECT count(*) AS n FROM messages WHERE origin = 'inbox'")[0]!.n).toBe(0);
}, 60_000);

test.if(!!PYTHON)("Mail (P5.9a), the inbox its check reads: its own server only, at the address its record pins, TLS checked by its name; never another inbox, by name or after its check is over", async () => {
  const g = await gate();
  const mine = await g.mailServer();
  mine.messages[0] = "Subject: For this mailbox\r\nFrom: a@example.com\r\n\r\nmine";
  const other = await g.mailServer();
  other.messages[0] = "Subject: For the other mailbox\r\nFrom: b@example.com\r\n\r\nother";
  kept(await g.started());
  // Saved by the name a mail bridge on this computer has (`localhost`: a name that answers this computer is refused at
  // the save otherwise, "use 127.0.0.1 or localhost"), the other by its address.
  expect((await g.addMailbox("mailbox", mine, { host: "localhost" })).status).toBe(201);
  expect((await g.addMailbox("other", other)).status).toBe(201);
  const attempts: unknown[] = [];
  let over!: () => void;
  const afterwards = new Promise<void>((resolve) => { over = resolve; });
  let late: Promise<unknown> | undefined;
  g.hooks.polling = async (ctx) => {
    g.hooks.polling = undefined;
    // In its check: another inbox by its name, a connection that is not its own.
    attempts.push(await settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: `inbox:${W1}/other` }] })));
    attempts.push(await settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: `connector:mail/${W1}/mailbox` }] })));
    // After its check is over (a continuation of it, carrying its call): its inbox no more.
    late = afterwards.then(() => settle(ctx.process!.run("inbox", { stdin: {}, destinations: [{ resource: "inbox" }] })));
  };
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("For this mailbox");
  over();
  expect(await late).toBe("the inbox read this program was for is over");
  expect(attempts).toEqual([
    "a program reaches an inbox only as the one its call reads (inbox), never by its name",
    `the destination mail connection ${W1}/mailbox is not one of plugin Mail's`,
  ]);
  // One run, its own server's, by the name it was saved with (SNI), at the pinned address; the other never reached.
  expect([await g.ledger(), other.connections()]).toEqual([{ runs: 1, stopped: 0, refused: 3, stderrBytes: 0, leftovers: 0 }, 0]);
  expect(await g.connects()).toEqual([[{ host: "localhost", port: mine.port, address: "127.0.0.1", addresses: ["127.0.0.1", "0:0:0:0:0:0:0:1"] }]]);
  expect(mine.servernames).toEqual(["localhost"]);
  expect(g.given("For the other mailbox")).toBe(0);
}, 60_000);

test.if(!!PYTHON)("Each off under load (mail): Mail turned off while a check's program waits on its server: the program is killed at the drain's end, the check ends, nothing is delivered after; on again, the next check reads it once", async () => {
  const g = await gate();
  const server = await g.mailServer("imap", { stalled: true });
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  const checking = g.check("mailbox");
  await waitFor(() => server.connections() === 1, 15_000);
  expect((await g.api("POST", "/api/plugins/mail/disable", {}))!.status).toBe(200);
  // The check ends as an administrative stop (no failure counted, its cursor kept): its program stopped, never a failure.
  expect((await checking).status).toBe(200);
  expect(await g.ledger()).toEqual({ runs: 1, stopped: 1, refused: 0, stderrBytes: 0, leftovers: 0 });
  // Its program is gone: the server sees its connection closed (and nothing logged in).
  await waitFor(() => server.connectedNow() === 0, 10_000);
  server.release();
  expect(server.commands.some(({ line }) => line.includes("LOGIN"))).toBe(false);
  expect(g.given("Old mail")).toBe(0);
  expect((await g.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Old mail");
  expect(g.given("Old mail")).toBe(1);
}, 60_000);

test.if(!!PYTHON)("Mail off, then on: its inboxes not checked and said so, their settings kept, nothing reaches the server; on again, the next check goes on from its cursor, nothing twice", async () => {
  const g = await gate();
  const server = await g.mailServer();
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Old mail");
  await g.finishAll(A, ["Old mail"]);
  const written = () => JSON.stringify(parseDocument(readFileSync(g.paths.configFile, "utf8")).getIn(["houses", W1, "inboxes"]));
  const before = written();
  const previous = g.hooks.mail!;
  expect((await g.api("POST", "/api/plugins/mail/disable", {}))!.status).toBe(200);
  const view = await g.inbox("mailbox");
  expect(view!.status.unavailable).toContain("it needs plugin Mail, which is off (Settings → Plugins, or `house plugin enable mail`); its settings and events are kept");
  const connections = server.connections();
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  expect(server.connections()).toBe(connections);
  expect(written()).toBe(before);
  // On again: from its cursor, the old mail not again, the new one once.
  server.messages.push("Subject: Second mail\r\nFrom: sender@example.com\r\n\r\nsecond");
  expect((await g.api("POST", "/api/plugins/mail/enable", {}))!.status).toBe(200);
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Second mail");
  expect([g.given("Old mail"), g.given("Second mail")]).toEqual([1, 1]);
  // What its run before held is dead (Restart, then re-enable): its program refused, nothing started.
  const runs = (await g.ledger())!.runs;
  expect(g.hooks.mail).not.toBe(previous);
  expect(await settle(previous.process!.run("inbox", { stdin: {}, destinations: [{ resource: "inbox" }] }))).toBe("plugin Mail is turned off");
  expect((await g.ledger())!.runs).toBe(runs);
}, 60_000);

test.if(!!PYTHON)("Zero plugins (mail): with no Mail in Household's build, its mailboxes are kept and said unavailable, nothing spawned; with Mail again, they are read", async () => {
  const g = await gate();
  const server = await g.mailServer();
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  await stopped(running[0]!);
  const written = () => JSON.stringify(parseDocument(readFileSync(g.paths.configFile, "utf8")).getIn(["houses", W1, "inboxes"]));
  const before = written();
  const daemon = kept(await g.start({ bundled: [...bundledBut("cron", "inbox", "mail"), g.cron(), quietInboxes(g.hooks)] }));
  expect(await stateOf(g, "mail")).toBeUndefined();
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe("not checked: no plugin on now reads imap sources; its settings and events are kept");
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  expect([server.connections(), g.spawns.length, written()]).toEqual([0, 0, before]);
  await stopped(daemon);
  kept(await g.start());
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Old mail");
}, 60_000);

test.if(!!PYTHON)("Consumer's view (M8): plugin Inboxes never receives the mailbox's password, user or server, through a save, a check or a Test connection: a spy on every value core hands it", async () => {
  const g = await gate();
  const server = await g.mailServer();
  kept(await g.started());
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Old mail");
  const tested = (await g.api("POST", `/api/houses/${W1}/inboxes/test`, { name: "draft", title: "Draft", channel: FIXTURE.chat, pets: [A], source: { ...server.source, password: PASSWORD, username: "me@example.com" } }))!;
  expect(tested.status).toBe(200);
  const text = JSON.stringify(g.hooks.seen);
  expect(text.length).toBeGreaterThan(100);
  for (const secret of [PASSWORD, "me@example.com", `${server.port}`]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  // Nor any line Household wrote.
  expect(g.lines.some((line) => line.includes(PASSWORD))).toBe(false);
}, 60_000);

test.if(!!PYTHON)("Mail inherited from v0.25: a local plugin `mail` still installed keeps Household's own from starting, its mailboxes unread and nothing spawned; removed, Mail starts and reads them", async () => {
  const g = await gate();
  const server = await g.mailServer();
  installed(g, "mail", { label: "My mail notes" }, {}, { engines: ">=0.25.0 <0.26.0" });
  kept(await g.started());
  expect(await stateOf(g, "mail")).toBe(`failed: ${INHERITED}`);
  expect((await g.addMailbox("mailbox", server)).status).toBe(201);
  expect((await g.inbox("mailbox"))!.status.unavailable).toBe("not checked: it needs plugin Mail, which is not working; its settings and events are kept");
  const refused = await g.check("mailbox");
  expect([refused.status, checkError(refused)]).toEqual([400, UNAVAILABLE]);
  expect([server.connections(), g.given("Old mail"), g.spawns.length]).toEqual([0, 0, 0]);
  expect((await g.api("DELETE", "/api/plugins/mail"))!.status).toBe(200);
  expect(await stateOf(g, "mail")).toBe("active");
  expect(checkError(await g.check("mailbox"))).toBeUndefined();
  await g.delivered("Old mail");
}, 60_000);

test.if(!!PYTHON)("Release build: the compiled binary loads Household's bundled Mail with the script it carries, and a mailbox check runs that script through ctx.process, at the address its target pins", async () => {
  const REPO = join(import.meta.dir, "..", "..");
  const out = tempDir();
  const binary = join(out, "hosts");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/plugin-release/hosts.ts", pluginFiles: { mail: bundledFiles("mail") } });
  const built = Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  expect({ code: built.exitCode, stderr: built.exitCode === 0 ? "" : built.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const server = await mailbox(await mailCertificates(), "imap", "tls");
  servers.push(server);
  server.messages[0] = "Subject: Read by the release\r\nFrom: a@example.com\r\n\r\nreleased";
  const sourceFile = join(out, "source.json"), report = join(out, "report.json");
  writeFileSync(sourceFile, JSON.stringify({ ...server.source, host: "localhost" }));
  // Run away from the checkout: what it loads is what the binary carries.
  const spawned = Bun.spawn([binary, tempDir(), PYTHON!, sourceFile, report], { cwd: tempDir(), env: { PATH: process.env.PATH ?? "", HOME: tempDir() }, stdout: "pipe", stderr: "pipe" });
  try {
    const killer = setTimeout(() => spawned.kill(), 30_000);
    const code = await spawned.exited;
    clearTimeout(killer);
    expect({ code, stderr: code === 0 ? "" : await new Response(spawned.stderr).text() }).toEqual({ code: 0, stderr: "" });
  } finally { spawned.kill(); }
  const shown = JSON.parse(readFileSync(report, "utf8")) as { states: { id: string; state: string; source: string }[]; script: string; titles: string[]; error?: string; ledger: { runs: number } };
  expect(shown.states.map(({ id, state, source }) => [id, state, source])).toEqual([["mail", "active", "bundled"]]);
  expect(shown.script).toBe(createHash("sha256").update(readFileSync(join(REPO, "src", "plugins", "mail", "inbox-mail.py"), "utf8")).digest("hex"));
  expect([shown.error, shown.titles, shown.ledger.runs]).toEqual([undefined, ["Read by the release"], 1]);
  expect(server.servernames).toEqual(["localhost"]);
}, 180_000);
