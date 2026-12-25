import { ConnectorBindings, type ConfiguredHouse } from "../../src/app/connector-host";
import { LEGACY_CONNECTOR_ADOPTION, LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import type { KeyValueStore } from "../../src/infra/sqlite-store";
import { CONNECTOR_MARK } from "../../src/core/connector-lists";
import type { ConnectorBindingStore } from "../../src/infra/connector-binding-store";

/**
 * Household's records of who uses each connection, kept in `store` (a database's, so a restart over the same files keeps
 * them), taken in already; each name's live incarnation `of` it, or its own (`<house>/<name>`) when `of` knows none.
 */
export function recordedBindings(store: { connectorBindings: ConnectorBindingStore }, of?: (house: string, name: string) => string | undefined): ConnectorBindings {
  const current = (house: string, name: string) => of?.(house, name) ?? `${house}/${name}`;
  return new ConnectorBindings(store.connectorBindings, { current, dormant: () => undefined, ensure: current }, { adopted: true });
}

/**
 * The same records, as a start makes them: what the lists of an older Household hold taken in first (re-adoption, as
 * the daemon's first reload does), for the workspaces `houses` as configured.
 */
export function adoptedBindings(store: KeyValueStore & { connectorBindings: ConnectorBindingStore }, houses: readonly ConfiguredHouse[], of?: (house: string, name: string) => string | undefined): ConnectorBindings {
  const current = (house: string, name: string) => of?.(house, name) ?? `${house}/${name}`;
  const bindings = new ConnectorBindings(store.connectorBindings, { current, dormant: () => undefined, ensure: current });
  bindings.adopt(store, { shapes: LEGACY_CONNECTOR_LISTS, adopted: LEGACY_CONNECTOR_ADOPTION }, houses);
  return bindings;
}

/*
 * A connection of each of the five legacy connector lists as v0.21 wrote one, its binding fields fail-closed with the
 * mark, and copies of v0.21's readers of those lists (`git show v0.21.0:src/app/<kind>-connectors.ts`: each kind's
 * `view`, the reads of `setHouses`, `boundBots` and `secretValues`), to show what a v0.22 writer leaves never crashes
 * them and binds no bot.
 */

export const V021_ENTRIES: Record<string, Record<string, unknown>> = {
  google: { id: "g1", house: "work", email: "me@example.org", services: ["gmail"], writable: [], pets: [CONNECTOR_MARK], writePolicy: "disabled", connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false, subject: "s-1", accessToken: "at-1", refreshToken: "rt-1", expiresAt: 1 },
  microsoft: { id: "m1", house: "work", account: "me@example.org", displayName: "Me", writable: false, pets: [CONNECTOR_MARK], writePolicy: "disabled", connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false, subject: "s-2", clientId: "c-1", accessToken: "at-2", refreshToken: "rt-2", expiresAt: 1 },
  whatsapp: { id: "w1", house: "work", phone: "15550001111", jid: "15550001111@s.whatsapp.net", auth: "a-1", pets: [CONNECTOR_MARK], writePolicy: "disabled", connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false },
  slack: { id: "s1", house: "work", teamId: "T1", team: "Team", userId: "U1", user: "me", scopes: ["search:read"], pets: [CONNECTOR_MARK], writePolicy: "disabled", allowWrite: false, connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false, token: "xoxp-1" },
  mail: { id: "e1", house: "work", revision: "r1", connectedAt: "2026-12-01T00:00:00.000Z", title: "Mail", email: "me@example.org", displayName: "", imap: { host: "imap.example.org", port: 993, username: "me", password: "pw" }, draftsFolder: "Drafts", trashFolder: "Trash", sendPolicy: "disabled", allowManage: false, pets: [CONNECTOR_MARK] },
};

/** What v0.21 read with a bare JSON.parse: untyped. */
type Entry = Record<string, any>;

/** v0.21's reads of each list: its views, its bots bound, its secret values. Throws as v0.21 would. */
export const V021_READERS: Record<string, (list: Entry[]) => { views: unknown[]; bound: string[]; secrets: unknown[] }> = {
  google: (list) => ({
    views: list.map((c) => ({ writePolicy: c.writePolicy ?? (c.writable?.length ? "auto" : "disabled"), id: c.id, email: c.email, services: [...c.services], writable: [...(c.writable ?? [])], pets: [...c.pets], connectedAt: c.connectedAt, needsReconnect: c.needsReconnect })),
    bound: [...new Set(list.filter((c) => c.house === "work").flatMap((c) => c.pets))],
    secrets: list.flatMap((c) => [c.accessToken, c.refreshToken]),
  }),
  slack: (list) => ({
    views: list.map((c) => ({ id: c.id, teamId: c.teamId, team: c.team, userId: c.userId, user: c.user, scopes: [...c.scopes], pets: [...c.pets], allowWrite: c.allowWrite === true, connectedAt: c.connectedAt, needsReconnect: c.needsReconnect })),
    bound: [...new Set(list.filter((c) => c.house === "work").flatMap((c) => c.pets))],
    secrets: list.flatMap((c) => [c.token, c.refreshToken].filter(Boolean)),
  }),
  microsoft: (list) => ({
    views: list.map((c) => ({ id: c.id, account: c.account, displayName: c.displayName, writable: c.writable, pets: [...c.pets], connectedAt: c.connectedAt, needsReconnect: c.needsReconnect || c.clientId !== "c-1" })),
    bound: [...new Set(list.filter((c) => c.house === "work").flatMap((c) => c.pets))],
    secrets: list.flatMap((c) => [c.accessToken, c.refreshToken]),
  }),
  mail: (list) => ({
    views: list.map((c) => {
      const { house: _house, revision: _revision, imap, smtp, ...view } = c;
      const { password: _password, ...inbound } = imap;
      const outbound = smtp && (({ password: _p, ...rest }) => rest)(smtp);
      return structuredClone({ ...view, imap: inbound, ...(outbound ? { smtp: outbound } : {}) });
    }),
    bound: [...new Set(list.filter((c) => c.house === "work").flatMap((c) => c.pets))],
    secrets: list.flatMap((c) => [c.imap.password, c.smtp?.password].filter(Boolean)),
  }),
  whatsapp: (list) => ({
    views: list.map((c) => ({ id: c.id, name: c.name ?? c.account ?? `+${c.phone}`, phone: `+${c.phone}`, writePolicy: c.writePolicy, pets: [...c.pets], connectedAt: c.connectedAt, needsReconnect: c.needsReconnect })),
    bound: [...new Set(list.filter((c) => c.house === "work").flatMap((c) => c.pets))],
    secrets: [],
  }),
};

/**
 * v0.21's WhatsApp start-up (its first `setHouses`): every stored pairing no kept connection names (`authOrphans`) is
 * cleared, then a link is started (`startLink`) for each connection not needing a reconnect, on its `auth` and `id`.
 * Over `stored` pairings: which were cleared, and the links started.
 */
export function v021WhatsAppStartup(list: Entry[], stored: readonly string[]): { cleared: string[]; links: { auth: unknown; connection: unknown }[] } {
  const named = new Set(list.map((c) => c.auth));
  const cleared = stored.filter((auth) => !named.has(auth));
  const links = list.filter((c) => !c.needsReconnect).map((c) => ({ auth: c.auth, connection: c.id }));
  return { cleared, links };
}
