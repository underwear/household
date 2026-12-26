import type { PluginKv } from "../../plugin-api/index.ts";
import type { GoogleService } from "./services.ts";

/*
 * Google's connections as Household has always kept them: one list in its key-value records
 * (`house.connectors.google.v1`, granted to this plugin, p4-design.md §7.1), tokens and all, so a downgrade finds them
 * where it left them. Which bots use a connection, and how, is Household's (its records): every entry holds the mark in
 * place of its bots and "disabled" as its access (§7.2), and Household refuses to store it otherwise (§2.3).
 */

/** Its list's key, as Household 0.21 and older read it. */
export const CONNECTIONS_KEY = "house.connectors.google.v1";
/** What an entry holds in place of its bots: no bot's name (names are lower-case slugs), so an older Household binds none. */
export const MARK = "(bots are chosen in Household 0.22 or later)";

/** One connection as the list keeps it (the shape Household 0.21's readers dereference). */
export interface Connection {
  id: string;
  house: string;
  subject: string;
  email: string;
  services: GoogleService[];
  /** Of `services`, those Google granted changes for. */
  writable: GoogleService[];
  /** `[MARK]`: its bots are Household's. */
  pets: string[];
  /** "disabled": its access is Household's. */
  writePolicy: string;
  connectedAt: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  needsReconnect: boolean;
}

/** The list, read and written whole (one `ctx.kv.set`: a rotated refresh token and its access token land together). */
export function connectionList(kv: PluginKv) {
  return {
    read(): Connection[] {
      const text = kv.get(CONNECTIONS_KEY);
      const parsed: unknown = text === undefined ? [] : JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error("Google's connections can't be read");
      return parsed as Connection[];
    },
    write(items: readonly Connection[]): void { kv.set(CONNECTIONS_KEY, JSON.stringify(items)); },
  };
}
