import { expect, test } from "bun:test";
import { join } from "node:path";
import { restartAfterUpdate, runService, statusLines, waitFor, type ApiReply, type ServiceCommandDeps } from "../../src/cli/service";
import { loginServiceRoutes } from "../../src/app/login-service-routes";
import { apiOverControl, type ApiAnswer, type ApiCall } from "../../src/app/daemon";
import { createLoginService, type LoginService } from "../../src/app/login-service";
import { webRoutes } from "../../src/app/web-routes";
import { serviceUnit, SERVICE_LABEL, type ServiceOutcome, type ServiceView } from "../../src/core/login-service";
import { callControlOnce, serveControl, UnknownOutcome } from "../../src/infra/control-socket";
import type { Supervisor, SupervisorState } from "../../src/infra/service-supervisor";
import type { DaemonState } from "../../src/cli/background-daemon";
import { tempDir } from "../helpers";

const HOME = "/Users/a";
const FILE = `${HOME}/Library/LaunchAgents/${SERVICE_LABEL}.plist`;
const off: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: FILE };
const on: ServiceView = { ...off, kind: "ours", installed: true, loaded: true, pid: 90, household: { pid: 90, runs: "service" } };

/** The CLI's world over fakes: a daemon that answers (or not), a local service, a lock and a supervisor's pid, a terminal. */
function world(options: { daemon?: (method: string, body: unknown) => ApiReply | Promise<ApiReply>; view?: ServiceView; outcome?: Partial<ServiceOutcome>; interactive?: boolean; answer?: string; probes?: { holder?: number; servicePid?: number }[]; state?: DaemonState } = {}) {
  const said: string[] = [];
  const asked: string[] = [];
  const codes: number[] = [];
  const view = options.view ?? off;
  const outcome = (done: ServiceOutcome["done"]): ServiceOutcome => ({ done, words: [`${done} it`], view, ...options.outcome });
  const probes = [...(options.probes ?? [{}])];
  const local = {
    status: async () => { asked.push("local status"); return view; },
    install: async (given: { takeOver?: boolean } = {}) => { asked.push(`local install ${JSON.stringify(given)}`); return outcome("installed"); },
    remove: async () => { asked.push("local remove"); return outcome("removed"); },
    restart: async () => { asked.push("local restart"); return outcome("restarting"); },
    probe: async () => ({ loaded: true, ...(probes.length > 1 ? probes.shift()! : probes[0]!) }),
    file: FILE,
  } as unknown as LoginService;
  let clock = 0;
  const deps: ServiceCommandDeps = {
    call: async (method, path, body) => {
      asked.push(`api ${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`);
      return options.daemon ? options.daemon(method, body) : "absent";
    },
    local: () => local,
    state: async () => options.state ?? "running",
    asking: { interactive: options.interactive ?? false, ask: async (question) => { said.push(`? ${question}`); return options.answer ?? ""; } },
    say: (text) => said.push(text), sayJson: (data) => said.push(JSON.stringify(data)), exitCode: (code) => codes.push(code),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, said, asked, codes };
}
const answering = (view: ServiceView, outcome?: ServiceOutcome) => (method: string): ApiReply => ({ status: 200, body: method === "GET" ? view : outcome });

test("status: through Household when it answers, here when none does; --json as it is", async () => {
  const up = world({ daemon: answering(on) });
  expect(await runService("service", [], {}, up.deps)).toBe(true);
  expect(up.asked).toEqual(["api GET /api/service"]);
  expect(up.said).toEqual(statusLines(on));
  const down = world({ view: off });
  await runService("service", ["status"], { json: true }, down.deps);
  expect(down.asked).toEqual(["api GET /api/service", "local status"]);
  expect(JSON.parse(down.said[0]!)).toEqual(off);
  expect(await runService("services", [], {}, down.deps)).toBe(false);
  await expect(runService("service", ["frobnicate"], {}, down.deps)).rejects.toThrow("unknown command or missing arguments: house service");
});

