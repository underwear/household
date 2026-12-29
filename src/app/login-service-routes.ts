import type { ServiceView } from "../core/login-service";
import type { LoginService } from "./login-service";
import { tabled, type RouteEntry } from "./route-table";

/*
 * The admin's "Run Household when you log in": the login service's status (app/login-service.ts), read only. Turning
 * it on or off is a terminal command (`house service install`, `house service remove`): the CLI is never the process
 * it stops, which the daemon answering this always would be.
 */

/** Every request this router answers (`tabled`: nothing else reaches it). */
export const SERVICE_ROUTES: readonly RouteEntry[] = [{ method: "GET", pattern: /^\/api\/service$/ }];

export function loginServiceRoutes(service: Pick<LoginService, "status">) {
  return tabled(SERVICE_ROUTES, async () => Response.json((await service.status()) satisfies ServiceView, { headers: { "cache-control": "no-store" } }));
}
