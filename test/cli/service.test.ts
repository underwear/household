import { expect, test } from "bun:test";
import { offerUnlessYes, onboardingOffer, restartAfterUpdate, runService, statusLines, waitFor, type ApiReply, type ServiceCommandDeps } from "../../src/cli/service";
import { createLoginService, type LoginService } from "../../src/app/login-service";
import { serviceUnit, SERVICE_LABEL, type ServiceView } from "../../src/core/login-service";
import { UnknownOutcome } from "../../src/infra/control-socket";
import type { ServiceFiles, Supervisor, SupervisorState } from "../../src/infra/service-supervisor";
import type { DaemonState } from "../../src/cli/background-daemon";

const HOME = "/Users/a";
const HOUSE = `${HOME}/.household/bin/house`;
const FILE = `${HOME}/Library/LaunchAgents/${SERVICE_LABEL}.plist`;
const CURRENT = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE }).text;

/**
 * The CLI over a fake machine: the real login service (app/login-service.ts) on a fake supervisor, files and lock; a
 * daemon on the control socket (pid 77, outside the service) that answers or not and stops when asked; a terminal.
 */
function world(options: { file?: string; state?: SupervisorState; daemon?: "answers" | "silent"; load?: "starts" | "fails"; interactive?: boolean; answer?: string; api?: (method: string) => ApiReply | Promise<ApiReply>; unclear?: string[] } = {}) {
  const said: string[] = [];
  const notes: string[] = [];
  const asked: string[] = [];
  const codes: number[] = [];
  let file = options.file;
  const state: SupervisorState = { loaded: false, ...options.state };
  let holder: number | undefined = options.daemon ? 77 : state.pid;
  let answering: DaemonState = options.daemon === "answers" || state.pid ? "running" : undefined;
  const supervisor: Supervisor = {
    manager: "launchd", unusable: async () => undefined, state: async () => ({ ...state }), supervisorOf: async () => undefined, supervision: async () => "none", commandOf: async () => undefined, linger: async () => undefined,
    load: async () => {
      asked.push("load");
      if (options.load === "fails") throw new Error("Bootstrap failed: 5: Input/output error");
      state.loaded = true; state.pid = 901; holder = 901; answering = "running";
    },
    stop: async () => { asked.push("stop"); if (holder === state.pid) holder = undefined; state.pid = undefined; },
    restart: async () => { asked.push("restart"); state.pid = 902; holder = 902; },
    unload: async () => { asked.push("unload"); state.loaded = false; },
    reread: async () => {},
  };
  const files: ServiceFiles = {
    read: () => file, present: () => file !== undefined,
    write: (_, text) => { asked.push("write"); file = text; },
    remove: (_, owned) => { if (file === undefined || !owned(file)) return false; asked.push("rm"); file = undefined; return true; },
    stage: (_, text) => ({ commit: () => { asked.push("write"); file = text; }, discard: () => {} }),
  };
  const service = createLoginService({
    platform: "darwin", home: HOME, paths: { configFile: `${HOME}/.config/household/household.yaml`, stateDir: `${HOME}/.local/state/household` }, house: HOUSE,
    supervisor, files, services: async () => ({ user: [], system: [], unchecked: [], unclear: options.unclear ?? [] }),
    holder: () => (holder === undefined ? undefined : { pid: holder, holder: "daemon", started: "" }),
    alive: (pid) => pid === holder, onPath: () => true, wait: async () => {}, answers: async () => answering === "running",
  });
  let clock = 0;
  const deps: ServiceCommandDeps = {
    call: async (method) => { asked.push(`api ${method}`); return options.api ? options.api(method) : answering ? { status: 200, body: await service.status() } : "absent"; },
    stopDaemon: async (identity) => { asked.push(`api stop ${identity.pid}`); if (holder === 77) { holder = undefined; answering = undefined; } },
    startInBackground: () => { asked.push("started again in the background"); holder = 77; answering = "running"; },
    local: async () => service, state: async () => (options.daemon === "silent" ? undefined : answering),
    asking: { interactive: options.interactive ?? false, ask: async (question) => { said.push(`? ${question}`); return options.answer ?? ""; } },
    say: (text) => said.push(text), note: (text) => notes.push(text), sayJson: (data) => said.push(JSON.stringify(data)), exitCode: (code) => codes.push(code),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, said, notes, asked, codes, file: () => file, service };
}

