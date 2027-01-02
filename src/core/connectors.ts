import type { ConnectorWritePolicy } from "./connector-write-policy";
import type { ConnectFlowView } from "./connect-flows";

/**
 * One kind of connector and its accounts in a workspace, in the same words for every interface (the admin and
 * `house connector ls`): each kind's own route module makes it from what it keeps, so nothing outside names a kind.
 */
export interface ConnectorSummary {
  /** Its part of the API's path (`/api/houses/<workspace>/connectors/<kind>`). */
  kind: string;
  label: string;
  /** Whether this Household can connect a new account of it now (its sign-in client is set up). */
  ready: boolean;
  /**
   * How a new account is connected: `form` (its settings and password sent, from any interface), `admin` (the provider's
   * own sign-in page or a QR code: the admin), `flows` (a plugin's kind: its connect flows, from any interface).
   */
  connect: "form" | "admin" | "flows";
  accounts: ConnectorAccount[];
  /**
   * A plugin's kind (`connect: "flows"`): the ways it connects an account, each rendered by core in the admin and the
   * CLI alike (p4-design.md §3.3); none while its plugin is off.
   */
  flows?: ConnectFlowView[];
  /** The plugin that provides it. */
  plugin?: string;
  /** Why it can't be used now, in the owner's words: the plugin it needs is off or isn't working. Its accounts are listed from Household's records. */
  needsPlugin?: string;
  /**
   * Why it is not working now, in the owner's words, when it is not (it failed on its own; the others carry on): what
   * failed, and what its bots may do meanwhile. A reload that finds it working again clears it.
   */
  trouble?: string;
  /**
   * Set when the connector itself is not working (it refuses its bots, and cannot be connected to now); unset when only
   * its tools for bots are (`trouble` then says so) or nothing is.
   */
  notWorking?: true;
}

export interface ConnectorAccount {
  id: string;
  /** Which account it is, as its owner knows it (an address, a team and user, a number). */
  account: string;
  bots: string[];
  access: ConnectorWritePolicy;
  /** The revision of its bots and access as shown here: a save of them gives it back (refused once they changed since). */
  accessRevision?: string;
  needsReconnect: boolean;
  /** A plugin's kind's: what a reconnect of it starts from (its reconnect flow's fields). */
  fields?: Record<string, unknown>;
  /**
   * A plugin's kind's: its sign-in at the provider lets nothing be changed (it has services, none of them writable), so
   * whatever its access, bots change nothing through it until it is connected again allowing changes.
   */
  signInReadOnly?: true;
}
