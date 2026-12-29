import { expect, test } from "bun:test";
import { loginServiceRoutes, SERVICE_ROUTES } from "../../src/app/login-service-routes";
import { TakeOverNeeded } from "../../src/app/login-service";
import type { ServiceOutcome, ServiceView } from "../../src/core/login-service";

const view: ServiceView = { installed: false, ours: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };
const outcome = (done: ServiceOutcome["done"]): ServiceOutcome => ({ done, words: [done], view });

/** The router over a fake service that records what it was asked. */
function router(install: (options: { takeOver?: boolean }) => Promise<ServiceOutcome> = async () => outcome("installed")) {
  const asked: string[] = [];
  const routes = loginServiceRoutes({
    status: async () => { asked.push("status"); return view; },
    install: async (options = {}) => { asked.push(`install ${JSON.stringify(options)}`); return install(options); },
    remove: async () => { asked.push("remove"); return outcome("removed"); },
  });
  const call = async (method: string, body?: string) => {
    const response = await routes(new Request("http://admin/api/service", { method, ...(body === undefined ? {} : { body }) }));
    return { status: response!.status, body: await response!.json() };
  };
  return { asked, call, routes };
}

test("status, install and remove, the routes it lists and nothing else", async () => {
  const { asked, call, routes } = router();
  expect(SERVICE_ROUTES.map(({ method }) => method)).toEqual(["GET", "POST", "DELETE"]);
  expect(await call("GET")).toEqual({ status: 200, body: view });
  expect((await call("POST", JSON.stringify({ takeOver: true }))).body.done).toBe("installed");
  expect((await call("POST")).status).toBe(200); // no body: no take-over
  expect((await call("DELETE")).body.done).toBe("removed");
  expect(asked).toEqual(["status", 'install {"takeOver":true}', "install {}", "remove"]);
  expect((await call("PUT")).status).toBe(405);
  expect(await routes(new Request("http://admin/api/services"))).toBeUndefined();
});

test("a take-over not confirmed is a 409 the admin and the CLI turn into a question; a body it doesn't take is a 400", async () => {
  const { call } = router(async () => { throw new TakeOverNeeded(77); });
  expect(await call("POST", "{}")).toEqual({ status: 409, body: { error: "Household is running (pid 77) outside the service. Installing stops it and starts it again under the service (its bots keep running): confirm to go on", takeOver: true, pid: 77 } });
  expect((await call("POST", "{not json")).status).toBe(400);
  expect(await call("POST", JSON.stringify({ takeOver: "yes" }))).toEqual({ status: 400, body: { error: "takeOver is true or false" } });
  expect((await call("POST", JSON.stringify({ takeOver: true, extra: 1 }))).status).toBe(400);
});
