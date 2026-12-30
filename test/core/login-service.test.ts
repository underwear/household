import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { classifyService, houseStarts, parsePlist, readServiceText, serviceCommands, serviceMarked, serviceFile, serviceHeadline, serviceNotes, serviceUnit, serviceWarnings, SERVICE_TEMPLATE, type ServiceView } from "../../src/core/login-service";
import { serviceStopFindings } from "../../src/app/doctor";
import { installedServices } from "../../src/infra/service-units";
import { tempDir } from "../helpers";

const LAUNCHD = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by \`house service install\` (template 1): \`house service remove\` removes it. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.agents-household.house</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>exec "/Users/YOU/.household/bin/house" start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>150</integer>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/household.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/household.log</string>
</dict>
</plist>
`;

const SYSTEMD = `# Written by \`house service install\` (template 1): \`house service remove\` removes it.
[Unit]
Description=Household

[Service]
ExecStart=%h/.household/bin/house start
Restart=always
RestartSec=5
TimeoutStopSec=150
KillMode=mixed

[Install]
WantedBy=default.target
`;

const mac = { manager: "launchd" as const, home: "/Users/YOU", house: "/Users/YOU/.household/bin/house" };
const linux = { manager: "systemd" as const, home: "/home/YOU", house: "/home/YOU/.household/bin/house" };

test("the files house service install writes, byte for byte, at their places", () => {
  expect(SERVICE_TEMPLATE).toBe(1); // raised with any change of the text below: older files then read as outdated
  expect(serviceUnit(mac)).toEqual({ manager: "launchd", file: "/Users/YOU/Library/LaunchAgents/dev.agents-household.house.plist", text: LAUNCHD });
  expect(serviceUnit(linux)).toEqual({ manager: "systemd", file: "/home/YOU/.config/systemd/user/household.service", text: SYSTEMD });
});

test("other folders than the defaults are given to Household by the service; odd paths are quoted and escaped", () => {
  const plist = serviceUnit({ ...mac, house: "/Users/YOU/My \"house\" $x/bin/house", configDir: "/Users/YOU/dev/config", stateDir: "/Users/YOU/dev & co/state" }).text;
  expect(plist).toContain('<string>exec "/Users/YOU/My \\"house\\" \\$x/bin/house" start</string>');
  expect(plist).toContain("    <key>HOUSEHOLD_CONFIG_DIR</key><string>/Users/YOU/dev/config</string>\n    <key>HOUSEHOLD_STATE_DIR</key><string>/Users/YOU/dev &amp; co/state</string>\n");
  expect(readServiceText("launchd", plist, mac.home)).toMatchObject({ stateDir: "/Users/YOU/dev & co/state", template: 1, direct: false });
  const unit = serviceUnit({ ...linux, house: "/opt/my house/bin/house", stateDir: "/srv/hh 100%" }).text;
  expect(unit).toContain('ExecStart="/opt/my house/bin/house" start\nEnvironment="HOUSEHOLD_STATE_DIR=/srv/hh 100%%"\nRestart=always\n');
  expect(readServiceText("systemd", unit, linux.home)).toMatchObject({ stateDir: "/srv/hh 100%", template: 1, restartsAlways: true });
});

test("every rule a service must keep is in what install writes: the generator's files read with no warning, by doctor's own reading too", async () => {
  for (const inputs of [mac, linux, { ...mac, stateDir: "/x" }, { ...linux, configDir: "/c", stateDir: "/s" }]) {
    const { manager, text } = serviceUnit(inputs);
    const settings = readServiceText(manager, text, inputs.home)!;
    expect(settings).toMatchObject({ set: true, timeoutS: 150, restartsAlways: true, template: SERVICE_TEMPLATE });
    if (manager === "launchd") expect(settings.direct).toBe(false);
    else expect(settings.killMode).toBe("mixed");
    expect(settings.program).toBe(inputs.house);
    expect(serviceWarnings(settings)).toEqual([]);
  }
  // House doctor reads the files where install writes them, and finds nothing to say.
  for (const [platform, inputs] of [["darwin", mac], ["linux", linux]] as const) {
    const home = tempDir();
    const unit = serviceUnit({ ...inputs, home, house: `${home}/.household/bin/house` });
    mkdirSync(dirname(unit.file), { recursive: true });
    writeFileSync(unit.file, unit.text);
    const found = await installedServices(home, platform);
    expect(found.map((each) => each.file)).toEqual([serviceFile(inputs.manager, home)]);
    expect(serviceStopFindings(found)).toEqual([]);
  }
});

