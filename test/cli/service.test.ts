import { expect, test } from "bun:test";
import { join } from "node:path";
import { restartAfterUpdate, runService, statusLines, waitFor, type ServiceCommandDeps } from "../../src/cli/service";
import { loginServiceRoutes } from "../../src/app/login-service-routes";
import { apiAnswerOf, type ApiCall } from "../../src/app/daemon";
import { TakeOverNeeded, type LoginService } from "../../src/app/login-service";
import type { ServiceOutcome, ServiceView } from "../../src/core/login-service";
import { api } from "../../src/cli/commands";
import { serveControl } from "../../src/infra/control-socket";
import type { DaemonState } from "../../src/cli/background-daemon";
import { tempDir } from "../helpers";

const FILE = "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist";
const off: ServiceView = { installed: false, ours: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: FILE };
const on: ServiceView = { ...off, installed: true, ours: true, loaded: true, pid: 90, household: { pid: 90, runs: "service" } };

/** The CLI's world: a daemon that answers or not, a local service, a terminal; what was said and asked. */
function world(options: { up?: boolean; view?: ServiceView; outcome?: Partial<ServiceOutcome>; interactive?: boolean; answer?: string; states?: DaemonState[]; holders?: (number | undefined)[] } = {}) {
  const said: string[] = [];
  const asked: string[] = [];
  const view = options.view ?? off;
  const outcome = (done: ServiceOutcome["done"]): ServiceOutcome => ({ done, words: [`${done} it`], view, ...options.outcome });
  const local = {
    status: async () => { asked.push("local status"); return view; },
    install: async (given: { takeOver?: boolean } = {}) => { asked.push(`local install ${JSON.stringify(given)}`); return outcome("installed"); },
    remove: async () => { asked.push("local remove"); return outcome("removed"); },
    restart: async () => { asked.push("local restart"); return outcome("restarting"); },
    file: FILE,
  } as unknown as LoginService;
  const states = [...(options.states ?? [])];
  const holders = [...(options.holders ?? [])];
  let clock = 0;
  const deps: ServiceCommandDeps = {
    up: async () => options.up ?? false,
    api: async <T,>(method: string, path: string, body?: unknown) => { asked.push(`api ${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`); return (method === "GET" ? view : outcome(method === "POST" ? "installed" : "removed")) as T; },
    local: () => local,
    state: async () => (states.length > 1 ? states.shift() : states[0]),
    holder: () => (holders.length > 1 ? holders.shift() : holders[0]),
    asking: { interactive: options.interactive ?? false, ask: async (question) => { said.push(`? ${question}`); return options.answer ?? ""; } },
    say: (text) => said.push(text), sayJson: (data) => said.push(JSON.stringify(data)),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, said, asked };
}

test("status: through Household when it answers, here when it doesn't; --json as it is", async () => {
  const up = world({ up: true, view: on });
  expect(await runService("service", [], {}, up.deps)).toBe(true);
  expect(up.asked).toEqual(["api GET /api/service"]);
  expect(up.said).toEqual(statusLines(on));
  expect(up.said[0]).toBe(`Run Household when you log in: on, running (pid 90) (launchd, ${FILE})`);
  const down = world({ view: off });
  await runService("service", ["status"], { json: true }, down.deps);
  expect(down.asked).toEqual(["local status"]);
  expect(JSON.parse(down.said[0]!)).toEqual(off);
  expect(await runService("services", [], {}, down.deps)).toBe(false);
  await expect(runService("service", ["frobnicate"], {}, down.deps)).rejects.toThrow("unknown command or missing arguments: house service");
});

test("install over a Household running outside the service: asked first (yes by default), refused in a script without --yes", async () => {
  const outside: ServiceView = { ...off, household: { pid: 77, runs: "outside" } };
  const script = world({ up: true, view: outside });
  await expect(runService("service", ["install"], {}, script.deps)).rejects.toThrow("Household is running (pid 77) outside the service: pass --yes to stop it and run it under the service");
  expect(script.asked).toEqual(["api GET /api/service"]);
  const declined = world({ up: true, view: outside, interactive: true, answer: "n" });
  await runService("service", ["install"], {}, declined.deps);
  expect(declined.asked).toEqual(["api GET /api/service"]);
  expect(declined.said).toEqual(["? Household is running (pid 77) in a terminal or in the background. Stop it and run it under the login service? Its bots keep running. [Y/n] ", "Nothing changed."]);
  // Yes: through the running Household, which hands itself over; then waited for, the old pid gone and the new one up.
  const yes = world({ up: true, view: outside, interactive: true, answer: "", outcome: { next: "take-over" }, states: [undefined, "running"], holders: [77, 77, undefined, 91] });
  await runService("service", ["install"], {}, yes.deps);
  expect(yes.asked).toEqual(["api GET /api/service", 'api POST /api/service {"takeOver":true}', "api GET /api/service"]);
  expect(yes.said.slice(1)).toEqual(["✓ installed it", "✓ Household runs under its login service", ...statusLines(outside)]);
  // --yes, with Household not answering: here, with the take-over confirmed.
  const direct = world({ view: outside });
  await runService("service", ["install"], { yes: true }, direct.deps);
  expect(direct.asked.slice(0, 2)).toEqual(["local status", 'local install {"takeOver":true}']);
});