test("status: the running Household's, else this command's own; GPT I: a silent Household's note goes to stderr, --json stays JSON", async () => {
  const up = world({ file: CURRENT, state: { loaded: true, pid: 901 } });
  await runService("service", [], {}, up.deps);
  expect(up.asked).toEqual(["api GET"]);
  expect(up.said[0]).toBe(`Run Household when you log in: on, running (pid 901) (launchd, ${FILE})`);
  const silent = world({ api: () => { throw new UnknownOutcome("no answer within 10 s"); } });
  await runService("service", ["status"], { json: true }, silent.deps);
  expect(JSON.parse(silent.said.join("\n")).kind).toBe("missing");
  expect(silent.notes).toEqual(["! Household didn't answer within 10 s: this is what this command sees itself"]);
  const older = world({ api: () => ({ status: 404, body: { error: "not found" } }) });
  await runService("service", ["status"], {}, older.deps);
  expect(older.said[0]).toBe("Run Household when you log in: off");
  await expect(runService("service", ["frobnicate"], {}, older.deps)).rejects.toThrow("unknown command or missing arguments: house service");
  expect(await runService("services", [], {}, older.deps)).toBe(false);
});

test("install from a stopped Household: written, loaded, and confirmed: the lock's holder is the service's process, answering", async () => {
  const m = world({ load: "starts" });
  await runService("service", ["install"], {}, m.deps);
  expect(m.asked).toEqual(["write", "load"]);
  expect(m.said.slice(0, 2)).toEqual([`✓ installed ${FILE}: Household starts now, and whenever you log in`, "✓ Household runs under its login service (pid 901)"]);
  expect(m.codes).toEqual([]);
  // Loaded, but nothing of it answers: not confirmed, exit 1.
  const quiet = world({ load: "starts" });
  quiet.deps.state = async () => undefined;
  await runService("service", ["install"], {}, quiet.deps);
  expect(quiet.said).toContain("! not confirmed: no Household of its service answers yet. `house service status` says what runs");
  expect(quiet.codes).toEqual([1]);
});

test("install over a running Household that answers: asked first (no by default), stopped through its API, its lock waited for, then installed and confirmed", async () => {
  const script = world({ daemon: "answers" });
  await expect(runService("service", ["install"], {}, script.deps)).rejects.toThrow("Household is running (pid 77) outside the service: pass --yes to stop it and run it under the service");
  const declined = world({ daemon: "answers", interactive: true, answer: "" });
  await runService("service", ["install"], {}, declined.deps);
  expect(declined.said).toEqual(["? Household is running (pid 77). Stop it and run it under the login service? [y/N] ", "Nothing changed."]);
  expect(declined.asked).toEqual([]);
  const yes = world({ daemon: "answers", interactive: true, answer: "y", load: "starts" });
  await runService("service", ["install"], {}, yes.deps);
  expect(yes.asked).toEqual(["api stop 77", "write", "load"]);
  expect(yes.said.slice(1, 3)).toEqual([`✓ installed ${FILE}: Household starts now, and whenever you log in`, "✓ Household runs under its login service (pid 901)"]);
});

test("the stop-then-install whose load fails starts Household again in the background, and says both", async () => {
  const m = world({ daemon: "answers", load: "fails" });
  await expect(runService("service", ["install"], { yes: true }, m.deps)).rejects.toThrow("Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background (pid 77): nothing else changed");
  expect(m.asked).toEqual(["api stop 77", "write", "load", "rm", "started again in the background"]);
  expect(m.file()).toBeUndefined();
});

test("install over a running Household that doesn't answer: refused, nothing done", async () => {
  const m = world({ daemon: "silent" });
  await expect(runService("service", ["install"], { yes: true }, m.deps)).rejects.toThrow("Household is running (pid 77) but not answering: stop it, then run this again");
  expect(m.asked).toEqual([]);
});

