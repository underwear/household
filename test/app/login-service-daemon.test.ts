import { expect, test } from "bun:test";
import type { ServiceView } from "../../src/core/login-service";
import { resolve } from "node:path";
import { callControlOnce } from "../../src/infra/control-socket";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { householdFixture } from "./household-fixture";
import { stopRefusal } from "../../src/app/daemon";

const view: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };

test("the real daemon over its control socket: GET /api/service is the login service's status, nothing changes it; /stop is its graceful stop, once it has answered", async () => {
  const f = await householdFixture();
  const stops: string[] = [];
  const daemon = await f.start({ loginService: { status: async () => view }, stopSelf: () => stops.push("stop") });
  // This process holds the state folder's lock, as `house start` does (a test's daemon takes none of its own).
  const lock = await holdInstanceLock(f.paths.stateDir);
  try {
    expect(await f.api("GET", "/api/service")).toEqual({ status: 200, body: view });
    expect((await f.api("POST", "/api/service", {}))!.status).toBe(405);
    expect((await f.api("DELETE", "/api/service"))!.status).toBe(405);
    // The stop is the control socket's alone (`house stop`, `house service install`): no /api route, so the admin and a
    // bot's tools never reach it.
    for (const path of ["/api/stop", "/api/daemon/stop", "/api/service/stop"]) expect((await f.api("POST", path, {}))!.status).toBe(404);
    expect(stops).toEqual([]);
    // GPT P, P2: only the Household confirmed: its pid and its folders; another refuses (409) before anything stops.
    const own = { pid: process.pid, configFile: resolve(f.paths.configFile), stateDir: resolve(f.paths.stateDir) };
    for (const [asked, refusal] of [
      [undefined, "daemon: which Household to stop wasn't said: nothing was stopped"],
      [{ ...own, pid: process.pid + 1 }, `daemon: a different Household is running (pid ${process.pid}) than the one confirmed (pid ${process.pid + 1}): nothing was stopped`],
      [{ ...own, started: "2001-01-01T00:00:00.000Z" }, `daemon: a different Household is running (pid ${process.pid}) than the one confirmed (pid ${process.pid}): nothing was stopped`],
      [{ ...own, configFile: "/elsewhere/household.yaml" }, `daemon: this Household runs with config ${own.configFile} and state ${own.stateDir}, not the ones asked for (/elsewhere/household.yaml, ${own.stateDir}): nothing was stopped`],
    ] as const) {
      expect(await callControlOnce(f.paths.socket, "/stop", asked ?? {}, { timeoutMs: 5_000 }).then(() => "stopped", (error: Error) => error.message)).toBe(refusal);
    }
    await Bun.sleep(20);
    expect(stops).toEqual([]);
    expect(await callControlOnce(f.paths.socket, "/stop", own, { timeoutMs: 5_000 })).toEqual({ result: { stopping: true } });
    await Bun.sleep(20);
    expect(stops).toEqual(["stop"]);
  } finally { lock.release(); await daemon.stop(); }
}, 30_000);

test("GPT minor: a stop request whose lock start this daemon can't check (its own lock unreadable) is refused; one without a start still goes by pid and folders", () => {
  const own = { pid: 4242, configFile: "/c/household.yaml", stateDir: "/s" };
  const asked = { pid: 4242, configFile: "/c/household.yaml", stateDir: "/s" };
  expect(stopRefusal({ ...asked, started: "2026-12-30T10:00:00.000Z" }, own)).toBe("this Household's own lock can't be read, so whether it is the one confirmed (pid 4242) can't be checked: nothing was stopped");
  expect(stopRefusal({ ...asked, started: "2026-12-30T10:00:00.000Z" }, { ...own, started: "2026-12-30T10:00:00.000Z" })).toBeUndefined();
  expect(stopRefusal({ ...asked, started: "2026-12-30T10:00:00.000Z" }, { ...own, started: "2026-12-30T11:00:00.000Z" })).toBe("a different Household is running (pid 4242) than the one confirmed (pid 4242): nothing was stopped");
  expect(stopRefusal(asked, own)).toBeUndefined();
});
