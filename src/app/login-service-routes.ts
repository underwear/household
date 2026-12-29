import { z } from "zod";
import type { ServiceOutcome, ServiceView } from "../core/login-service";
import { TakeOverNeeded, type LoginService } from "./login-service";
import { tabled, type RouteEntry } from "./route-table";

/*
 * The admin's "Run Household when you log in" and `house service` with Household running: the login service
 * (app/login-service.ts) as the daemon runs it, inside the very process the service starts or takes over. A removal or
 * a restart that stops this process answers first; what stops it runs after (a detached helper, systemd's jobs).
 */

/** Every request this router answers (`tabled`: nothing else reaches it). */
export const SERVICE_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/service$/ },
  { method: "POST", pattern: /^\/api\/service$/ },
  { method: "DELETE", pattern: /^\/api\/service$/ },
];

/** An install that would stop the Household running outside the service, asked without `takeOver`: 409, with what runs. */
export interface TakeOverAnswer { error: string; takeOver: true; pid: number }

const installBody = z.strictObject({ takeOver: z.boolean().optional() });

export function loginServiceRoutes(service: Pick<LoginService, "status" | "install" | "remove">) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  return tabled(SERVICE_ROUTES, async (request) => {
    if (request.method === "GET") return json((await service.status()) satisfies ServiceView);
    if (request.method === "DELETE") return json((await service.remove()) satisfies ServiceOutcome);
    let body: unknown = {};
    const text = await request.text();
    if (text.trim()) {
      try { body = JSON.parse(text); } catch { return json({ error: "Invalid JSON body" }, 400); }
    }
    const parsed = installBody.safeParse(body);
    if (!parsed.success) return json({ error: "takeOver is true or false" }, 400);
    try {
      return json((await service.install(parsed.data)) satisfies ServiceOutcome);
    } catch (error) {
      if (error instanceof TakeOverNeeded) return json({ error: error.message, takeOver: true, pid: error.pid } satisfies TakeOverAnswer, 409);
      throw error;
    }
  });
}