test("remove: asked first while the service runs Household (no by default); stopped, unloaded, removed, its lock let go", async () => {
  const declined = world({ file: CURRENT, state: { loaded: true, pid: 901 }, interactive: true });
  await runService("service", ["remove"], {}, declined.deps);
  expect(declined.said.at(-1)).toBe("Nothing changed.");
  expect(declined.asked).toEqual([]);
  const yes = world({ file: CURRENT, state: { loaded: true, pid: 901 } });
  await runService("service", ["remove"], { yes: true }, yes.deps);
  expect(yes.asked).toEqual(["stop", "unload", "rm"]);
  expect(yes.said).toEqual([`✓ removed ${FILE}: Household won't start when you log in`, "✓ Household stopped"]);
  // GPT B: no file of its own, a job loaded under its name: nothing done.
  const orphan = world({ state: { loaded: true, pid: 901 } });
  await runService("service", ["remove"], { yes: true }, orphan.deps);
  expect(orphan.asked).toEqual([]);
  expect(orphan.said[0]).toStartWith(`nothing to remove: Household's file isn't at ${FILE}`);
});

test("GPT M6, G: a stop is confirmed only once the lock is let go and no process of the service holds it again", async () => {
  const deps = (probes: { holder?: number; servicePid?: number }[]) => {
    const said: string[] = [];
    let clock = 0;
    const queue = [...probes];
    const service = { probe: async () => ({ loaded: true, ...(queue.length > 1 ? queue.shift()! : queue[0]!) }) } as unknown as LoginService;
    return { said, deps: { local: async () => service, state: async () => "running" as const, say: (text: string) => said.push(text), wait: async (ms: number) => { clock += ms; }, now: () => clock } };
  };
  const held = deps([{ holder: 77 }]);
  expect(await waitFor("stop", 77, held.deps)).toBe(false);
  const taken = deps([{ holder: 88, servicePid: 88 }]); // the service started another at once
  expect(await waitFor("stop", 77, taken.deps)).toBe(false);
  const freed = deps([{ holder: 77 }, {}]);
  expect(await waitFor("stop", 77, freed.deps)).toBe(true);
  const stray = deps([{ holder: 88, servicePid: 901 }]);
  expect(await waitFor("restart", 77, stray.deps)).toBe(false);
  const good = deps([{ holder: 77, servicePid: 77 }, { holder: 902, servicePid: 902 }]);
  expect(await waitFor("restart", 77, good.deps)).toBe(true);
  expect(good.said.at(-1)).toBe("✓ Household runs under its login service (pid 902)");
});

test("restart and house update: with affirmative evidence, through the manager, confirmed; without, nothing done and exit 1", async () => {
  const good = world({ file: CURRENT, state: { loaded: true, pid: 901 } });
  await runService("service", ["restart"], {}, good.deps);
  expect(good.asked).toEqual(["restart"]);
  expect(good.said.slice(0, 2)).toEqual(["✓ Household restarts through its service", "✓ Household runs under its login service (pid 902)"]);
  expect(good.codes).toEqual([]);
  const outside = world({ file: CURRENT, state: { loaded: true }, daemon: "answers" });
  await runService("service", ["restart"], {}, outside.deps);
  expect(outside.asked).toEqual([]);
  expect(outside.codes).toEqual([1]);
  const dormant = world({ file: CURRENT });
  await runService("service", ["restart"], {}, dormant.deps);
  expect([dormant.asked, dormant.codes]).toEqual([[], [1]]);
});