test("each rule a service lacks is a warning of its own, saying what to add", () => {
  const plist = LAUNCHD.replace("  <key>KeepAlive</key><true/>\n", "").replace("  <key>ExitTimeOut</key><integer>150</integer>\n", "");
  expect(serviceWarnings(readServiceText("launchd", plist, mac.home)!)).toEqual([
    "gives Household launchd's own short default to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens): add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service",
    "doesn't start Household again when it exits, a clean exit too: add <key>KeepAlive</key><true/>, then stop and start the service",
  ]);
  const unit = SYSTEMD.replace("Restart=always\n", "Restart=on-failure\n").replace("KillMode=mixed\n", "");
  expect(serviceWarnings(readServiceText("systemd", unit, linux.home)!)).toEqual([
    "its stop signal reaches the commands Household waits for; it doesn't start Household again after every exit: add KillMode=mixed and Restart=always under [Service], then systemctl --user daemon-reload",
  ]);
  // Not a service of `house start`: not read at all.
  expect(readServiceText("systemd", "[Service]\nExecStart=/usr/bin/true\n", linux.home)).toBeUndefined();
  expect(readServiceText("launchd", "<plist><string>/usr/bin/true</string></plist>", mac.home)).toBeUndefined();
  // Hand-made (no marker): no template.
  expect(readServiceText("systemd", SYSTEMD.split("\n").slice(1).join("\n"), linux.home)?.template).toBeUndefined();
});

