import { z } from "zod";
import { HouseholdError } from "../core/errors";
import type { WhatsAppConnectors } from "./whatsapp-connectors";
import { cookieValue, sessionCookieName } from "./web-auth";
import { tabled, type RouteEntry } from "./route-table";
import type { ConnectorSummary } from "../core/connectors";

async function body(request: Request): Promise<unknown> { try { return await request.json(); } catch { throw new HouseholdError("The request body is not valid JSON"); } }
/** webRoutes authenticates the owner; a pairing is also bound to its workspace and browser session. */
/** Every request this router answers (`tabled`: nothing else reaches it); a credential-scan test enumerates it. */
export const WHATSAPP_CONNECTOR_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp\/pair$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp\/poll$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp\/cancel$/ },
  { method: "PATCH", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp\/(?!(?:pair|poll|cancel)$)[^/]+$/ },
  { method: "DELETE", pattern: /^\/api\/houses\/[^/]+\/connectors\/whatsapp\/(?!(?:pair|poll|cancel)$)[^/]+$/ },
];

export function whatsappConnectorRoutes(connectors: WhatsAppConnectors) {
  const summary = (house: string): ConnectorSummary => ({
    kind: "whatsapp", label: "WhatsApp", ready: true, connect: "admin",
    accounts: connectors.list(house).connections.map((c) => ({ id: c.id, account: c.name === c.phone ? c.phone : `${c.name} (${c.phone})`, bots: c.pets, access: c.writePolicy, ...(c.accessRevision ? { accessRevision: c.accessRevision } : {}), needsReconnect: c.needsReconnect })),
  });
  return Object.assign(tabled(WHATSAPP_CONNECTOR_ROUTES, async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url), match = /^\/api\/houses\/([^/]+)\/connectors\/whatsapp(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return;
    const house = decodeURIComponent(match[1]!), action = match[2];
    const binding = cookieValue(request.headers.get("cookie"), sessionCookieName(url.port)) ?? "control-socket";
    const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
    if (!action && request.method === "GET") return json(connectors.list(house));
    if (action === "pair" && request.method === "POST") return json(connectors.begin(house, await body(request), binding));
    if ((action === "poll" || action === "cancel") && request.method === "POST") {
      const parsed = z.strictObject({ id: z.uuid() }).safeParse(await body(request));
      if (!parsed.success) throw new HouseholdError("Invalid WhatsApp pairing ID");
      if (action === "poll") return json(await connectors.poll(house, parsed.data.id, binding));
      connectors.cancel(house, parsed.data.id, binding); return json({ ok: true });
    }
    if (action && !["pair", "poll", "cancel"].includes(action)) {
      if (request.method === "PATCH") {
        // Its bots and access as the settings were shown them (`accessRevision`), beside what changes.
        const given: unknown = await body(request);
        const { accessRevision: seen, ...input } = given !== null && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : {};
        if (seen !== undefined && typeof seen !== "string") throw new HouseholdError("accessRevision: the one listed with the connection");
        return json(connectors.setAccess(house, decodeURIComponent(action), given !== null && typeof given === "object" && !Array.isArray(given) ? input : given, seen));
      }
      if (request.method === "DELETE") { await connectors.disconnect(house, decodeURIComponent(action)); return json({ ok: true }); }
    }
    return new Response(null, { status: 405 });
  }), { summary });
}