test("remove asks first while the service runs Household (no by default); restart always runs here", async () => {
  const declined = world({ up: true, view: on, interactive: true, answer: "" });
  await runService("service", ["remove"], {}, declined.deps);
  expect(declined.asked).toEqual(["api GET /api/service"]);
  expect(declined.said.at(-1)).toBe("Nothing changed.");
  const yes = world({ up: true, view: on, outcome: { next: "stop" }, states: ["running", undefined] });
  await runService("service", ["remove"], { yes: true }, yes.deps);
  expect(yes.asked).toEqual(["api GET /api/service", "api DELETE /api/service"]);
  expect(yes.said).toEqual(["✓ removed it", "✓ Household stopped"]);
  const restart = world({ up: true, view: on });
  await runService("service", ["restart"], {}, restart.deps);
  expect(restart.asked[0]).toBe("local status");
  expect(restart.asked).toContain("local restart");
  expect(restart.asked.some((each) => each.startsWith("api POST") || each.startsWith("api DELETE"))).toBe(false);
});

test("waiting: progress every 15 s, and plain words when Household doesn't come in time", async () => {
  const slow = world({ states: [undefined], holders: [77] });
  await waitFor("restart", 77, slow.deps);
  expect(slow.said[0]).toBe("Household is stopping (a sign-in renewal may take up to two minutes to save) (15 s)…");
  expect(slow.said.at(-1)).toBe("! Household is still stopping: the service starts it once it has; `house service status` says when");
  const never = world({ states: [undefined], holders: [undefined] });
  await waitFor("start", undefined, { ...never.deps, log: "/Users/a/Library/Logs/household.log" });
  expect(never.said.at(-1)).toBe("! Household hasn't answered yet: its service keeps starting it. `house service status` says what runs; its output: /Users/a/Library/Logs/household.log");
});

test("after house update: the new release's own restart; a release without it (exit 2) restarted with this one's; no service, nothing", async () => {
  const said: string[] = [];
  const ran: string[][] = [];
  const restarted: string[] = [];
  const local = { restart: async () => { restarted.push("local"); return { done: "restarting", words: ["Household restarts through its service"], view: off } as ServiceOutcome; } } as unknown as LoginService;
  const deps = (code: number, installed = true) => ({ installed: async () => installed, run: async (command: string[]) => { ran.push(command); return code; }, local: () => local, say: (text: string) => said.push(text) });
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(0, false))).toBe(false);
  expect(ran).toEqual([]);
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(0))).toBe(true);
  expect(ran).toEqual([["/h/releases/v2/bin/house", "service", "restart"]]);
  expect(await restartAfterUpdate("/h/releases/v1/bin/house", deps(2))).toBe(true);
  expect(restarted).toEqual(["local"]);
  expect(await restartAfterUpdate("/h/releases/v2/bin/house", deps(1))).toBe(true);
  expect(said).toEqual([
    "Restarting Household through its login service…",
    "Restarting Household through its login service…", "✓ Household restarts through its service",
    "Restarting Household through its login service…", "! Household's login service was not restarted: run `house service restart` (`house service status` says what runs)",
  ]);
});

test("over a real control socket: the CLI's api reads the daemon's own /api/service answers, a refused take-over's words too", async () => {
  const dir = tempDir();
  const socket = join(dir, "household.sock");
  let refuse = false;
  const routes = loginServiceRoutes({
    status: async () => on,
    install: async () => { if (refuse) throw new TakeOverNeeded(77); return { done: "already", words: ["already on"], view: on }; },
    remove: async () => ({ done: "removed", words: ["removed"], view: off }),
  });
  const server = await serveControl(socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      const response = (await routes(new Request(`http://household${call.path}`, { method: call.method, ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }) })))!;
      return apiAnswerOf(response.status, await response.text(), response.headers.get("content-type"));
    },
  });
  try {
    const paths = { socket } as Parameters<typeof api>[0];
    expect(await api<ServiceView>(paths, "GET", "/api/service")).toEqual(on);
    expect((await api<ServiceOutcome>(paths, "POST", "/api/service", { takeOver: false })).done).toBe("already");
    refuse = true;
    await expect(api(paths, "POST", "/api/service", {})).rejects.toThrow("Household is running (pid 77) outside the service");
  } finally { await server.stop(); }
});
