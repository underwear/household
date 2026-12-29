import { expect, test } from "bun:test";
import { loginServiceRoutes, SERVICE_ROUTES } from "../../src/app/login-service-routes";
import { TakeOverNeeded, type ServiceChange } from "../../src/app/login-service";
import { webRoutes } from "../../src/app/web-routes";
import type { ServiceView } from "../../src/core/login-service";

const view: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };
const change = (done: ServiceChange["done"], after?: () => void): ServiceChange => ({ done, words: [done], view, ...(after ? { after } : {}) });

/** The router over a fake service that records what it was asked. */
function router(install: (options: { takeOver?: boolean; pid?: number }) => Promise<ServiceChange> = async () => change("installed")) {
  const asked: string[] = [];
  const service = {
    status: async () => { asked.push("status"); return view; },
    install: async (options: { takeOver?: boolean; pid?: number } = {}) => { asked.push(`install ${JSON.stringify(options)}`); return install(options); },
    remove: async () => { asked.push("remove"); return change("removed"); },
  };
  const routes = loginServiceRoutes(service);
  const call = async (method: string, body?: string) => {
    const response = await routes(new Request("http://admin/api/service", { method, ...(body === undefined ? {} : { body }) }));
    return { status: response!.status, body: await response!.json() };
  };
  return { asked, call, routes, service };
}

test("status, install and remove, the routes it lists and nothing else", async () => {
  const { asked, call, routes } = router();
  expect(SERVICE_ROUTES.map(({ method }) => method)).toEqual(["GET", "POST", "DELETE"]);
  expect(await call("GET")).toEqual({ status: 200, body: view });
  expect((await call("POST", JSON.stringify({ takeOver: true, pid: 77 }))).body.done).toBe("installed");
  expect((await call("POST")).status).toBe(200);
  expect((await call("DELETE")).body.done).toBe("removed");
  expect(asked).toEqual(["status", 'install {"takeOver":true,"pid":77}', "install {}", "remove"]);
  expect((await call("PUT")).status).toBe(405);
  expect(await routes(new Request("http://admin/api/services"))).toBeUndefined();
});

test("a take-over not confirmed for the Household running now is a 409 with its pid; a body it doesn't take is a 400", async () => {
  const { call } = router(async () => { throw new TakeOverNeeded(77); });
  expect(await call("POST", JSON.stringify({ takeOver: true, pid: 76 }))).toEqual({ status: 409, body: { error: "Household is running (pid 77) outside the service. Installing stops it and starts it again under the service (its bots keep running): confirm to go on", takeOver: true, pid: 77 } });
  expect((await call("POST", "{not json")).status).toBe(400);
  expect((await call("POST", JSON.stringify({ takeOver: "yes" }))).status).toBe(400);
  expect((await call("POST", JSON.stringify({ takeOver: true, pid: -1 }))).status).toBe(400);
  expect((await call("POST", JSON.stringify({ takeOver: true, extra: 1 }))).status).toBe(400);
});

test("GPT M10: a change's deferred work rides on its answer (never in its body) and runs once that has been read whole", async () => {
  const ran: string[] = [];
  const { routes } = router(async () => change("installed", () => ran.push("stop")));
  const response = (await routes(new Request("http://admin/api/service", { method: "POST", body: "{}" })))!;
  expect(ran).toEqual([]);
  expect(await response.json()).toEqual({ done: "installed", words: ["installed"], view });
  expect(ran).toEqual(["stop"]);
});

test("behind the admin's sign-in: no session, no change (401); the control socket's own answer is the owner's", async () => {
  const { asked, service } = router(async () => { throw new TakeOverNeeded(77); });
  const options = { auth: { signedIn: () => false }, host: {} } as unknown as Parameters<typeof webRoutes>[0];
  const api = webRoutes({ ...options, serviceRoutes: loginServiceRoutes(service) });
  const request = () => new Request("http://127.0.0.1:8780/api/service", { method: "POST", body: "{}" });
  expect((await api(request(), () => {}))!.status).toBe(401);
  expect(asked).toEqual([]);
  expect((await api.local(request())).status).toBe(409);
  // Without the feature (an older daemon's routes): not there.
  expect((await webRoutes(options).local(request())).status).toBe(404);
  const owner = webRoutes({ ...options, auth: { signedIn: () => true }, serviceRoutes: loginServiceRoutes(service) } as unknown as Parameters<typeof webRoutes>[0]);
  expect((await owner(request(), () => {}))!.status).toBe(409);
});
