import { z } from "zod";
import { HouseholdError } from "../core/errors";
import type { MailConnectors } from "./mail-connectors";
import { tabled, type RouteEntry } from "./route-table";
import { mailWritePolicy } from "../core/mail-connectors";
import type { ConnectorSummary } from "../core/connectors";

/** Every request this router answers (`tabled`: nothing else reaches it); a credential-scan test enumerates it. */
export const MAIL_CONNECTOR_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/connectors\/mail$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/mail$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/mail\/test$/ },
  { method: "PUT", pattern: /^\/api\/houses\/[^/]+\/connectors\/mail\/(?!test$)[^/]+$/ },
  { method: "DELETE", pattern: /^\/api\/houses\/[^/]+\/connectors\/mail\/(?!test$)[^/]+$/ },
];

export function mailConnectorRoutes(connectors: MailConnectors) {
  const summary = (house: string): ConnectorSummary => ({
    // plugin-ids: the core-side connector kind of Email connections, not plugin Mail (it reads mailboxes as inboxes only)
    kind: "mail", label: "Email", ready: true, connect: "form",
    accounts: connectors.list(house).connections.map((c) => ({ id: c.id, account: c.email, bots: c.pets, access: mailWritePolicy(c), ...(c.accessRevision ? { accessRevision: c.accessRevision } : {}), needsReconnect: false })),
  });
  return Object.assign(tabled(MAIL_CONNECTOR_ROUTES, async (request: Request): Promise<Response | undefined> => {
    const match = /^\/api\/houses\/([^/]+)\/connectors\/mail(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(new URL(request.url).pathname);
    if (!match) return;
    const house = decodeURIComponent(match[1]!), action = match[2], target = match[3];
    const body = async () => { try { return await request.json(); } catch { throw new HouseholdError("Invalid JSON body"); } };
    const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
    if (!action && request.method === "GET") return json(connectors.list(house));
    if (!action && request.method === "POST") return json(await connectors.save(house, await body()));
    if (action === "test" && !target && request.method === "POST") {
      const parsed = z.strictObject({ id: z.uuid().optional(), config: z.unknown() }).safeParse(await body());
      if (!parsed.success) throw new HouseholdError("Invalid mail test request");
      return json(await connectors.test(house, parsed.data.config, parsed.data.id));
    }
    // An email waiting for approval is decided where every approval is (`/api/approvals`), never here.
    if (action && !target && action !== "test") {
      if (request.method === "PUT") {
        // Its bots and access as the form was shown them (`accessRevision`), beside its settings.
        const given: unknown = await body();
        const { accessRevision: seen, ...input } = given !== null && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : {};
        if (seen !== undefined && typeof seen !== "string") throw new HouseholdError("accessRevision: the one listed with the connection");
        return json(await connectors.save(house, given !== null && typeof given === "object" && !Array.isArray(given) ? input : given, decodeURIComponent(action), seen));
      }
      if (request.method === "DELETE") { connectors.disconnect(house, decodeURIComponent(action)); return json({ ok: true }); }
    }
    return new Response(null, { status: 405 });
  }), { summary });
}
