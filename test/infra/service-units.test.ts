import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedInstalledServices, checkedSystemServices, installedServices, systemdSeconds, systemServices } from "../../src/infra/service-units";
import { serviceStopFindings } from "../../src/app/doctor";
import { SERVICE_STOP_TIMEOUT_S, STOP_BOUND_MS, STOP_LEASE_WAIT_MS } from "../../src/core/stop-bounds";
import { tempDir } from "../helpers";

const OPERATING = readFileSync(join(import.meta.dir, "..", "..", "docs", "operating.md"), "utf8");
/** The documented example in `docs/operating.md` of the language `lang`, as the owner copies it. */
const example = (lang: string) => /```(\w+)\n([\s\S]*?)```/g[Symbol.matchAll](OPERATING).toArray().find((match) => match[1] === lang)![2]!;
const launchAgents = (home: string) => { const dir = join(home, "Library", "LaunchAgents"); mkdirSync(dir, { recursive: true }); return dir; };
const userUnits = (home: string) => { const dir = join(home, ".config", "systemd", "user"); mkdirSync(dir, { recursive: true }); return dir; };

test("the stop bound a service must give covers the stop's wait for renewals, with a margin", () => {
  expect(SERVICE_STOP_TIMEOUT_S).toBe(150);
  // The ladder: lease wait < hard bound < the service manager's kill.
  expect(STOP_LEASE_WAIT_MS).toBeLessThan(STOP_BOUND_MS);
  expect(SERVICE_STOP_TIMEOUT_S * 1000).toBeGreaterThan(STOP_BOUND_MS);
});

test("the documented launchd agent and systemd unit give a stop enough time, and send it to Household alone: no warning", async () => {
  const mac = tempDir();
  writeFileSync(join(launchAgents(mac), "dev.agents-household.house.plist"), example("xml").replaceAll("YOU", "someone"));
  const linux = tempDir();
  writeFileSync(join(userUnits(linux), "household.service"), example("ini"));
  const found = [...await installedServices(mac, "darwin"), ...await installedServices(linux, "linux")];
  expect(found.map(({ manager, timeoutS, set }) => [manager, timeoutS, set])).toEqual([["launchd", 150, true], ["systemd", 150, true]]);
  expect(found[1]!.killMode).toBe("mixed");
  expect(serviceStopFindings(found)).toEqual([]);
});