test("the examples docs/operating.md shows are what install writes, without its marker line", () => {
  const operating = readFileSync(join(import.meta.dir, "..", "..", "docs", "operating.md"), "utf8");
  const blocks = /```(\w+)\n([\s\S]*?)```/g[Symbol.matchAll](operating).toArray();
  const example = (lang: string) => blocks.find((match) => match[1] === lang)![2]!;
  expect(example("xml")).toBe(LAUNCHD.replace(/<!-- Written by[^\n]*\n/, ""));
  expect(example("ini")).toBe(SYSTEMD.replace(/^# Written by[^\n]*\n/, ""));
});

const view = (over: Partial<ServiceView> = {}): ServiceView => ({ kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "systemd", file: "/home/YOU/.config/systemd/user/household.service", ...over });
const FILE = "/home/YOU/.config/systemd/user/household.service";

test("what status says: on or off and what runs, then each warning", () => {
  expect(serviceHeadline(view())).toBe("Run Household when you log in: off");
  expect(serviceHeadline(view({ household: { pid: 7, runs: "outside" } }))).toBe("Run Household when you log in: off; Household runs in a terminal or in the background (pid 7)");
  expect(serviceHeadline(view({ unavailable: "this Household runs from a checkout: install a release with install.sh to run it as a login service" }))).toBe("Run Household when you log in: off (this Household runs from a checkout: install a release with install.sh to run it as a login service)");
  const ours = { kind: "ours" as const, installed: true };
  expect(serviceHeadline(view({ ...ours, loaded: true, enabled: true, active: true, pid: 9, household: { pid: 9, runs: "service" } }))).toBe(`Run Household when you log in: on, running (pid 9) (systemd, ${FILE})`);
  expect(serviceHeadline(view({ ...ours, loaded: false }))).toBe(`Run Household when you log in: on, not loaded: it starts at your next login, or now with \`house service install\` (systemd, ${FILE})`);
  // systemd's states, apart: running but not enabled at login; enabled but not running; failed.
  expect(serviceHeadline(view({ ...ours, loaded: true, enabled: false, active: true, pid: 9, household: { pid: 9, runs: "service" } }))).toBe(`Run Household when you log in: on, running (pid 9), but not enabled at login: \`house service install\` enables it (systemd, ${FILE})`);
  expect(serviceHeadline(view({ ...ours, loaded: true, enabled: true, active: false }))).toBe(`Run Household when you log in: on, enabled but not running: \`house service install\` starts it (systemd, ${FILE})`);
  expect(serviceHeadline(view({ ...ours, loaded: true, enabled: true, active: false, failed: true, commands: { start: "", stop: "", logs: "journalctl --user -u household -f" } }))).toBe(`Run Household when you log in: on, failed: its last start failed (journalctl --user -u household -f says why) (systemd, ${FILE})`);
  expect(serviceHeadline(view({ kind: "foreign", handMade: true }))).toBe(`Run Household when you log in: by a service set up by hand (${FILE})`);
  expect(serviceHeadline(view({ kind: "foreign" }))).toBe(`Run Household when you log in: off (another program's file is at ${FILE})`);
  expect(serviceHeadline(view({ kind: "unreadable" }))).toBe(`Run Household when you log in: unknown (${FILE} can't be read)`);
  expect(serviceNotes(view({ ...ours, outdated: true, linger: false, missing: ["python3"], elsewhere: ["the system service /etc/systemd/system/household.service"], unchecked: ["/Library/LaunchDaemons/x.plist"], unclear: ["/Library/LaunchDaemons/y.plist"] }))).toEqual([
    "Household already runs under the system service /etc/systemd/system/household.service: one Household at a time, so no service of this one is installed beside it",
    "/Library/LaunchDaemons/x.plist can't be read here (no permission, too big, or not a well-formed service file), so Household can't tell whether it runs Household: nothing is installed or restarted until it can (make it readable, or ask whoever set it up)",
    "/Library/LaunchDaemons/y.plist runs `house` some other way than `house start`, so Household can't tell whether it runs Household: nothing is installed or restarted while it is there (if it does, keep managing it that way; if not, change its command or remove it, or ask whoever set it up)",
    "its settings are older than this release's: `house service install` updates them",
    "its PATH (/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin) doesn't find python3: install it there",
    "lingering is off, so your user services stop when you log out: to keep Household running, enable it with `sudo loginctl enable-linger $USER`",
  ]);
  expect(serviceNotes(view({ kind: "foreign", handMade: true }))).toEqual(["set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or remove it (stop it, delete its file) and run `house service install`"]);
  expect(serviceNotes(view({ ...ours, outdated: true, mismatch: "it runs another Household" }))).toEqual(["it runs another Household"]);
});

test("round trips: every folder and path written reads back exactly, whatever it holds (review: $, %, %h, quotes, backslashes, spaces, non-ASCII)", () => {
  const odd = ["/x/$a/%h", "/data/%%h and 100%", '/q/"quoted" \\back', "/sp ace/caf\u00e9/€", "/plain/dir", "/x/$$/%%"];
  for (const dir of odd) {
    for (const [manager, home] of [["launchd", "/Users/YOU"], ["systemd", "/home/YOU"]] as const) {
      const house = `${home}/${dir.slice(1)}/bin/house`;
      const { text } = serviceUnit({ manager, home, house, configDir: `${dir}/config`, stateDir: dir });
      const read = readServiceText(manager, text, home)!;
      expect({ program: read.program, configDir: read.configDir, stateDir: read.stateDir, template: read.template }).toEqual({ program: house, configDir: `${dir}/config`, stateDir: dir, template: SERVICE_TEMPLATE });
      expect(serviceWarnings(read)).toEqual([]);
    }
  }
  // systemd: Environment= doubles % only (it expands no $); ExecStart doubles both; a quoted word is quoted whole.
  const unit = serviceUnit({ manager: "systemd", home: "/home/u", house: "/home/u/my house/bin/house", stateDir: "/x/$a/%h" }).text;
  expect(unit).toContain("Environment=HOUSEHOLD_STATE_DIR=/x/$a/%%h\n");
  expect(unit).toContain('ExecStart="%h/my house/bin/house" start\n');
  expect(serviceUnit({ manager: "systemd", home: "/home/u", house: "/opt/$x/bin/house" }).text).toContain("ExecStart=/opt/$$x/bin/house start\n");
  // A literal %h written is read back as %h, never as the home (one pass).
  expect(readServiceText("systemd", "[Service]\nExecStart=/h/house start\nEnvironment=HOUSEHOLD_STATE_DIR=/data/%%h\n", "/home/u")?.stateDir).toBe("/data/%h");
});

test("a path with a line break or another control character is refused, never written into a service file", () => {
  expect(() => serviceUnit({ ...linux, configDir: "/line\nbreak" })).toThrow("The config folder has a line break or another control character in its path");
  expect(() => serviceUnit({ ...mac, house: "/Users/YOU/.household/bin/ho\u0007use" })).toThrow("The installed house has a line break");
  expect(() => serviceUnit({ ...mac, stateDir: "relative/state" })).toThrow("is not an absolute path");
});

test("doctor's rules beyond the stop: one release's house, KillMode other than mixed, another shell than /bin/sh, a command it can't read", () => {
  const pinned = SYSTEMD.replace("%h/.household/bin/house", "/opt/hh/releases/v1/bin/house").replace("KillMode=mixed", "KillMode=none").split("\n").slice(1).join("\n");
  expect(serviceWarnings(readServiceText("systemd", pinned, linux.home)!)).toEqual([
    "its KillMode=none doesn't send the stop to Household alone and wait for it: add KillMode=mixed under [Service], then systemctl --user daemon-reload",
    "runs one release's `house` (/opt/hh/releases/v1/bin/house), which an update leaves behind: run `bin/house` in Household's install folder, the link install.sh keeps on the current release",
  ]);
  const bash = LAUNCHD.replace("<string>/bin/sh</string>", "<string>/bin/bash</string>");
  expect(serviceWarnings(readServiceText("launchd", bash, mac.home)!)).toEqual(["starts it through /bin/bash, not /bin/sh: macOS ties a background service to the program it starts, and only /bin/sh stays the same across updates"]);
  const script = LAUNCHD.replace('exec "/Users/YOU/.household/bin/house" start', 'cd /tmp &amp;&amp; exec /Users/YOU/.household/bin/house start');
  expect(serviceWarnings(readServiceText("launchd", script, mac.home)!)).toEqual(["its command can't be read from the file, so Household can't tell whether it runs the `house` that install.sh keeps on the current release"]);
});

test("the commands to manage it by hand are ready to paste: a path with a space is quoted", () => {
  expect(serviceCommands("launchd", "/Users/A B/Library/LaunchAgents/dev.agents-household.house.plist", 501)).toEqual({
    start: "launchctl bootstrap gui/501 '/Users/A B/Library/LaunchAgents/dev.agents-household.house.plist'",
    stop: "launchctl bootout gui/501/dev.agents-household.house",
    logs: "tail -f '/Users/A B/Library/Logs/household.log'",
  });
});

test("GPT A: the marker is a comment line in its place, the unit's first line or the plist's second; the same words elsewhere mark nothing", () => {
  const markLine = SYSTEMD.split("\n")[0]!;
  expect([serviceMarked(SYSTEMD), serviceMarked(LAUNCHD)]).toEqual([true, true]);
  expect(LAUNCHD.split("\n")[1]).toBe("<!-- Written by `house service install` (template 1): `house service remove` removes it. -->");
  // In a description, a later comment, a line too many: not Household's file.
  expect(serviceMarked(`[Unit]\nDescription=${markLine.slice(2)}\n[Service]\nExecStart=/bin/true\n`)).toBe(false);
  expect(serviceMarked(`[Unit]\n${markLine}\n`)).toBe(false);
  expect(serviceMarked(`${markLine} and more\n`)).toBe(false);
  expect(serviceMarked(LAUNCHD.replace("<?xml", "<!-- x -->\n<?xml"))).toBe(false);
  expect(serviceMarked(`<plist>\n${LAUNCHD.split("\n")[1]}\n`)).toBe(false);
  // An older template's marker is a marker: its file is Household's own, outdated.
  expect(readServiceText("systemd", SYSTEMD.replace("(template 1)", "(template 0)"), linux.home)?.template).toBe(0);
});

test("GPT C: a plist's structure, as launchd reads it: comments, CDATA, entities, attributes; what isn't one is none", () => {
  expect(parsePlist('<?xml version="1.0"?>\n<!DOCTYPE plist PUBLIC "x" "y">\n<!-- a -->\n<plist version="1.0"><dict><key>A</key><!-- b --><array><string>x &amp; <![CDATA[<y>]]></string><integer> 42 </integer><true/><false></false><dict/></array></dict></plist>')).toEqual({ A: ["x & <y>", 42, true, false, {}] });
  for (const broken of ["<plist><dict><key>A</key></dict></plist>", "<plist><array><string>x</array></plist>", "<plist></plist> trailing", "<dict></dict>", "plain text"]) expect(parsePlist(broken)).toBeUndefined();
  expect(classifyService("launchd", "<plist><dict><key>Program</key><string>/opt/bin/house</string></dict></plist>", "/h")).toBe("unknown");
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>", "/h")).toBe("no");
  expect(classifyService("systemd", "[Service]\nExecStart=/bin/sh -c 'echo house'\n", "/h")).toBe("unknown");
  expect(classifyService("systemd", "[Service]\nExecStart=/bin/sh -c 'cd /x && exec /opt/house start'\n", "/h")).toMatchObject({ manager: "systemd" });
  // QA280 M2: the letters elsewhere than a command running `house` (a PATH, a program `household-runner`) say nothing.
  expect(classifyService("launchd", "<plist><dict><key>EnvironmentVariables</key><dict><key>PATH</key><string>/Users/a/.household/bin:/usr/bin</string></dict><key>ProgramArguments</key><array><string>/usr/local/bin/node</string></array></dict></plist>", "/h")).toBe("no");
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/bin/bash</string><string>/usr/local/libexec/household-runner/sweep.sh</string></array></dict></plist>", "/h")).toBe("no");
  expect(classifyService("launchd", "<plist><dict><key>Label</key><string>local.household</string></dict></plist>", "/h")).toBe("no");
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>cd ~/.household &amp;&amp; ./run.sh</string></array></dict></plist>", "/h")).toBe("no");
  expect(classifyService("systemd", "[Service]\nEnvironment=PATH=/home/a/.household/bin\nExecStart=/usr/local/libexec/household-runner\n", "/h")).toBe("no");
  // Review round 2: a shell or interpreter fails closed: a `house` token at a redirection's edge, a variable whose value
  // (EnvironmentVariables, Environment=) is a path to `house`, `Program` beside other ProgramArguments: all unknown.
  expect(classifyService("launchd", "<plist><dict><key>EnvironmentVariables</key><dict><key>BIN</key><string>/usr/local/bin/house</string></dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>exec \"$BIN\" start</string></array></dict></plist>", "/h")).toBe("unknown");
  expect(classifyService("launchd", "<plist><dict><key>EnvironmentVariables</key><dict><key>BIN</key><string>/usr/local/bin/house</string></dict><key>ProgramArguments</key><array><string>/usr/bin/env</string><string>bash</string><string>-c</string><string>${BIN} start</string></array></dict></plist>", "/h")).toBe("unknown");
  expect(classifyService("systemd", "[Service]\nExecStart=/bin/sh -c 'exec house</dev/null start'\n", "/h")).toBe("unknown");
  expect(classifyService("systemd", "[Service]\nEnvironment=BIN=/opt/x/house\nExecStart=/bin/bash -c 'exec \"$BIN\" start'\n", "/h")).toBe("unknown");
  // `Program` is what launchd runs, `ProgramArguments` its argv: `house start`, found as such.
  expect(classifyService("launchd", "<plist><dict><key>Program</key><string>/usr/local/bin/house</string><key>ProgramArguments</key><array><string>runner</string><string>start</string></array></dict></plist>", "/h")).toMatchObject({ program: "/usr/local/bin/house" });
  expect(classifyService("launchd", "<plist><dict><key>Program</key><string>/usr/local/bin/house</string><key>ProgramArguments</key><array><string>runner</string><string>serve</string></array></dict></plist>", "/h")).toBe("unknown");
  // A variable that resolves elsewhere, or none at all, says nothing; nor does a script file the wrapper runs.
  expect(classifyService("launchd", "<plist><dict><key>EnvironmentVariables</key><dict><key>BIN</key><string>/usr/local/bin/other</string><key>PATH</key><string>/Users/a/.household/bin:/usr/bin</string></dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>PATH=$PATH exec \"$BIN\" start</string></array></dict></plist>", "/h")).toBe("no");
  expect(classifyService("systemd", "[Service]\nExecStart=/bin/sh /usr/local/libexec/household-runner/sweep.sh\n", "/h")).toBe("no");
  // `house` run some way not read is still unknown; a file that isn't a property list is unparsed.
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/usr/bin/env</string><string>house</string><string>start</string></array></dict></plist>", "/h")).toBe("unknown");
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/opt/house</string><integer>1</integer></array></dict></plist>", "/h")).toBe("unknown");
  expect(classifyService("launchd", "<plist><dict><key>ProgramArguments</key><array><string>/opt/bin/house", "/h")).toBe("unparsed");
});

test("M3: the `house start` processes of a listing (`ps -A -ww -o pid= -o uid= -o args=`): the program `house` by its last path part, `start` its first argument", async () => {
  const listing = [
    "    1     0 /sbin/launchd",
    "  610   502 /Users/household/.household/bin/house start",
    "  611   501 /Users/me/My Apps/household/bin/house start --verbose",
    "  612   501 house start",
    "  613   501 /usr/bin/vim /Users/me/notes/house",
    "  614   501 /Users/me/.household/bin/house status",
    "  615   501 /opt/bin/household start",
    "  616   501 /opt/bin/house startle",
    "garbage",
    "",
  ].join("\n");
  expect(houseStarts(listing)).toEqual([{ pid: 610, uid: 502 }, { pid: 611, uid: 501 }, { pid: 612, uid: 501 }]);
  // The machine's own listing reads through the same: async, bounded, none when ps fails.
  const { housesRunning } = await import("../../src/app/login-service");
  expect(await housesRunning(async () => ({ ok: true, stdout: listing, stderr: "" }))).toEqual([{ pid: 610, uid: 502 }, { pid: 611, uid: 501 }, { pid: 612, uid: 501 }]);
  expect(await housesRunning(async () => ({ ok: false, stdout: "", stderr: "ps: timed out" }))).toBeUndefined();
  let asked: string[] = [];
  await housesRunning(async (command, options) => { asked = [...command, String(options?.timeoutMs)]; return { ok: true, stdout: "", stderr: "" }; });
  expect(asked).toEqual(["ps", "-A", "-ww", "-o", "pid=", "-o", "uid=", "-o", "args=", "5000"]);
});
