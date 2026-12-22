/**
 * The connector registry: every kind of connector the daemon runs, each built here from the dependencies they share,
 * and seen by the daemon only as a `Connector`. A kind's name belongs here and in its own modules
 * (`app/<kind>-connector…`), not in the daemon.
 */
import type { ConnectorSummary } from "../core/connectors";
import type { House } from "../core/household";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { WhatsAppStore } from "../infra/whatsapp/store";
import type { ConnectorProvider, ConnectorWrites } from "./connector-writes";
import type { CallerGate } from "./revocations";
import { GoogleConnectors } from "./google-connectors";
import { googleConnectorRoutes } from "./google-connector-routes";
import { googleConnectorTools } from "./google-connector-tools";
import { MailConnectors, type MailApproval } from "./mail-connectors";
import { mailConnectorRoutes } from "./mail-connector-routes";
import { mailConnectorTools } from "./mail-connector-tools";
import { MicrosoftConnectors } from "./microsoft-connectors";
import { microsoftConnectorRoutes } from "./microsoft-connector-routes";
import { microsoftConnectorTools } from "./microsoft-connector-tools";
import { SlackConnectors } from "./slack-connectors";
import { slackConnectorRoutes } from "./slack-connector-routes";
import { slackConnectorTools } from "./slack-connector-tools";
import { WhatsAppConnectors } from "./whatsapp-connectors";
import { whatsappConnectorRoutes } from "./whatsapp-connector-routes";
import { whatsappConnectorTools } from "./whatsapp-connector-tools";

/** A kind's admin routes: an answer for its own paths, else undefined; with its summary for `/connectors`. */
export type ConnectorRoutes = ((request: Request) => Promise<Response | undefined>) & { summary?: (house: string) => ConnectorSummary };

/**
 * One kind of connector, as the daemon runs it: what every kind's service does alike. Its accounts are ids only (each
 * kind's view differs; the write tools need no more), and `boundBots` and `forgetBot` are here because the daemon asks
 * them of every kind (a deleted bot's leftovers; its deletion).
 */
export interface Connector {
  provider: ConnectorProvider;
  /** A reload: the workspaces whose agents may act through a connection now. */
  setHouses(houses: House[]): void;
  /** The connections `caller` may use now, by id: what its write tools may name. */
  accounts(caller: PetIdentity): { id: string }[];
  /** Its MCP tools for bots (made afresh on each call). */
  tools(): McpTool<PetIdentity>[];
  routes: ConnectorRoutes;
  /** The bots bound to any connection of the workspace. */
  boundBots(house: string): string[];
  /** A deleted bot: bound to none of its connections; its work and sign-ins under way for it cancelled. */
  forgetBot(house: string, pet: string, incarnation?: string): void;
  stop(): void;
}

/** A connector's way to a bot's home: read a file it names, save one into its inbox, through the bot's handles. */
export interface ConnectorFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}

/** What every kind of connector is built from. */
export interface ConnectorOptions {
  store: KeyValueStore;
  writes: ConnectorWrites;
  /** The caller's live incarnation: what a sign-in under way binds, and a write is stamped with. */
  incarnation: (caller: PetIdentity) => string | undefined;
  /** The admission every connector checks a caller against (`revocations`). */
  gate: CallerGate;
  /** The owner's cards for an email to send. */
  mailApproval: MailApproval;
  /** A new pair of the bots' file stores, for a kind that reads and saves bots' files. */
  files: () => ConnectorFiles;
  /** WhatsApp connections' keys and history; without it, WhatsApp is not offered. */
  whatsapp?: WhatsAppStore;
  log: (text: string) => void;
}

/** A service and what the daemon reaches it by, as a `Connector`. */
function connector<S extends Omit<Connector, "provider" | "tools" | "routes" | "accounts"> & { accounts(caller: PetIdentity): { id: string }[] }>(
  provider: ConnectorProvider, service: S, routes: (service: S) => ConnectorRoutes, tools: (service: S) => McpTool<PetIdentity>[],
): Connector {
  return {
    provider,
    setHouses: (houses) => service.setHouses(houses),
    accounts: (caller) => service.accounts(caller),
    tools: () => tools(service),
    routes: routes(service),
    boundBots: (house) => service.boundBots(house),
    forgetBot: (house, pet, incarnation) => service.forgetBot(house, pet, incarnation),
    stop: () => service.stop(),
  };
}

/**
 * Every kind of connector, in the order they are told of a reload, forget a bot and stop (each on its own: see the
 * daemon's `followCallers`). WhatsApp only with its store.
 */
export function buildConnectors(options: ConnectorOptions): Connector[] {
  const { store, writes, incarnation, gate } = options;
  // Mail and Google share one pair of file stores, Slack and WhatsApp have their own each.
  const mailFiles = options.files();
  const mail = new MailConnectors(store, { files: mailFiles, approval: options.mailApproval, writes, incarnation, gate });
  const microsoft = new MicrosoftConnectors(store, { writes, incarnation, gate });
  const google = new GoogleConnectors(store, { writes, files: mailFiles, incarnation, gate });
  const slack = new SlackConnectors(store, { files: options.files(), writes, incarnation, gate });
  const whatsapp = options.whatsapp ? new WhatsAppConnectors(store, { data: options.whatsapp, files: options.files(), writes, log: options.log, incarnation, gate }) : undefined;
  return [
    connector("google", google, googleConnectorRoutes, googleConnectorTools),
    connector("microsoft", microsoft, microsoftConnectorRoutes, microsoftConnectorTools),
    connector("mail", mail, mailConnectorRoutes, mailConnectorTools),
    connector("slack", slack, slackConnectorRoutes, slackConnectorTools),
    ...(whatsapp ? [connector("whatsapp", whatsapp, whatsappConnectorRoutes, whatsappConnectorTools)] : []),
  ];
}

/** The order the admin and `house connector ls` list the kinds in, and their routes are asked in. */
const LISTING: readonly ConnectorProvider[] = ["google", "slack", "microsoft", "mail", "whatsapp"];
/** The order a bot's tool list has the kinds' tools in. */
const TOOLS: readonly ConnectorProvider[] = ["mail", "whatsapp", "microsoft", "slack", "google"];

const inOrder = (connectors: readonly Connector[], order: readonly ConnectorProvider[]): Connector[] =>
  [...connectors].sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
/** `connectors` in the order they are listed. */
export const listed = (connectors: readonly Connector[]): Connector[] => inOrder(connectors, LISTING);
/** Every connector's tools for bots, in the order of a bot's tool list. */
export const connectorTools = (connectors: readonly Connector[]) => inOrder(connectors, TOOLS).flatMap((connector) => connector.tools());
