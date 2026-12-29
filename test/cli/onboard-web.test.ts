import { expect, test } from "bun:test";
import { join } from "node:path";
import { ensureDaemon } from "../../src/cli/background-daemon";
import { canOpenBrowser, onboardInBrowser, type WebOnboardDeps } from "../../src/cli/onboard-web";
import { tempDir } from "../helpers";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths } from "../../src/infra/paths";

/*
 * `house onboard` in the browser: Household brought up (only when it is not running), then the admin opened with the
 * daemon's one-time sign-in link, on its setup when nothing is set up yet. The daemon, its link and the browser are
 * fakes: nothing is started or opened.
 */

const LINK = "http://127.0.0.1:7999/login?token=t0k3n";

function fake(over: Partial<WebOnboardDeps> & { running?: boolean } = {}) {
  const said: string[] = [];
  const opened: string[] = [];
  let started = 0;
  let up = over.running ?? false;
  const deps: WebOnboardDeps = {
    // As main.ts wires it: ensureDaemon over the daemon's state, its start faked.
    ensureDaemon: () => ensureDaemon({ up: async () => (up ? "running" : undefined), start: () => { started++; up = true; }, log: "/state/daemon.log", say: (text) => void said.push(text), wait: async () => {} }),
    link: async () => (up ? { url: LINK } : undefined),
    setUp: async () => false,
    canOpen: true,
    open: async (url) => { opened.push(url); return true; },
    say: (text) => void said.push(text),
    ...over,
  };
  return { deps, said, opened, started: () => started };
}

test("Household stopped: started with one line, then its setup opened through the sign-in link", async () => {
  const run = fake();
  await onboardInBrowser(run.deps);
  expect(run.started()).toBe(1);
  expect(run.opened).toEqual([`${LINK}&next=%2Fsetup`]);
  expect(new URL(run.opened[0]!).searchParams.get("next")).toBe("/setup");
  expect(run.said).toEqual(["Starting Household…", "✓ Opened Household's setup in your browser"]);
});

test("Household running: not started, and nothing said about it", async () => {
  const run = fake({ running: true });
  await onboardInBrowser(run.deps);
  expect(run.started()).toBe(0);
  expect(run.said).toEqual(["✓ Opened Household's setup in your browser"]);
});

test("a workspace set up already: the dashboard's home page, not its setup", async () => {
  const run = fake({ running: true, setUp: async () => true });
  await onboardInBrowser(run.deps);
  expect(run.opened).toEqual([LINK]);
  expect(run.said).toEqual(["✓ Opened the dashboard in your browser"]);
});

test("no browser to open it in (headless, or the opener failed): the link printed, and the terminal's setup named", async () => {
  for (const over of [{ canOpen: false }, { open: async () => false }]) {
    const run = fake({ running: true, ...over });
    await onboardInBrowser(run.deps);
    expect(run.said).toEqual([
      `Open this in a browser on this computer (it works once, for 60 s):\n  ${LINK}&next=%2Fsetup`,
      "Or set up in the terminal: house onboard --cli",
    ]);
  }
  // Headless: the opener is never tried.
  const headless = fake({ running: true, canOpen: false });
  await onboardInBrowser(headless.deps);
  expect(headless.opened).toEqual([]);
});

test("the web admin off: said, with the terminal's setup instead", async () => {
  const run = fake({ running: true, link: async () => ({ off: "web.port is 0" }) });
  await expect(onboardInBrowser(run.deps)).rejects.toThrow("the web admin is off (web.port is 0): set up in the terminal instead: house onboard --cli");
});

test("a browser is seen only without SSH, and on Linux only with a display", () => {
  expect(canOpenBrowser({}, "darwin")).toBe(true);
  expect(canOpenBrowser({ SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }, "darwin")).toBe(false);
  expect(canOpenBrowser({ SSH_TTY: "/dev/ttys001" }, "linux")).toBe(false);
  expect(canOpenBrowser({}, "linux")).toBe(false);
  expect(canOpenBrowser({ DISPLAY: ":0" }, "linux")).toBe(true);
  expect(canOpenBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
});

test("house onboard (the command): a running Household's sign-in link, landing on setup; over SSH printed, with the terminal's setup named", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  // A Household that runs, as its control socket answers: its state and a sign-in link.
  const control = await serveControl(paths.socket, {
    "/status": async () => ({ state: "running" }),
    "/dashboard": async () => ({ url: LINK }),
  });
  try {
    const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    const proc = Bun.spawn([process.execPath, cli, "onboard"], { env: { ...process.env, ...dirs, SSH_CONNECTION: "192.0.2.1 5 192.0.2.2 22" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, err, out }).toEqual({ code: 0, err: "", out: `Open this in a browser on this computer (it works once, for 60 s):\n  ${LINK}&next=%2Fsetup\nOr set up in the terminal: house onboard --cli\n` });
  } finally { await control.stop(); }
}, 15_000);

test("house onboard --cli is the terminal's setup: it asks questions, so it needs a terminal", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
  const proc = Bun.spawn([process.execPath, cli, "onboard", "--cli"], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  expect({ code, err }).toEqual({ code: 1, err: "house onboard --cli asks questions: run it in a terminal\n" });
}, 15_000);