test("GPT M7: an older Household without the route, or one that doesn't answer a read in time, is looked at here; a change it can't hand over is refused", async () => {
  const outside: ServiceView = { ...off, household: { pid: 77, runs: "outside" } };
  const older = world({ daemon: () => ({ status: 404, body: { error: "not found" } }), view: outside });
  await runService("service", ["status"], {}, older.deps);
  expect(older.asked).toEqual(["api GET /api/service", "local status"]);
  await expect(runService("service", ["install"], { yes: true }, older.deps)).rejects.toThrow("the Household running now (pid 77) is an older release, without this command: stop it, then run this again");
  const silent = world({ daemon: () => { throw new UnknownOutcome("no answer within 10 s"); }, view: outside });
  await runService("service", ["status"], {}, silent.deps);
  expect(silent.said[0]).toBe("! Household didn't answer within 10 s: this is what this command sees itself");
  await expect(runService("service", ["install"], { yes: true }, silent.deps)).rejects.toThrow("Household is running (pid 77) but not answering: stop it, then run this again");
  expect(silent.asked.some((each) => each.startsWith("local install"))).toBe(false);
});

test("GPT M7: a change whose answer doesn't come whole is said, never sent again nor done here", async () => {
  let posts = 0;
  const m = world({ daemon: (method) => { if (method === "GET") return { status: 200, body: off }; posts++; throw new UnknownOutcome("its answer was not whole"); } });
  await expect(runService("service", ["install"], {}, m.deps)).rejects.toThrow("may or may not have done it");
  expect(posts).toBe(1);
  expect(m.asked.some((each) => each.startsWith("local install"))).toBe(false);
});

test("install over a Household running outside the service: asked first, for its pid; asked again when another runs now; refused in a script without --yes", async () => {
  const outside: ServiceView = { ...off, household: { pid: 77, runs: "outside" } };
  const script = world({ daemon: answering(outside) });
  await expect(runService("service", ["install"], {}, script.deps)).rejects.toThrow("Household is running (pid 77) outside the service: pass --yes to stop it and run it under the service");
  const declined = world({ daemon: answering(outside), interactive: true, answer: "n" });
  await runService("service", ["install"], {}, declined.deps);
  expect(declined.said.at(-1)).toBe("Nothing changed.");
  // Another Household answers the confirmed one's install: asked again, for it.
  let posted = 0;
  const changed = world({ interactive: true, answer: "y", daemon: (method, body) => {
    if (method === "GET") return { status: 200, body: outside };
    posted++;
    if ((body as { pid?: number }).pid === 77) return { status: 409, body: { error: "…", takeOver: true, pid: 88 } };
    return { status: 200, body: { done: "installed", words: ["installed it"], view: on } satisfies ServiceOutcome };
  } });
  await runService("service", ["install"], {}, changed.deps);
  expect(changed.asked.filter((each) => each.startsWith("api POST"))).toEqual(['api POST /api/service {"takeOver":true,"pid":77}', 'api POST /api/service {"takeOver":true,"pid":88}']);
  expect(changed.said.filter((each) => each.startsWith("?"))).toHaveLength(2);
  expect(posted).toBe(2);
});

test("GPT M6: a removal is confirmed only once the old Household let its lock go; a start only when the lock's holder is the service's process", async () => {
  // The socket closed, the lock still held: not "stopped".
  const held = world({ probes: [{ holder: 77 }] });
  expect(await waitFor("stop", 77, held.deps)).toBe(false);
  expect(held.said.at(-1)).toBe("! not confirmed: Household (pid 77) still holds its lock. `house service status` says when it has stopped");
  const freed = world({ probes: [{ holder: 77 }, {}] });
  expect(await waitFor("stop", 77, freed.deps)).toBe(true);
  expect(freed.said.at(-1)).toBe("✓ Household stopped");
  // Another Household answers, not the service's process: not confirmed.
  const stray = world({ probes: [{ holder: 88, servicePid: 901 }] });
  expect(await waitFor("restart", 77, stray.deps)).toBe(false);
  expect(stray.said.at(-1)).toStartWith("! not confirmed: no Household of its service answers yet");
  const good = world({ probes: [{ holder: 77, servicePid: 77 }, { holder: 901, servicePid: 901 }] });
  expect(await waitFor("restart", 77, good.deps)).toBe(true);
  expect(good.said.at(-1)).toBe("✓ Household runs under its login service (pid 901)");
});

