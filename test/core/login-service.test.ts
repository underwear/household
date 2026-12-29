import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readServiceText, serviceFile, serviceHeadline, serviceNotes, serviceUnit, serviceWarnings, SERVICE_TEMPLATE, type ServiceView } from "../../src/core/login-service";
import { serviceStopFindings } from "../../src/app/doctor";
import { installedServices } from "../../src/infra/service-units";
import { tempDir } from "../helpers";

const LAUNCHD = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`house service install\` (template 1): \`house service remove\` removes it. -->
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
    else expect(settings.signalsAll).toBe(false);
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

const view = (over: Partial<ServiceView> = {}): ServiceView => ({ installed: false, ours: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "systemd", file: "/home/YOU/.config/systemd/user/household.service", ...over });

test("what status says: on or off and what runs, then each warning", () => {
  expect(serviceHeadline(view())).toBe("Run Household when you log in: off");
  expect(serviceHeadline(view({ household: { pid: 7, runs: "outside" } }))).toBe("Run Household when you log in: off; Household runs in a terminal or in the background (pid 7)");
  expect(serviceHeadline(view({ unavailable: "this Household runs from a checkout: install a release with install.sh to run it as a login service" }))).toBe("Run Household when you log in: off (this Household runs from a checkout: install a release with install.sh to run it as a login service)");
  expect(serviceHeadline(view({ installed: true, ours: true, loaded: true, pid: 9, household: { pid: 9, runs: "service" } }))).toBe("Run Household when you log in: on, running (pid 9) (systemd, /home/YOU/.config/systemd/user/household.service)");
  expect(serviceHeadline(view({ installed: true, loaded: false }))).toBe("Run Household when you log in: on, not loaded: it starts at your next login, or now with `house service install` (systemd, /home/YOU/.config/systemd/user/household.service)");
  expect(serviceNotes(view({ installed: true, ours: true, outdated: true, linger: false, missing: ["python3"], elsewhere: ["the system service /etc/systemd/system/household.service"] }))).toEqual([
    "Household already runs under the system service /etc/systemd/system/household.service: one Household at a time, so no service of this one is installed beside it",
    "its settings are older than this release's: `house service install` updates them",
    "its PATH (/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin) doesn't find python3: install it there",
    "lingering is off, so your user services stop when you log out: to keep Household running, enable it with `sudo loginctl enable-linger $USER`",
  ]);
  expect(serviceNotes(view({ installed: true, ours: false, outdated: true }))).toEqual(["set up by hand: `house service install` replaces it with Household's own"]);
});
