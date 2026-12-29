import { expect, test } from "bun:test";
import { join } from "node:path";
import { loginServiceRoutes, SERVICE_ROUTES } from "../../src/app/login-service-routes";
import { apiOverControl, type ApiAnswer } from "../../src/app/daemon";
import { webRoutes } from "../../src/app/web-routes";
import { runService, type ServiceCommandDeps } from "../../src/cli/service";
import type { LoginService } from "../../src/app/login-service";
import type { ServiceView } from "../../src/core/login-service";
import { callControlOnce, serveControl } from "../../src/infra/control-socket";
import { tempDir } from "../helpers";

const view: ServiceView = { kind: "ours", installed: true, outdated: false, problems: [], loaded: true, pid: 901, household: { pid: 901, runs: "service" }, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };
const service = { status: async () => view };
const options = { auth: { signedIn: () => false }, host: {} } as unknown as Parameters<typeof webRoutes>[0];

test("the admin only reads it: GET /api/service, and nothing changes it (405)", async () => {
  const routes = loginServiceRoutes(service);
  expect(SERVICE_ROUTES).toEqual([{ method: "GET", pattern: /^\/api\/service$/ }]);
  const answer = (await routes(new Request("http://admin/api/service")))!;
  expect([answer.status, answer.headers.get("cache-control"), await answer.json()]).toEqual([200, "no-store", view]);
  for (const method of ["POST", "DELETE", "PUT"]) expect((await routes(new Request("http://admin/api/service", { method, body: "{}" })))!.status).toBe(405);
  expect(await routes(new Request("http://admin/api/services"))).toBeUndefined();
});

test("behind the admin's sign-in: no session, no status (401); the control socket's own read is the owner's", async () => {
  const api = webRoutes({ ...options, serviceRoutes: loginServiceRoutes(service) });
  expect((await api(new Request("http://127.0.0.1:8780/api/service"), () => {}))!.status).toBe(401);
  expect((await api.local(new Request("http://household/api/service"))).status).toBe(200);
  // An older daemon's routes, without it: 404 (the CLI then looks for itself).
  expect((await webRoutes(options).local(new Request("http://household/api/service"))).status).toBe(404);
});

test("real composition: house service status over a real control socket, to the daemon's /api, the real web routes and the route", async () => {
  const socket = join(tempDir(), "household.sock");
  const routes = webRoutes({ ...options, serviceRoutes: loginServiceRoutes(service) });
  const server = await serveControl(socket, { "/api": (body) => apiOverControl(routes.local, body) });
  const said: string[] = [];
  try {
    const deps = {
      call: async (method: "GET", path: string, body: unknown, timeoutMs: number) => {
        const answer = await callControlOnce<ApiAnswer>(socket, "/api", { method, path, ...(body === undefined ? {} : { body }) }, { timeoutMs });
        return "absent" in answer ? "absent" as const : { status: answer.result.status, body: answer.result.body };
      },
      local: async () => { throw new Error("not looked for here: the running Household answered"); },
      say: (text: string) => said.push(text), note: (text: string) => said.push(`note ${text}`), sayJson: (data: unknown) => said.push(JSON.stringify(data)),
    } as unknown as ServiceCommandDeps;
    await runService("service", ["status"], { json: true }, deps);
    expect(JSON.parse(said[0]!)).toEqual(view);
    // Nothing there: this command's own look (here, its stand-in).
    await server.stop();
    const local = { status: async () => ({ ...view, household: undefined }) } as unknown as LoginService;
    said.length = 0;
    await runService("service", ["status"], {}, { ...deps, local: async () => local });
    expect(said[0]).toBe(`Run Household when you log in: on, starting (pid 901) (launchd, ${view.file})`);
  } finally { await server.stop(); }
});