test("not done, or not confirmed, exits 1: a restart skipped, a reload's trouble, a wait that timed out", async () => {
  const skipped = world({ outcome: { done: "skipped", words: ["Household runs outside its service (pid 77): restart it yourself, or `house service install` to hand it over"] } });
  await runService("service", ["restart"], {}, skipped.deps);
  expect(skipped.codes).toEqual([1]);
  expect(skipped.asked[0]).toBe("local restart"); // never through the running Household
  const trouble = world({ outcome: { trouble: "its service couldn't be loaded again: launchctl bootstrap gui/501 x" } });
  await runService("service", ["restart"], {}, trouble.deps);
  expect(trouble.said).toContain("! its service couldn't be loaded again: launchctl bootstrap gui/501 x");
  expect(trouble.codes).toEqual([1]);
  const unconfirmed = world({ outcome: { next: "restart", before: 77 }, probes: [{ holder: 77, servicePid: 77 }] });
  await runService("service", ["restart"], {}, unconfirmed.deps);
  expect(unconfirmed.codes).toEqual([1]);
  const confirmed = world({ outcome: { next: "restart", before: 77 }, probes: [{ holder: 901, servicePid: 901 }] });
  await runService("service", ["restart"], {}, confirmed.deps);
  expect(confirmed.codes).toEqual([]);
});

test("remove asks first while the service runs Household (no by default)", async () => {
  const declined = world({ daemon: answering(on), interactive: true, answer: "" });
  await runService("service", ["remove"], {}, declined.deps);
  expect(declined.asked).toEqual(["api GET /api/service"]);
  expect(declined.said.at(-1)).toBe("Nothing changed.");
  const yes = world({ daemon: answering(on, { done: "removed", words: ["removed it"], view: off, next: "stop", before: 90 }), probes: [{}] });
  await runService("service", ["remove"], { yes: true }, yes.deps);
  expect(yes.asked).toEqual(["api GET /api/service", "api DELETE /api/service"]);
  expect(yes.said).toEqual(["✓ removed it", "✓ Household stopped"]);
});

test("after house update: the new release's own restart; a release without it (exit 2) restarted with this one's, said in that release's commands; no service, nothing", async () => {
  const said: string[] = [];
  const ran: string[][] = [];
  let restartOutcome: ServiceOutcome = { done: "restarting", words: ["Household restarts through its service"], view: on };
  const local = { restart: async () => restartOutcome, status: async () => on } as unknown as LoginService;
  const deps = (code: number, installed = true) => ({ installed: async () => installed, run: async (command: string[]) => { ran.push(command); return code; }, local: () => local, say: (text: string) => said.push(text) });
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(0, false))).toBe(false);
  expect(ran).toEqual([]);
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(0))).toBe(true);
  expect(ran).toEqual([["/h/releases/v2/bin/house", "service", "restart"]]);
  said.length = 0;
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(1))).toBe(true);
  expect(said.at(-1)).toBe("! Household was not restarted through its login service (above, why): restart it yourself, or `house service install` to hand it over");
  said.length = 0;
  expect(await restartAfterUpdate("/h/releases/v1/bin/house", deps(2))).toBe(true);
  expect(said).toEqual(["Restarting Household through its login service…", "✓ Household restarts through its service"]);
  // Opus minor 6: going back to a release without `house service`, what to do is said in commands it has.
  said.length = 0;
  restartOutcome = { done: "skipped", words: ["Household runs outside its service (pid 77): restart it yourself, or `house service install` to hand it over"], view: on };
  await restartAfterUpdate("/h/releases/v1/bin/house", deps(2));
  expect(said.at(-1)).toBe(`! Household was not restarted through its login service: restart it yourself (launchctl bootout gui/$(id -u)/${SERVICE_LABEL}, then launchctl bootstrap gui/$(id -u) ${FILE})`);
});

