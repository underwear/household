import { connectorAccessSchema, connectorWritePolicy } from "../core/connector-write-policy";
import { HouseholdError } from "../core/errors";
import type { GoogleConnectors } from "./google-connectors";
import { cookieValue, sessionCookieName } from "./web-auth";
import { tabled, type RouteEntry } from "./route-table";
import type { ConnectorSummary } from "../core/connectors";

export const googleOAuthCookieName = (port: string) => `household_google_oauth_${port}`;
export const googleOAuthCookie = (port: string, session: string, clear = false) => `${googleOAuthCookieName(port)}=${clear ? "" : session}; HttpOnly; SameSite=Lax; Path=/api/connectors/google/callback; Max-Age=${clear ? 0 : 600}`;

/** Called only after webRoutes' owner-session authentication (or through its private control socket). */
/** Every request this router answers (`tabled`: nothing else reaches it); a credential-scan test enumerates it. */
export const GOOGLE_CONNECTOR_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/connectors\/google\/callback$/ },
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/connectors\/google$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/connectors\/google\/connect$/ },
  { method: "PATCH", pattern: /^\/api\/houses\/[^/]+\/connectors\/google\/(?!connect$)[^/]+$/ },
  { method: "DELETE", pattern: /^\/api\/houses\/[^/]+\/connectors\/google\/(?!connect$)[^/]+$/ },
];

export function googleConnectorRoutes(connectors: GoogleConnectors) {
  const summary = (house: string): ConnectorSummary => {
    const view = connectors.list(house);
    return { kind: "google", label: "Google", ready: view.ready, connect: "admin",
      accounts: view.connections.map((c) => ({ id: c.id, account: `${c.email} (${c.services.join(", ")})`, bots: c.pets, access: connectorWritePolicy(c.writePolicy, c.writable.length > 0), needsReconnect: c.needsReconnect })) };
  };
  return Object.assign(tabled(GOOGLE_CONNECTOR_ROUTES, async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const binding = cookieValue(request.headers.get("cookie"), sessionCookieName(url.port)) ?? (url.pathname === "/api/connectors/google/callback" ? cookieValue(request.headers.get("cookie"), googleOAuthCookieName(url.port)) : undefined) ?? "control-socket";
    if (url.pathname === "/api/connectors/google/callback") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      try {
        const house = await connectors.finish(url, binding);
        return new Response(null, { status: 303, headers: { location: `/houses/${encodeURIComponent(house)}/connectors?google=connected`, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": googleOAuthCookie(url.port, "", true) } });
      } catch (error) {
        // Fixed plain text: never reflect authorization codes, tokens or provider error details.
        return new Response(error instanceof HouseholdError ? `${error.message}. Return to Household Connectors and try again.` : "Google connection failed. Return to Household Connectors and try again.", { status: 400, headers: { "content-type": "text/plain", "cache-control": "no-store", "set-cookie": googleOAuthCookie(url.port, "", true) } });
      }
    }
    const match = /^\/api\/houses\/([^/]+)\/connectors\/google(?:\/(connect|[^/]+))?$/.exec(url.pathname);
    if (!match) return;
    const house = decodeURIComponent(match[1]!); const action = match[2];
    if (!action && request.method === "GET") return Response.json(connectors.list(house));
    if (action === "connect" && request.method === "POST") {
      const result = connectors.begin(house, await request.json(), url.origin, binding);
      // The dashboard session remains SameSite=Strict. Only this ten-minute, callback-scoped
      // cookie can authenticate a top-level return from Google; it is never accepted by other routes.
      return Response.json(result, { headers: binding === "control-socket" ? {} : { "set-cookie": googleOAuthCookie(url.port, binding) } });
    }
    if (action && action !== "connect" && request.method === "PATCH") {
      const parsed = connectorAccessSchema.safeParse(await request.json());
      if (!parsed.success) throw new HouseholdError("bots must be a list of this workspace's bot names");
      return Response.json(connectors.setPets(house, decodeURIComponent(action), parsed.data.pets, parsed.data.writePolicy));
    }
    if (action && action !== "connect" && request.method === "DELETE") { connectors.disconnect(house, decodeURIComponent(action)); return Response.json({ ok: true }); }
    return new Response(null, { status: 405 });
  }), { summary });
}
