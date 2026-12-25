import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installedServices, systemdSeconds } from "../../src/infra/service-units";
import { serviceStopFindings } from "../../src/app/doctor";
import { SERVICE_STOP_TIMEOUT_S, STOP_RENEWAL_WAIT_MS } from "../../src/core/stop-bounds";
import { tempDir } from "../helpers";

const OPERATING = readFileSync(join(import.meta.dir, "..", "..", "docs", "operating.md"), "utf8");
/** The documented example in `docs/operating.md` of the language `lang`, as the owner copies it. */
const example = (lang: string) => /```(\w+)\n([\s\S]*?)```/g[Symbol.matchAll](OPERATING).toArray().find((match) => match[1] === lang)![2]!;
const launchAgents = (home: string) => { const dir = join(home, "Library", "LaunchAgents"); mkdirSync(dir, { recursive: true }); return dir; };
const userUnits = (home: string) => { const dir = join(home, ".config", "systemd", "user"); mkdirSync(dir, { recursive: true }); return dir; };

test("the stop bound a service must give covers the stop's wait for renewals, with a margin", () => {
  expect(SERVICE_STOP_TIMEOUT_S).toBe(150);
  expect(SERVICE_STOP_TIMEOUT_S * 1000).toBeGreaterThan(STOP_RENEWAL_WAIT_MS);
});

test("the documented launchd agent and systemd unit give a stop enough time, and send it to Household alone: no warning", () => {
  const mac = tempDir();
  writeFileSync(join(launchAgents(mac), "dev.agents-household.house.plist"), example("xml").replaceAll("YOU", "someone"));
  const linux = tempDir();
  writeFileSync(join(userUnits(linux), "household.service"), example("ini"));
  const found = [...installedServices(mac, "darwin"), ...installedServices(linux, "linux")];
  expect(found.map(({ manager, timeoutS, set }) => [manager, timeoutS, set])).toEqual([["launchd", 150, true], ["systemd", 150, true]]);
  expect(found[1]!.signalsAll).toBe(false);
  expect(serviceStopFindings(found)).toEqual([]);
});

test("a service from before (no stop timeout, systemd's signal to everything): a warning each, saying what to add", () => {
  const mac = tempDir();
  const agents = launchAgents(mac);
  writeFileSync(join(agents, "household.plist"), example("xml").replace("  <key>ExitTimeOut</key><integer>150</integer>\n", "").replace("<key>PATH</key>", "<key>HOUSEHOLD_STATE_DIR</key><string>/srv/household</string>\n    <key>PATH</key>"));
  // Someone else's agent, a binary plist and a too-short one starting `house` itself.
  writeFileSync(join(agents, "other.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>");
  writeFileSync(join(agents, "binary.plist"), "bplist00\u0000house start");
  writeFileSync(join(agents, "direct.plist"), "<plist><dict><key>ProgramArguments</key><array><string>/Users/someone/.household/bin/house</string><string>start</string></array><key>ExitTimeOut</key><integer>60</integer></dict></plist>");
  const mac$ = installedServices(mac, "darwin");
  expect(mac$.map(({ file, timeoutS, set, stateDir }) => [file.split("/").pop(), timeoutS, set, stateDir])).toEqual([["direct.plist", 60, true, undefined], ["household.plist", undefined, false, "/srv/household"]]);
  const linux = tempDir();
  writeFileSync(join(userUnits(linux), "household.service"), "[Service]\nExecStart=%h/.household/bin/house start\nEnvironment=\"HOUSEHOLD_STATE_DIR=/old\" PATH=/usr/bin\nEnvironment=HOUSEHOLD_STATE_DIR=%h/state\nRestart=always\n");
  writeFileSync(join(userUnits(linux), "short.service"), "[Service]\nExecStart=/opt/house start\nTimeoutStopSec=2min\nKillMode=mixed\n");
  const linux$ = installedServices(linux, "linux");
  expect(linux$.map(({ file, timeoutS, set, signalsAll, stateDir }) => [file.split("/").pop(), timeoutS, set, signalsAll, stateDir])).toEqual([["household.service", 90, false, true, join(linux, "state")], ["short.service", 120, true, false, undefined]]);
  const texts = serviceStopFindings([...mac$, ...linux$]).map(({ ok, warning, text }) => ({ ok, warning, text: text.replace(/^service \/\S+\//, "service …/") }));
  expect(texts).toEqual([
    { ok: true, warning: true, text: "service …/direct.plist: gives Household 60 s to stop, and a stop waits up to 2 minutes for a sign-in renewal to save its new tokens: add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service" },
    { ok: true, warning: true, text: "service …/household.plist: gives Household launchd's own short default to stop, and a stop waits up to 2 minutes for a sign-in renewal to save its new tokens: add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service" },
    { ok: true, warning: true, text: "service …/household.service: gives Household 90 s (systemd's default) to stop, and a stop waits up to 2 minutes for a sign-in renewal to save its new tokens; its stop signal reaches the commands Household waits for: add TimeoutStopSec=150 and KillMode=mixed under [Service], then systemctl --user daemon-reload" },
    { ok: true, warning: true, text: "service …/short.service: gives Household 120 s to stop, and a stop waits up to 2 minutes for a sign-in renewal to save its new tokens: add TimeoutStopSec=150 under [Service], then systemctl --user daemon-reload" },
  ]);
  // Nowhere to look on another system, or in a home with no services.
  expect([installedServices(mac, "win32"), installedServices(tempDir(), "darwin"), installedServices(tempDir(), "linux")]).toEqual([[], [], []]);
});

test("systemd's time spans, as systemd reads them", () => {
  expect(["180", "180s", "3min", "2min 30s", "1h", "infinity", "", "soon", "3 fortnights"].map(systemdSeconds)).toEqual([180, 180, 180, 150, 3600, Number.POSITIVE_INFINITY, undefined, undefined, undefined]);
});