test("real composition: the CLI over a real control socket to the daemon's own /api and the real route and service; the hand-over runs after the CLI has its answer, then is confirmed", async () => {
  // One machine both sides see: the daemon (pid 77, outside the service) and this CLI.
  const machine = { file: undefined as string | undefined, state: { loaded: false } as SupervisorState, holder: 77 as number | undefined, stops: [] as string[] };
  const supervisor: Supervisor = {
    manager: "launchd", unusable: async () => undefined, state: async () => ({ ...machine.state }),
    load: async () => { machine.state = { loaded: true }; },
    restart: async () => ({ exited: Promise.resolve(0) }), reload: async () => ({ exited: Promise.resolve(0) }),
    forget: async (rm) => rm(), unload: async () => ({ exited: Promise.resolve(0) }),
    supervisorOf: async () => undefined, linger: async () => undefined,
  };
  const files = {
    read: () => machine.file, present: () => machine.file !== undefined, linked: () => false,
    write: (_: string, text: string) => { machine.file = text; }, remove: () => { machine.file = undefined; },
  };
  const base = {
    platform: "darwin", home: HOME, paths: { configFile: `${HOME}/.config/household/household.yaml`, stateDir: `${HOME}/.local/state/household` },
    house: `${HOME}/.household/bin/house`, supervisor, files, services: async () => ({ user: [], system: [], unchecked: [] }),
    holder: () => (machine.holder === undefined ? undefined : { pid: machine.holder, holder: "daemon", started: "" }), onPath: () => true,
  };
  // Its own graceful stop: the lock let go, then the service's copy (pid 901) takes it.
  const daemon = createLoginService({ ...base, self: { pid: 77, stop: () => { machine.stops.push("stop"); machine.holder = 901; machine.state = { loaded: true, pid: 901 }; } } });
  const options = { auth: { signedIn: () => false }, host: {} } as unknown as Parameters<typeof webRoutes>[0];
  const routes = webRoutes({ ...options, serviceRoutes: loginServiceRoutes(daemon) });
  const socket = join(tempDir(), "household.sock");
  const server = await serveControl(socket, { "/api": (body) => apiOverControl(routes.local, body) });
  const said: string[] = [];
  try {
    const cli = createLoginService(base);
    const deps: ServiceCommandDeps = {
      call: async (method, path, body, timeoutMs) => {
        const answer = await callControlOnce<ApiAnswer>(socket, "/api", { method, path, ...(body === undefined ? {} : { body }) } satisfies ApiCall, { timeoutMs });
        return "absent" in answer ? "absent" : { status: answer.result.status, body: answer.result.body };
      },
      local: () => cli, state: async () => "running", asking: { interactive: false, ask: async () => "" },
      say: (text) => said.push(text), sayJson: () => {}, exitCode: (code) => said.push(`exit ${code}`), wait: (ms) => Bun.sleep(Math.min(ms, 5)),
    };
    await runService("service", ["install"], { yes: true }, deps);
    expect(machine.stops).toEqual(["stop"]);
    expect(machine.file).toBe(serviceUnit({ manager: "launchd", home: HOME, house: base.house }).text);
    expect(said.slice(0, 3)).toEqual([`✓ installed ${FILE}`, "✓ this Household stops now and starts again under the service in a minute or two; its bots keep running", "✓ Household runs under its login service (pid 901)"]);
    expect(said).not.toContain("exit 1");
  } finally { await server.stop(); }
});