test("after house update: the new release's own restart (exit 0: done); exit 1 said; a release without it (exit 2) restarted with this one's, said without house service", async () => {
  const said: string[] = [];
  const ran: string[][] = [];
  const good = world({ file: CURRENT, state: { loaded: true, pid: 901 } });
  const after = (code: number, local: LoginService, installed = true) => ({ installed: async () => installed, run: async (command: string[]) => { ran.push(command); return code; }, local: async () => local, say: (text: string) => said.push(text), commands: good.deps });
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", after(0, good.service, false))).toBe(false);
  expect(ran).toEqual([]);
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", after(0, good.service))).toBe(true);
  expect(ran).toEqual([["/h/releases/v2/bin/house", "service", "restart"]]);
  said.length = 0;
  await restartAfterUpdate("/h/releases/v2/bin/house", after(1, good.service));
  expect(said.at(-1)).toBe("! Household was not restarted through its login service (above, why): restart it the way it runs now to use the new release");
  said.length = 0;
  await restartAfterUpdate("/h/releases/v1/bin/house", after(2, good.service));
  expect(said).toEqual(["Restarting Household through its login service…", "✓ Household restarts through its service"]);
  expect(good.said).toContain("✓ Household runs under its login service (pid 902)"); // confirmed, through the command's own terminal
  // Without affirmative evidence (Household outside it): nothing done, and no bootout or `house service` suggested.
  const outside = world({ file: CURRENT, state: { loaded: true }, daemon: "answers" });
  said.length = 0;
  await restartAfterUpdate("/h/releases/v1/bin/house", after(2, outside.service));
  expect(outside.asked).toEqual([]);
  expect(said.at(-1)).toBe("! Household was not restarted through its login service: restart it the way it runs now to use that release (the release you went back to has no `house service`)");
  expect(said.join("\n")).not.toContain("bootout");
});

test("the status's lines", () => {
  const view: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: ["the system service /x.plist"], missing: [], manager: "launchd", file: FILE };
  expect(statusLines(view)).toEqual(["Run Household when you log in: off", "  ! Household already runs under the system service /x.plist: one Household at a time, so no service of this one is installed beside it"]);
});

test("onboarding's offer: asked only with no service of Household's, nothing else under its name, and what runs either nothing or a Household that answers", async () => {
  expect(await onboardingOffer(world({ daemon: "answers" }).deps).offer()).toEqual({ running: 77 });
  expect(await onboardingOffer(world().deps).offer()).toEqual({});
  expect(await onboardingOffer(world({ daemon: "silent" }).deps).offer()).toBeUndefined();
  expect(await onboardingOffer(world({ file: CURRENT, state: { loaded: true, pid: 901 } }).deps).offer()).toBeUndefined();
  expect(await onboardingOffer(world({ state: { loaded: true, pid: 901 } }).deps).offer()).toBeUndefined(); // a job under its name, not Household's file
  // Nothing running, but a service of Household's there (loaded, its Household not up yet), or a job under its name.
  expect(await onboardingOffer(world({ file: CURRENT, state: { loaded: true } }).deps).offer()).toBeUndefined();
  expect(await onboardingOffer(world({ state: { loaded: true } }).deps).offer()).toBeUndefined();
  // A service file that runs `house` some way not read: no offer (install would refuse it).
  expect(await onboardingOffer(world({ unclear: ["/Library/LaunchDaemons/odd.plist"] }).deps).offer()).toBeUndefined();
  // --yes: no offer, not even made.
  let made = 0;
  expect(offerUnlessYes(true, () => { made++; return onboardingOffer(world().deps); })).toBeUndefined();
  expect(offerUnlessYes(undefined, () => { made++; return onboardingOffer(world().deps); })).toBeDefined();
  expect(made).toBe(1);
});

test("onboarding's yes runs install's own path: the Household onboarding started stopped as the one confirmed, installed and confirmed; a failure brings it back, in the install's words", async () => {
  const m = world({ daemon: "answers", load: "starts" });
  expect(await onboardingOffer(m.deps).install(77)).toEqual({ ok: true });
  expect(m.asked).toEqual(["api stop 77", "write", "load"]);
  expect(m.said).toEqual([]); // onboarding says it its own way
  const fresh = world({ load: "starts" });
  expect(await onboardingOffer(fresh.deps).install(undefined)).toEqual({ ok: true });
  const failing = world({ daemon: "answers", load: "fails" });
  expect(await onboardingOffer(failing.deps).install(77)).toEqual({ ok: false, words: ["Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background (pid 77): nothing else changed"] });
  expect(failing.asked.at(-1)).toBe("started again in the background");
  // Loaded, but nothing of it comes up: not ok, in the confirmation's words.
  const quiet = world({ load: "starts" });
  quiet.deps.state = async () => undefined;
  expect(await onboardingOffer(quiet.deps).install(undefined)).toEqual({ ok: false, words: ["not confirmed: no Household of its service answers yet. `house service status` says what runs"] });
});
