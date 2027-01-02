import { z } from "zod";
import { adoptedPolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

const name = z.string().trim().min(1).max(64);
const pets = z.array(z.string().min(1).max(64)).max(100);
/** Pairing a new account, or `connection` again (its keys were lost or it was unlinked). `phone` asks for a code instead of a QR. */
export const whatsappConnectSchema = z.strictObject({
  name: name.optional(),
  writePolicy: connectorWritePolicySchema.default("disabled"),
  pets,
  phone: z.string().trim().regex(/^\+?[\d\s()-]{6,24}$/, "a phone number in international format, like +34600111222").optional(),
  connection: z.uuid().optional(),
});
export const whatsappAccessSchema = z.strictObject({ name: name.optional(), pets, writePolicy: connectorWritePolicySchema.optional() });
export type WhatsAppLink = "connecting" | "online" | "offline";
export interface WhatsAppConnectionView {
  id: string;
  /** The owner's name for it; the account's own name or number when they gave none. */
  name: string;
  phone: string;
  account?: string;
  writePolicy: ConnectorWritePolicy;
  pets: string[];
  /** The revision of its bots and access as listed (`GET …/connectors/whatsapp`): its settings' save gives it back. */
  accessRevision?: string;
  connectedAt: string;
  /** WhatsApp unlinked this device: pair again. */
  needsReconnect: boolean;
  link: WhatsAppLink;
  /** Why its last connection closed, while it is not online ("WhatsApp refused this client version (405)"). */
  lastClose?: string;
  chats: number;
  messages: number;
}
export interface WhatsAppConnectorsView { connections: WhatsAppConnectionView[] }
export interface WhatsAppPairingView { id: string; expiresAt: string }
export type WhatsAppPollView =
  | { status: "pending"; qr?: string; code?: string; expiresAt: string; /** Why its last attempt closed, before any QR. */ lastClose?: string }
  | {
    status: "connected"; connection: string;
    /** The bots chosen that it was not given to, and why: deleted, replaced by a new bot under the name, or unavailable. */
    skipped?: { bot: string; why: string }[];
  }
  | { status: "failed"; error: string };

/** A WhatsApp connection's entry in Household 0.21's list, as every writer leaves it from 0.22 on (§7.2). */
export const WHATSAPP_FAIL_CLOSED: FailClosedShape = { fields: { writePolicy: "disabled" }, types: { id: "string", house: "string", phone: "string", jid: "string", auth: "string", connectedAt: "string", needsReconnect: "boolean" } };

/** What an entry an older Household wrote binds: its bots and its `writePolicy` (read only when it has none). */
export const whatsappAdopted = (entry: Readonly<Record<string, unknown>>): AdoptedBinding => ({
  names: writtenNames(entry),
  writePolicy: adoptedPolicy(entry.writePolicy, false),
  account: textOf(entry, "name", textOf(entry, "account", `+${textOf(entry, "phone")}`)),
  ...(typeof entry.jid === "string" ? { accountId: entry.jid } : {}),
});
