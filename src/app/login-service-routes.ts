import { z } from "zod";
import type { ServiceOutcome, ServiceView } from "../core/login-service";
import { answerThen } from "./after-answer";
import { TakeOverNeeded, type LoginService, type ServiceChange } from "./login-service";
import { tabled, type RouteEntry } from "./route-table";

/*
 * The admin's "Run Household when you log in" and `house service` with Household running: the login service
 * (app/login-service.ts) as the daemon runs it, inside the very process the service starts or takes over. A change
 * that stops this process answers first: its work is put on the answer (`answerThen`), and runs once that has gone out.
 */

/** Every request this router answers (`tabled`: nothing else reaches it). */
export const SERVICE_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/service$/ },
  { method: "POST", pattern: /^\/api\/service$/ },
  { method: "DELETE", pattern: /^\/api\/service$/ },
];

/** An install that would hand over a Household running outside the service, not confirmed for it: 409, with its pid to confirm. */
export interface TakeOverAnswer { error: string; takeOver: true; pid: number }

/** `takeOver`: the owner confirmed the hand-over; `pid`: of that Household (a different one running now asks again). */
const installBody = z.strictObject({ takeOver: z.boolean().optional(), pid: z.number().int().positive().optional() });

export function loginServiceRoutes(service: Pick<LoginService, "status" | "install" | "remove">) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  /** The change's answer, and its deferred work on it (never in its body). */
  const answer = ({ after, ...outcome }: ServiceChange) => {
    const response = json(outcome satisfies ServiceOutcome);
    return after ? answerThen(response, after) : response;
  };
  return tabled(SERVICE_ROUTES, async (request) => {
    if (request.method === "GET") return json((await service.status()) satisfies ServiceView);
    if (request.method === "DELETE") return answer(await service.remove());
    let body: unknown = {};
    const text = await request.text();
    if (text.trim()) {
      try { body = JSON.parse(text); } catch { return json({ error: "Invalid JSON body" }, 400); }
    }
    const parsed = installBody.safeParse(body);
    if (!parsed.success) return json({ error: "takeOver is true or false, and pid a process id" }, 400);
    try {
      return answer(await service.install(parsed.data));
    } catch (error) {
      if (error instanceof TakeOverNeeded) return json({ error: error.message, takeOver: true, pid: error.pid } satisfies TakeOverAnswer, 409);
      throw error;
    }
  });
}
