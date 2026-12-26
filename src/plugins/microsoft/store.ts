import type { PluginKv } from "../../plugin-api/index.ts";

/*
 * Microsoft To Do's connections as Household has always kept them: one list in its key-value records
 * (`house.connectors.microsoft.v1`, granted to this plugin, p4-design.md §7.1), tokens and all, so a downgrade finds them
 * where it left them. Which bots use a connection, and how, is Household's (its records): every entry holds the mark in
 * place of its bots and "disabled" as its access (§7.2), and Household refuses to store it otherwise (§2.3).
 */

/** Its list's key, as Household 0.21 and older read it. */
export const CONNECTIONS_KEY = "house.connectors.microsoft.v1";
/** What an entry holds in place of its bots: no bot's name (names are lower-case slugs), so an older Household binds none. */
export const MARK = "(bots are chosen in Household 0.22 or later)";

/** One connection as the list keeps it (the shape Household 0.21's readers dereference). */
export interface Connection {
  id: string;
  house: string;
  /** The account's stable identity (Microsoft Graph's user id). */
  subject: string;
  /** The OAuth client it was signed in with: another one now (the environment changed) needs a new sign-in. */
  clientId: string;
  account: string;
  displayName: string;
  /** Whether Microsoft granted changes (Tasks.ReadWrite), and the owner asked for them at sign-in. */
  writable: boolean;
  /** `[MARK]`: its bots are Household's. */
  pets: string[];
  /** "disabled": its access is Household's. */
  writePolicy: string;
  connectedAt: string;
  needsReconnect: boolean;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

/** The list, read and written whole (one `ctx.kv.set`: a rotated refresh token and its access token land together). */
export function connectionList(kv: PluginKv) {
  return {
    read(): Connection[] {
      const text = kv.get(CONNECTIONS_KEY);
      const parsed: unknown = text === undefined ? [] : JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error("Microsoft To Do's connections can't be read");
      return parsed as Connection[];
    },
    write(items: readonly Connection[]): void { kv.set(CONNECTIONS_KEY, JSON.stringify(items)); },
  };
}
