import { expect, test } from "bun:test";
import type { ServiceView } from "../../src/core/login-service";
import { callControl } from "../../src/infra/control-socket";
import { householdFixture } from "./household-fixture";

const view: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };

test("the real daemon over its control socket: GET /api/service is the login service's status, nothing changes it; /stop is its graceful stop, once it has answered", async () => {
  const f = await householdFixture();
  const stops: string[] = [];
  const daemon = await f.start({ loginService: { status: async () => view }, stopSelf: () => stops.push("stop") });
  try {
    expect(await f.api("GET", "/api/service")).toEqual({ status: 200, body: view });
    expect((await f.api("POST", "/api/service", {}))!.status).toBe(405);
    expect((await f.api("DELETE", "/api/service"))!.status).toBe(405);
    expect(await callControl(f.paths.socket, "/stop")).toEqual({ stopping: true });
    await Bun.sleep(20);
    expect(stops).toEqual(["stop"]);
  } finally { await daemon.stop(); }
}, 30_000);