test("a service from before (no stop timeout, systemd's signal to everything): a warning each, saying what to add", async () => {
  const mac = tempDir();
  const agents = launchAgents(mac);
  writeFileSync(join(agents, "household.plist"), example("xml").replace("  <key>ExitTimeOut</key><integer>150</integer>\n", "").replace("<key>PATH</key>", "<key>HOUSEHOLD_STATE_DIR</key><string>/srv/household</string>\n    <key>PATH</key>"));
  // Someone else's agent, a binary plist and a too-short one starting `house` itself.
  writeFileSync(join(agents, "other.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>");
  writeFileSync(join(agents, "binary.plist"), "bplist00\u0000house start");
  writeFileSync(join(agents, "direct.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/Users/someone/.household/bin/house</string><string>start</string></array><key>ExitTimeOut</key><integer>60</integer></dict></plist>");
  const mac$ = await installedServices(mac, "darwin");
  expect(mac$.map(({ file, timeoutS, set, stateDir }) => [file.split("/").pop(), timeoutS, set, stateDir])).toEqual([["direct.plist", 60, true, undefined], ["household.plist", undefined, false, "/srv/household"]]);
  const linux = tempDir();
  writeFileSync(join(userUnits(linux), "household.service"), "[Service]\nExecStart=%h/.household/bin/house start\nEnvironment=\"HOUSEHOLD_STATE_DIR=/old\" PATH=/usr/bin\nEnvironment=HOUSEHOLD_STATE_DIR=%h/state\nRestart=always\n");
  writeFileSync(join(userUnits(linux), "short.service"), "[Service]\nExecStart=/opt/house start\nTimeoutStopSec=2min\nKillMode=mixed\n");
  const linux$ = await installedServices(linux, "linux");
  expect(linux$.map(({ file, timeoutS, set, killMode, stateDir }) => [file.split("/").pop(), timeoutS, set, killMode, stateDir])).toEqual([["household.service", 90, false, "control-group", join(linux, "state")], ["short.service", 120, true, "mixed", undefined]]);
  const texts = serviceStopFindings([...mac$, ...linux$]).map(({ ok, warning, text }) => ({ ok, warning, text: text.replace(/^service \/\S+\//, "service …/") }));
  expect(texts).toEqual([
    { ok: true, warning: true, text: "service …/direct.plist: gives Household 60 s to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens): add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service" },
    // It starts `house` itself, and doesn't start it again after an exit: what else it lacks, a warning each.
    { ok: true, warning: true, text: "service …/direct.plist: doesn't start Household again when it exits, a clean exit too: add <key>KeepAlive</key><true/>, then stop and start the service" },
    { ok: true, warning: true, text: "service …/direct.plist: starts its program directly, and macOS refuses its first start after each update: start it through /bin/sh (`house service install` writes it so)" },
    { ok: true, warning: true, text: "service …/household.plist: gives Household launchd's own short default to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens): add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service" },
    { ok: true, warning: true, text: "service …/household.service: gives Household 90 s (systemd's default) to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens); its stop signal reaches the commands Household waits for: add TimeoutStopSec=150 and KillMode=mixed under [Service], then systemctl --user daemon-reload" },
    { ok: true, warning: true, text: "service …/short.service: gives Household 120 s to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens); it doesn't start Household again after every exit: add TimeoutStopSec=150 and Restart=always under [Service], then systemctl --user daemon-reload" },
  ]);
  // Nowhere to look on another system, or in a home with no services.
  expect([await installedServices(mac, "win32"), await installedServices(tempDir(), "darwin"), await installedServices(tempDir(), "linux")]).toEqual([[], [], []]);
});

test("systemd's time spans, as systemd reads them", () => {
  expect(["180", "180s", "3min", "2min 30s", "1h", "infinity", "", "soon", "3 fortnights"].map(systemdSeconds)).toEqual([180, 180, 180, 150, 3600, Number.POSITIVE_INFINITY, undefined, undefined, undefined]);
});

test("a binary plist is read as plutil converts it: the documented agent saved binary gives no warning; one that cannot be converted, a link or a FIFO is not read", async () => {
  const mac = tempDir();
  const agents = launchAgents(mac);
  const xml = example("xml").replaceAll("YOU", "someone");
  writeFileSync(join(agents, "binary.plist"), "bplist00 (binary of the documented agent)");
  writeFileSync(join(agents, "broken.plist"), "bplist00 (not convertible)");
  const asked: string[] = [];
  const toXml = async (file: string) => { asked.push(file.split("/").pop()!); return file.endsWith("binary.plist") ? xml : undefined; };
  const found = await installedServices(mac, "darwin", toXml);
  expect(asked).toEqual(["binary.plist", "broken.plist"]);
  expect(found.map(({ file, timeoutS, set }) => [file.split("/").pop(), timeoutS, set])).toEqual([["binary.plist", 150, true]]);
  expect(serviceStopFindings(found)).toEqual([]);
  // Never read: a link (to a device that never ends, or to a plist), a FIFO, a file past 1 MiB.
  const other = tempDir();
  const quiet = launchAgents(other);
  writeFileSync(join(other, "real.plist"), xml);
  symlinkSync(join(other, "real.plist"), join(quiet, "linked.plist"));
  symlinkSync("/dev/zero", join(quiet, "zero.plist"));
  Bun.spawnSync(["mkfifo", join(quiet, "fifo.plist")]);
  writeFileSync(join(quiet, "huge.plist"), xml + " ".repeat(1024 * 1024));
  expect(await installedServices(other, "darwin", toXml)).toEqual([]);
});

test.skipIf(!Bun.which("plutil"))("with the system's plutil, the documented agent saved as a binary plist reads as itself", async () => {
  const mac = tempDir();
  const file = join(launchAgents(mac), "household.plist");
  writeFileSync(file, example("xml").replaceAll("YOU", "someone"));
  expect(Bun.spawnSync(["plutil", "-convert", "binary1", file]).exitCode).toBe(0);
  expect(readFileSync(file).subarray(0, 6).toString("latin1")).toBe("bplist");
  const found = await installedServices(mac, "darwin");
  expect(found.map(({ timeoutS, set }) => [timeoutS, set])).toEqual([[150, true]]);
  expect(serviceStopFindings(found)).toEqual([]);
});

test("the system's services of house start (a Household run by a dedicated user): read under the root given, every binary plist converted", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  writeFileSync(join(daemons, "local.household.plist"), "<plist><dict><key>Label</key><string>local.household</string><key>UserName</key><string>household</string><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>exec \"/Users/household/.household/bin/house\" start</string></array><key>KeepAlive</key><true/><key>ExitTimeOut</key><integer>150</integer></dict></plist>");
  writeFileSync(join(daemons, "com.vendor.agent.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/usr/local/bin/agent</string></array></dict></plist>");
  writeFileSync(join(daemons, "com.vendor.binary.plist"), "bplist00 nothing of ours");
  writeFileSync(join(daemons, "com.vendor.ours.plist"), "bplist00 .../house start");
  const asked: string[] = [];
  const checked = await checkedSystemServices("darwin", root, async (file) => { asked.push(file.split("/").pop()!); return undefined; });
  expect(checked.found.map(({ file, manager, timeoutS, restartsAlways }) => [file.split("/").pop(), manager, timeoutS, restartsAlways])).toEqual([["local.household.plist", "launchd", 150, true]]);
  // GPT H4: every binary plist is converted, whatever its bytes say (its strings may be UTF-16); one that can't be is unchecked.
  expect(asked).toEqual(["com.vendor.binary.plist", "com.vendor.ours.plist"]);
  expect(checked.unchecked.map((file) => file.split("/").pop())).toEqual(["com.vendor.binary.plist", "com.vendor.ours.plist"]);
  const linux = tempDir();
  mkdirSync(join(linux, "etc", "systemd", "system"), { recursive: true });
  writeFileSync(join(linux, "etc", "systemd", "system", "household.service"), "[Service]\nUser=household\nExecStart=/home/household/.household/bin/house start\nRestart=always\n");
  expect((await systemServices("linux", linux)).map(({ file }) => file.split("/").pop())).toEqual(["household.service"]);
  expect(await systemServices("win32", root)).toEqual([]);
});

test.skipIf(process.platform !== "darwin")("GPT H4: a binary LaunchDaemon whose only house is in a non-ASCII path is found, plutil converting its bytes through stdin", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  const file = join(daemons, "local.sync.plist");
  writeFileSync(file, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>local.sync</string><key>ProgramArguments</key><array><string>/opt/caf\u00e9/bin/house</string><string>start</string></array><key>KeepAlive</key><true/></dict></plist>');
  expect(await Bun.spawn(["/usr/bin/plutil", "-convert", "binary1", file]).exited).toBe(0);
  expect(readFileSync(file).includes("house")).toBe(false); // UTF-16 in the binary: no ASCII "house"
  const found = await systemServices("darwin", root);
  expect(found.map(({ file: each, program }) => [each.split("/").pop(), program])).toEqual([["local.sync.plist", "/opt/caf\u00e9/bin/house"]]);
});

test("GPT C / M3: discovery fails closed: a regular file too big, or another that can't be read whole, is unchecked; a system file or folder this user may not open is denied (judged by what runs, M3), the user's own unchecked; an absent folder is nothing", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  writeFileSync(join(daemons, "a.locked.plist"), "<plist><string>/x/house</string><string>start</string></plist>", { mode: 0o000 });
  writeFileSync(join(daemons, "b.big.plist"), `<plist>${" ".repeat(1024 * 1024 + 1)}</plist>`);
  writeFileSync(join(daemons, "c.fine.plist"), "<plist><string>/usr/bin/true</string></plist>");
  symlinkSync(join(daemons, "c.fine.plist"), join(daemons, "d.link.plist")); // a link: not read, not unchecked
  const asRoot = process.getuid?.() === 0;
  try {
    const checked = await checkedSystemServices("darwin", root);
    expect(checked.found).toEqual([]);
    expect(checked.unchecked.map((file) => file.split("/").pop())).toEqual(["b.big.plist"]);
    expect(checked.denied.map((file) => file.split("/").pop())).toEqual(asRoot ? [] : ["a.locked.plist"]);
  } finally { chmodSync(join(daemons, "a.locked.plist"), 0o600); }
  // The user's own folder: a file the user may not open is unchecked, as ever (fail closed), never only denied.
  const home = tempDir();
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "a.locked.plist"), "<plist><string>/x/house</string><string>start</string></plist>", { mode: 0o000 });
  try {
    expect(await checkedInstalledServices(home, "darwin")).toEqual({ found: [], unchecked: asRoot ? [] : [join(agents, "a.locked.plist")], unclear: [], denied: [] });
  } finally { chmodSync(join(agents, "a.locked.plist"), 0o600); }
  const closed = tempDir();
  const folder = join(closed, "etc", "systemd", "system");
  mkdirSync(folder, { recursive: true });
  chmodSync(folder, 0o000);
  try {
    expect(await checkedSystemServices("linux", closed)).toEqual(process.getuid?.() === 0 ? { found: [], unchecked: [], unclear: [], denied: [] } : { found: [], unchecked: [], unclear: [], denied: [folder] });
  } finally { chmodSync(folder, 0o755); }
  expect(await checkedSystemServices("linux", tempDir())).toEqual({ found: [], unchecked: [], unclear: [], denied: [] });
});

test("GPT C: definitions read from their structure: a comment inside the plist, a continued ExecStart; one that runs house some other way is unclear, one that doesn't parse unchecked", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  const xml = '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>local.other</string><key>ProgramArguments</key><!-- launch the daemon --><array><string>/opt/bin/house</string><!-- its verb --><string>start</string></array><key>KeepAlive</key><true/></dict></plist>';
  writeFileSync(join(daemons, "a.commented.plist"), xml);
  writeFileSync(join(daemons, "b.program.plist"), '<plist><dict><key>Program</key><string>/opt/bin/house</string></dict></plist>'); // house without start: can't be told
  writeFileSync(join(daemons, "c.broken.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/opt/bin/house"); // names house, doesn't parse
  writeFileSync(join(daemons, "d.other.plist"), "<plist><dict><key>Label</key><string>local.household-backup</string><key>ProgramArguments</key><array><string>/usr/bin/rsync</string></array></dict></plist>");
  const mac = await checkedSystemServices("darwin", root);
  expect(mac.found.map(({ file, program }) => [file.split("/").pop(), program])).toEqual([["a.commented.plist", "/opt/bin/house"]]);
  expect(mac.unclear.map((file) => file.split("/").pop())).toEqual(["b.program.plist"]);
  expect(mac.unchecked.map((file) => file.split("/").pop())).toEqual(["c.broken.plist"]);
  const units = join(root, "etc", "systemd", "system");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "a.continued.service"), "[Service]\n# ExecStart=/usr/bin/true\nExecStart=/opt/bin/house \\\n  start\n");
  writeFileSync(join(units, "b.wrapped.service"), "[Service]\nExecStart=/usr/bin/env house start --here\n"); // runs house some other way
  writeFileSync(join(units, "b.runner.service"), "[Service]\nExecStart=/usr/local/bin/run-house\n"); // the letters, no house: someone else's
  writeFileSync(join(units, "c.other.service"), "[Service]\nExecStart=/usr/bin/true\n");
  // A comment line ending in a backslash continues nothing (it is dropped first).
  writeFileSync(join(units, "d.commented.service"), "[Service]\n# was: /usr/bin/true \\\nExecStart=/opt/other/house start\n");
  const linux = await checkedSystemServices("linux", root);
  expect(linux.found.map(({ file, program }) => [file.split("/").pop(), program])).toEqual([["a.continued.service", "/opt/bin/house"], ["d.commented.service", "/opt/other/house"]]);
  expect(linux.unclear.map((file) => file.split("/").pop())).toEqual(["b.wrapped.service"]);
  expect(linux.unchecked).toEqual([]);
});

/** QA280 M2: services shaped like the ones QA met, each readable and naming the letters `house` without running it. */
const plist = (label: string, args: string[], env: Record<string, string> = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string>`
  + (Object.keys(env).length ? `<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join("")}</dict>` : "")
  + `<key>ProgramArguments</key><array>${args.map((arg) => `<string>${arg}</string>`).join("")}</array><key>KeepAlive</key><true/></dict></plist>\n`;
const QUEUE = plist("local.videobook.telegram-queue", ["/opt/homebrew/bin/node", "/Users/a/videobook/queue.js"], { PATH: "/Users/a/.household/bin:/opt/homebrew/bin:/usr/bin:/bin", HOME: "/Users/a" });
const RUNNER = plist("local.ghrunner", ["/Users/ghrunner/actions-runner/run.sh"], {
  ACTIONS_RUNNER_HOOK_JOB_COMPLETED: "/usr/local/libexec/household-runner/job-completed.sh", ACTIONS_RUNNER_HOOK_JOB_STARTED: "/usr/local/libexec/household-runner/job-started.sh", PATH: "/opt/homebrew/bin:/usr/bin:/bin",
});
const SWEEP = plist("local.ghrunner.sweep", ["/bin/bash", "/usr/local/libexec/household-runner/sweep.sh"]);
const DIRECT_RUNNER = plist("local.runner.direct", ["/usr/local/libexec/household-runner"]);

test("QA280 M2: a readable service whose command doesn't run house is no service of it, whatever PATH or program names the letters; XML and binary", async () => {
  const home = tempDir();
  writeFileSync(join(launchAgents(home), "local.videobook.telegram-queue.plist"), QUEUE);
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  writeFileSync(join(daemons, "local.ghrunner.plist"), RUNNER);
  writeFileSync(join(daemons, "local.ghrunner.sweep.plist"), SWEEP);
  writeFileSync(join(daemons, "local.runner.direct.plist"), DIRECT_RUNNER);
  // The binary form: a converter that gives back the XML each one was made of.
  const binaries: Record<string, string> = { "local.ghrunner.bin.plist": RUNNER, "local.ghrunner.sweep.bin.plist": SWEEP, "local.runner.direct.bin.plist": DIRECT_RUNNER };
  for (const name of Object.keys(binaries)) writeFileSync(join(daemons, name), "bplist00 household-runner");
  const toXml = async (file: string) => binaries[file.split("/").pop()!];
  expect(await checkedInstalledServices(home, "darwin", toXml)).toEqual({ found: [], unchecked: [], unclear: [], denied: [] });
  expect(await checkedSystemServices("darwin", root, toXml)).toEqual({ found: [], unchecked: [], unclear: [], denied: [] });
  // Beside them, Household's own system service is still found, and a file this user may not open is denied.
  writeFileSync(join(daemons, "local.household.plist"), plist("local.household", ["/bin/sh", "-c", 'exec "/Users/household/.household/bin/house" start'], { PATH: "/Users/household/.household/bin:/usr/bin" }));
  writeFileSync(join(daemons, "z.locked.plist"), QUEUE);
  chmodSync(join(daemons, "z.locked.plist"), 0o000);
  try {
    const checked = await checkedSystemServices("darwin", root, toXml);
    expect(checked.found.map(({ file }) => file.split("/").pop())).toEqual(["local.household.plist"]);
    expect(checked.unchecked).toEqual([]);
    expect(checked.denied.map((file) => file.split("/").pop())).toEqual(process.getuid?.() === 0 ? [] : ["z.locked.plist"]);
    expect(checked.unclear).toEqual([]);
  } finally { chmodSync(join(daemons, "z.locked.plist"), 0o644); }
});

test.skipIf(process.platform !== "darwin")("QA280 M2: the same services as binary plists, converted by plutil, are no service of house", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  for (const [name, text] of [["local.ghrunner.plist", RUNNER], ["local.ghrunner.sweep.plist", SWEEP], ["local.videobook.telegram-queue.plist", QUEUE]] as const) {
    writeFileSync(join(daemons, name), text);
    expect(await Bun.spawn(["/usr/bin/plutil", "-convert", "binary1", join(daemons, name)]).exited).toBe(0);
    expect(readFileSync(join(daemons, name)).subarray(0, 6).toString("latin1")).toBe("bplist");
  }
  expect(await checkedSystemServices("darwin", root)).toEqual({ found: [], unchecked: [], unclear: [], denied: [] });
});

test("review round 2: a shell wrapper that runs house through a variable or at a redirection's edge is unclear, beside the QA runners, which stay no service of it", async () => {
  const root = tempDir();
  const daemons = join(root, "Library", "LaunchDaemons");
  mkdirSync(daemons, { recursive: true });
  writeFileSync(join(daemons, "a.var.plist"), plist("local.var", ["/bin/sh", "-c", 'exec "$BIN" start'], { BIN: "/usr/local/bin/house" }));
  writeFileSync(join(daemons, "local.ghrunner.plist"), RUNNER);
  writeFileSync(join(daemons, "local.ghrunner.sweep.plist"), SWEEP);
  const mac = await checkedSystemServices("darwin", root);
  expect(mac).toEqual({ found: [], unchecked: [], unclear: [join(daemons, "a.var.plist")], denied: [] });
  const units = join(root, "etc", "systemd", "system");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "a.redirect.service"), "[Service]\nExecStart=/bin/sh -c 'exec house</dev/null start'\n");
  writeFileSync(join(units, "b.var.service"), "[Service]\nEnvironment=BIN=/usr/local/bin/house\nExecStart=/bin/sh -c 'exec \"$BIN\" start'\n");
  writeFileSync(join(units, "c.sweep.service"), "[Service]\nExecStart=/bin/bash /usr/local/libexec/household-runner/sweep.sh\n");
  const linux = await checkedSystemServices("linux", root);
  expect(linux).toEqual({ found: [], unchecked: [], unclear: [join(units, "a.redirect.service"), join(units, "b.var.service")], denied: [] });
});
