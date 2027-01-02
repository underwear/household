import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { createHash, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import type { ConnectorWritePolicy } from "../core/connector-write-policy";
import { CONNECTOR_MARK, guardedConnectorList } from "../core/connector-lists";
import { ACCESS_CHANGED, accessRevision, BindingsUnavailable, type ConnectorBindings } from "./connector-host";
import { ChangedSince } from "../infra/config-store";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import { inboxFileName } from "../core/attachment";
import { WHATSAPP_FAIL_CLOSED, whatsappAccessSchema, whatsappConnectSchema, type WhatsAppConnectionView, type WhatsAppLink, type WhatsAppPairingView, type WhatsAppPollView } from "../core/whatsapp-connectors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { baileysClients, WhatsAppNotConnected, type WhatsAppClient, type WhatsAppClientFactory, type WhatsAppIdentity, type WhatsAppMessageRef } from "../infra/whatsapp/client";
import { boundedText, NAME_MAX, phoneDigits, QUOTE_MAX, whatsappCatalog, whatsappOperation, whatsappApprovalPreview, WHATSAPP_APPROVAL_OPERATIONS, type WhatsAppFileContent, type WhatsAppReactContent, type WhatsAppSendContent, type WhatsAppWire } from "../infra/whatsapp/operations";
import type { WhatsAppStore } from "../infra/whatsapp/store";
import type { ConnectorWrites, DurableWrite } from "./connector-writes";
import { DoneThen, MayHaveHappened, NotDone, type ApprovalBlob, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { TokenBucket } from "./token-bucket";
import type { CallerGate } from "./revocations";

export interface WhatsAppConnectorFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}
const KEY = "house.connectors.whatsapp.v1";
/** WhatsApp's own cap for documents is 2 GB; a bot's file goes through memory, so less. */
const FILE_MAX = 64 * 1024 * 1024;
const PAIRING_MS = 300_000;
/** How long an approved change waits for WhatsApp to take it: a text or reaction, a file (its upload first). */
const SEND_MS = 120_000, FILE_SEND_MS = 600_000;
/**
 * What a change carried out says of itself: sent by Household's linked device, its delivery not confirmed by WhatsApp.
 * Its card says it after «Sent ✓ 08:41; », so it never says «Sent» again.
 */
export const SENT_FROM_DEVICE = "WhatsApp has not confirmed its delivery (it went out from Household's linked device).";
interface Connection {
  id: string; house: string; name?: string; phone: string; jid: string; account?: string;
  /** The pairing whose keys this connection runs on. */
  auth: string;
  writePolicy: ConnectorWritePolicy; pets: string[]; connectedAt: string; needsReconnect: boolean;
}
/** A linked device, running: a live connection's, or one being paired. */
interface Link { auth: string; connection: string; client: WhatsAppClient; status: WhatsAppLink; /** Why it last closed. */ lastClose?: string }
interface Pairing {
  house: string; binding: string; name?: string; pets: string[]; writePolicy: ConnectorWritePolicy;
  /** The bots chosen, each as it was then (`chosenIncarnations`). */
  chosen: ReadonlyMap<string, string | undefined>;
  /** The connection paired again, if any. */
  target?: string; phone?: string; link: Link; expires: number; timer: ReturnType<typeof setTimeout>;
  qr?: string; code?: string; codeAsked?: boolean; connected?: string; error?: string;
  /** The bots chosen it was not given to as it was paired, and why (the owner is told). */
  skipped?: { bot: string; why: string }[];
}

/** What a `WhatsAppConnectors` works with besides its store: the accounts' keys and history, the rest with defaults. */
export interface WhatsAppConnectorsOptions {
  data: WhatsAppStore;
  files?: WhatsAppConnectorFiles;
  writes?: ConnectorWrites;
  factory?: WhatsAppClientFactory;
  now?: () => number;
  log?: (text: string) => void;
  /** The caller's live incarnation: what a pairing under way binds, and a write is stamped with. */
  incarnation?: (caller: PetIdentity) => string | undefined;
  gate?: CallerGate;
  /** Who uses each connection, and how: Household's records (required: no connector binds anyone on its own). */
  bindings: ConnectorBindings;
}

/**
 * The owner's WhatsApp accounts, each a linked device Household keeps connected on this host. Keys and history stay
 * in Household's database; bots reach them only through the fixed operations, as their grant and access allow.
 */
export class WhatsAppConnectors {
  private houses: House[] = [];
  private links = new Map<string, Link>();
  private pairings = new Map<string, Pairing>();
  private active = new Map<string, AbortController>();
  private budgets = new Map<string, TokenBucket>();
  private started = false;
  private stopped = false;
  private readonly data: WhatsAppStore;
  private readonly files?: WhatsAppConnectorFiles;
  private readonly writes?: ConnectorWrites;
  private readonly factory: WhatsAppClientFactory;
  private readonly now: () => number;
  private readonly log?: (text: string) => void;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  private readonly bindings: ConnectorBindings;
  constructor(private store: KeyValueStore, options: WhatsAppConnectorsOptions) {
    this.data = options.data;
    this.files = options.files;
    this.writes = options.writes;
    this.factory = options.factory ?? baileysClients();
    this.now = options.now ?? Date.now;
    this.log = options.log;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    this.bindings = options.bindings;
    // Its changes asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of WHATSAPP_APPROVAL_OPERATIONS) this.writes.bind(descriptor, this.executorOf(descriptor), this.gate, "core");
  }

  private read(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  /**
   * Its list written: every entry fail-closed with the mark (its bots and access are Household's records'), or nothing
   * written at all (`guardedConnectorList`, p4-design.md N1): an entry naming bots can only be an older Household's.
   */
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(guardedConnectorList("whatsapp", WHATSAPP_FAIL_CLOSED, items))); }
  /** The bots bound to `c` now, each still the bot chosen (its live incarnation): what every call and claim is checked against. */
  private bots(c: Connection) { return this.bindings.bots("whatsapp", c.house, c.id); }
  /** `c`'s access, as its owner chose it (read only with no binding). */
  private policy(c: Connection) { return this.bindings.policy("whatsapp", c.house, c.id); }
  /** The account `c` is, in the owner's words. */
  private accountName(c: Pick<Connection, "name" | "account" | "phone">) { return c.name ?? c.account ?? `+${c.phone}`; }
  private view(c: Connection): WhatsAppConnectionView {
    const link = this.links.get(c.id);
    return {
      id: c.id, name: c.name ?? c.account ?? `+${c.phone}`, phone: `+${c.phone}`, ...(c.account ? { account: c.account } : {}),
      writePolicy: this.policy(c), pets: this.bots(c), connectedAt: c.connectedAt, needsReconnect: c.needsReconnect,
      link: c.needsReconnect ? "offline" : link?.status ?? "offline", ...(link?.status !== "online" && link?.lastClose ? { lastClose: link.lastClose } : {}), ...this.data.counts(c.id),
    };
  }
  private house(name: string) { const h = this.houses.find(h => h.name === name); if (!h) throw new HouseholdError("Workspace not found"); return h; }
  /** The owner's choice of bots, checked: bots it may bind now, or ones bound to it already (`bound`). */
  private pets(house: string, names: string[], bound: readonly string[] = []) {
    const chosen = ownerBindings(this.house(house).pets, names, bound);
    if (!chosen) throw new HouseholdError("Select configured bots from this workspace");
    return chosen;
  }

  /**
   * Starts the saved connections on the first call. On each, a reload: a removed workspace's accounts go (unlinked,
   * forgotten) with its pairings; the bindings of the rest stay as the owner left them (`core/connector-bindings.ts`),
   * and work under way through one stops only when it lost a caller.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const saved = this.read(), kept = saved.filter(c => houses.some(h => h.name === c.house));
    const lost = kept.filter(c => callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), this.bots(c)));
    this.houses = structuredClone(houses);
    // A workspace removed takes its accounts along: unlinked from the phone, keys and kept chats deleted.
    for (const c of saved) if (!kept.includes(c)) { this.abort(c.id); void this.forget(c); }
    for (const c of lost) this.abort(c.id);
    for (const [id, p] of this.pairings) if (!houses.some(h => h.name === p.house)) this.drop(id);
    // Until Household's records can be read and took the older Households' lists in, the list is theirs (its entries may
    // name bots): left as it is, never written (the guard would refuse it, and the reload with it), its stored pairings
    // kept, and no device linked (a link's events write the list): all of it at the first reload after.
    if (!this.bindings.usable()) return;
    this.write(kept);
    if (!this.started && !this.stopped) {
      this.started = true;
      for (const auth of this.data.authOrphans(kept.map(c => c.auth))) this.data.authClear(auth);
    }
    for (const c of kept) if (!c.needsReconnect && !this.links.has(c.id) && !this.stopped) this.startLink(c);
  }
  private startLink(c: Connection) {
    const link: Link = { auth: c.auth, connection: c.id, status: "connecting", client: undefined as unknown as WhatsAppClient };
    this.links.set(c.id, link);
    const events = this.liveEvents(link);
    link.client = this.factory({ auth: c.auth, connection: () => link.connection, store: this.data, log: this.log, events });
  }
  /** What a connected device's events do: a live device asking to be paired, or unlinked, has lost its keys. */
  private liveEvents(link: Link) {
    return {
      qr: () => { if (this.links.get(link.connection) === link) this.loggedOut(link.connection, link); },
      open: (me: WhatsAppIdentity) => this.update(link.connection, item => { if (item.auth === link.auth && me.name) item.account = me.name; }),
      status: (status: WhatsAppLink, reason?: string) => { link.status = status; if (reason) link.lastClose = reason; else if (status === "online") delete link.lastClose; },
      loggedOut: () => this.loggedOut(link.connection, link),
    };
  }
  private loggedOut(id: string, link: Link) {
    link.client.end();
    if (this.links.get(id) === link) this.links.delete(id);
    this.update(id, item => { if (item.auth === link.auth) { item.needsReconnect = true; this.data.authClear(item.auth); } });
    this.abort(id);
    this.log?.(`whatsapp: a connection was unlinked by WhatsApp and needs pairing again`);
  }
  private async forget(c: Connection) {
    const link = this.links.get(c.id);
    this.links.delete(c.id);
    if (link) await Promise.race([link.client.logout(), new Promise(resolve => setTimeout(resolve, 5_000))]).catch(() => {});
    link?.client.end();
    this.data.authClear(c.auth); this.data.clear(c.id);
  }
  private stopLink(id: string) { this.links.get(id)?.client.end(); this.links.delete(id); }
  /**
   * One connection changed in the list (a link's event). Nothing while Household's records can't be used: the list is an
   * older Household's then, and a change must neither throw on the guard nor half apply (keys cleared, list unchanged).
   */
  private update(id: string, change: (c: Connection) => void) {
    if (!this.bindings.usable()) return;
    const items = this.read(), c = items.find(c => c.id === id);
    if (c) { change(c); this.write(items); }
  }

  /** Each with the revision of its bots and access as listed (its settings' save gives it back: `setAccess`'s `seen`). */
  list(house: string) { this.house(house); return { connections: this.read().filter(c => c.house === house).map(c => ({ ...this.view(c), accessRevision: this.accessRevisionOf(c) })) }; }
  /** Of its bots and access, the account it is (its number) and its name: what its settings' save replaces. */
  private accessRevisionOf(c: Connection): string {
    return accessRevision("whatsapp", c.house, { id: c.id, account: c.jid, bots: this.bots(c), access: this.policy(c) }, { name: c.name ?? null, phone: c.phone });
  }

  begin(house: string, input: unknown, binding: string): WhatsAppPairingView {
    if (this.stopped) throw new HouseholdError("Household is stopping");
    const parsed = whatsappConnectSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError(parsed.error.issues[0]?.message.startsWith("a phone") ? "Enter the phone number in international format, like +34600111222" : "Select access and bots for this connection");
    this.house(house);
    const target = parsed.data.connection === undefined ? undefined : this.read().find(c => c.house === house && c.id === parsed.data.connection);
    if (parsed.data.connection !== undefined && !target) throw new HouseholdError("Connection not found");
    // Pairing again keeps the bots bound to it already, though disabled or not placed now.
    const pets = this.pets(house, parsed.data.pets, target && this.bots(target));
    const chosen = chosenIncarnations(pets, pet => this.incarnation({ house, pet }));
    for (const [id, p] of this.pairings) if (p.binding === binding && p.house === house) this.drop(id);
    if (this.pairings.size >= 5) throw new HouseholdError("Too many WhatsApp pairings in progress; retry in a few minutes");
    const id = randomUUID(), auth = randomUUID();
    // A pairing keeps what it sees apart until it is known to be the right account: it never writes into another's history.
    const link: Link = { auth, connection: randomUUID(), status: "connecting", client: undefined as unknown as WhatsAppClient };
    const p: Pairing = {
      house, binding, pets, chosen, writePolicy: parsed.data.writePolicy, link, expires: this.now() + PAIRING_MS, timer: setTimeout(() => this.drop(id), PAIRING_MS),
      ...(parsed.data.name ? { name: parsed.data.name } : {}), ...(parsed.data.connection ? { target: parsed.data.connection } : {}),
      ...(parsed.data.phone ? { phone: phoneDigits(parsed.data.phone) } : {}),
    };
    this.pairings.set(id, p);
    // Once paired, the same device runs on as the connection.
    const live = this.liveEvents(link);
    link.client = this.factory({
      auth, connection: () => link.connection, store: this.data, log: this.log,
      events: {
        qr: qr => {
          if (p.connected) return live.qr();
          if (this.pairings.get(id) !== p) return;
          p.qr = qr;
          if (p.phone && !p.codeAsked) {
            p.codeAsked = true;
            link.client.requestPairingCode(p.phone).then(code => { p.code = code; }, () => { p.error = "WhatsApp did not give a pairing code for this number. Check it, or scan the QR code instead."; });
          }
        },
        open: me => { if (p.connected) live.open(me); else if (this.pairings.get(id) === p) this.paired(id, p, me); },
        status: (status, reason) => { link.status = status; if (reason) link.lastClose = reason; else if (status === "online") delete link.lastClose; },
        loggedOut: () => { if (p.connected) live.loggedOut(); else if (this.pairings.get(id) === p) { p.error = "WhatsApp refused this pairing. Start again."; link.client.end(); } },
        codeExpired: () => { if (!p.connected) { p.codeAsked = false; delete p.code; } },
      },
    });
    return { id, expiresAt: new Date(p.expires).toISOString() };
  }
  /** The phone approved: the pairing becomes a connection (a new one, or the one it pairs again) and keeps running. */
  private paired(id: string, p: Pairing, me: WhatsAppIdentity) {
    const items = this.read();
    const target = items.find(c => c.house === p.house && (p.target ? c.id === p.target : c.phone === me.phone));
    if (p.target && (!target || target.phone !== me.phone)) {
      p.error = target ? `That phone is +${me.phone}, but this connection is +${target.phone}. Scan with the right phone.` : "This connection was removed.";
      // The connection paired again keeps everything; only this stray device and what it saw go.
      void p.link.client.logout().catch(() => {}); this.data.authClear(p.link.auth); this.data.clear(p.link.connection);
      return;
    }
    // The bots it binds, as they are now: still the ones chosen (one deleted or made again meanwhile is not), each one it
    // may bind now or bound to the connection it pairs again; any other is left out, never a stale grant, and the owner
    // is told which and why.
    const placed = workspacePets(this.houses, p.house), of = (pet: string) => this.incarnation({ house: p.house, pet });
    const pets: string[] = [], skipped: { bot: string; why: string }[] = [];
    for (const name of p.chosen.keys()) {
      const same = stillChosen(p.pets, p.chosen, of).includes(name);
      if (!same) skipped.push({ bot: name, why: !p.pets.includes(name) || of(name) === undefined ? "deleted" : "replaced by a new bot under its name" });
      else if (ownerBindings(placed, [name], target && this.bots(target)) === undefined) skipped.push({ bot: name, why: "unavailable: not among the workspace's bots that can be given access now" });
      else pets.push(name);
    }
    // The bots and access chosen go to Household's records alone (N1), first: records that can't take them now end the
    // pairing as one refused (its stray device unlinked), before anything else changes.
    try {
      this.bindings.choose("whatsapp", p.house, target?.id ?? p.link.connection, { account: p.name ?? target?.name ?? me.name ?? target?.account ?? `+${me.phone}`, accountId: me.jid, names: pets, writePolicy: p.writePolicy });
    } catch (error) {
      p.error = error instanceof HouseholdError ? error.message : "Household could not record this connection's bots. Start again.";
      void p.link.client.logout().catch(() => {}); this.data.authClear(p.link.auth); this.data.clear(p.link.connection);
      return;
    }
    if (target) {
      // Its history stays; what this pairing already saw moves to it.
      if (p.link.connection !== target.id) { this.data.moveConnection(p.link.connection, target.id); p.link.connection = target.id; }
      this.abort(target.id);
      // The device it replaces is unlinked from the phone, not left behind as a ghost.
      const old = this.links.get(target.id);
      if (old) { this.links.delete(target.id); if (old.auth !== p.link.auth) void old.client.logout().catch(() => {}).finally(() => old.client.end()); else old.client.end(); }
      if (target.auth !== p.link.auth) this.data.authClear(target.auth);
    }
    if (skipped.length) p.skipped = skipped;
    const c: Connection = {
      id: p.link.connection, house: p.house, phone: me.phone, jid: me.jid, auth: p.link.auth, writePolicy: "disabled", pets: [CONNECTOR_MARK],
      connectedAt: new Date(this.now()).toISOString(), needsReconnect: false,
      ...(p.name ? { name: p.name } : target?.name ? { name: target.name } : {}), ...(me.name ? { account: me.name } : target?.account ? { account: target.account } : {}),
    };
    this.write([...items.filter(i => i !== target), c]);
    p.link.status = "online";
    this.links.set(c.id, p.link);
    p.connected = c.id;
    clearTimeout(p.timer);
    // The finished pairing stays readable for a minute, so the dialog sees it.
    p.timer = setTimeout(() => this.pairings.delete(id), 60_000);
    p.expires = this.now() + 60_000;
  }
  private pairing(house: string, id: string, binding: string) {
    const p = this.pairings.get(id);
    if (!p || p.house !== house || p.binding !== binding) throw new HouseholdError("This WhatsApp pairing expired or belongs to another dashboard; start again");
    return p;
  }
  async poll(house: string, id: string, binding: string): Promise<WhatsAppPollView> {
    const p = this.pairing(house, id, binding);
    if (p.connected) return { status: "connected", connection: p.connected, ...(p.skipped ? { skipped: p.skipped } : {}) };
    if (p.error) { const error = p.error; this.drop(id); return { status: "failed", error }; }
    const qr = p.qr && !p.code ? await QRCode.toDataURL(p.qr, { margin: 1, width: 264, errorCorrectionLevel: "L" }) : undefined;
    return { status: "pending", expiresAt: new Date(p.expires).toISOString(), ...(qr ? { qr } : {}), ...(p.code ? { code: p.code } : {}), ...(!qr && !p.code && p.link.lastClose ? { lastClose: p.link.lastClose } : {}) };
  }
  cancel(house: string, id: string, binding: string) { const p = this.pairing(house, id, binding); if (!p.connected) this.drop(id); }
  /** An unfinished pairing ends: its device, keys and what it saw go. */
  private drop(id: string) {
    const p = this.pairings.get(id);
    if (!p) return;
    this.pairings.delete(id); clearTimeout(p.timer);
    if (p.connected) return;
    this.data.clear(p.link.connection);
    // The phone may have just linked it: unlink, best effort, rather than leave a device behind.
    const client = p.link.client;
    void Promise.race([client.logout(), new Promise(resolve => setTimeout(resolve, 5_000))]).catch(() => {}).finally(() => client.end());
    this.data.authClear(p.link.auth);
  }

  /** `seen`: the revision of its bots and access as the settings were opened on them (`list`'s); refused once they changed since. */
  setAccess(house: string, id: string, input: unknown, seen?: string) {
    const parsed = whatsappAccessSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("bots must be a list of this workspace's bot names");
    this.house(house);
    const items = this.read(), c = items.find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    if (seen !== undefined && this.accessRevisionOf(c) !== seen) throw new ChangedSince(ACCESS_CHANGED);
    const pets = this.pets(house, parsed.data.pets, this.bots(c));
    if (parsed.data.name !== undefined) c.name = parsed.data.name;
    this.bindings.choose("whatsapp", house, id, { account: this.accountName(c), accountId: c.jid, names: pets, writePolicy: parsed.data.writePolicy ?? this.policy(c) });
    if (parsed.data.name !== undefined) this.write(items);
    this.abort(id); return this.view(c);
  }
  /** Unlinks the device at WhatsApp (best effort) and forgets its keys and history. */
  async disconnect(house: string, id: string) {
    this.house(house);
    const items = this.read(), c = items.find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    // What waits for approval on it is cancelled first, saying why (its card, its record, its bot).
    this.writes?.connectionRemoved("whatsapp", house, id, "WhatsApp");
    this.abort(id);
    this.write(items.filter(i => i !== c));
    this.bindings.remove("whatsapp", house, id);
    await this.forget(c);
  }

  /** Whether its connection `id` of workspace `house` is kept now (the start's check of what waited: `connectionGone`). */
  connected(house: string, id: string) { return this.read().some(c => c.house === house && c.id === id); }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), this.bots(c), caller.pet); }
  /** Household's records of who uses each connection read and taken in: else every bot's call is refused, saying why. */
  private recordsReadable() { if (!this.bindings.usable()) throw new BindingsUnavailable(); }
  accounts(caller: PetIdentity) {
    this.recordsReadable();
    return this.read().filter(c => this.usable(caller, c)).map(c => {
      const v = this.view(c);
      return { id: v.id, name: v.name, phone: v.phone, writePolicy: v.writePolicy, link: v.link, needsReconnect: v.needsReconnect, chats: v.chats, messages: v.messages };
    });
  }
  catalog(caller: PetIdentity) { const accounts = this.accounts(caller); return accounts.length ? whatsappCatalog(accounts.some(c => c.writePolicy !== "disabled")) : []; }
  private allowed(caller: PetIdentity, id: string, write = false) {
    this.recordsReadable();
    const c = this.read().find(c => c.id === id && this.usable(caller, c));
    if (!c) throw new HouseholdError("WhatsApp connection unavailable to this bot");
    if (write && this.policy(c) === "disabled") throw new HouseholdError("This WhatsApp account is read only; the owner can choose Ask me first or Full access in Connectors");
    return c;
  }
  private live(c: Connection) {
    if (c.needsReconnect) throw new HouseholdError("WhatsApp unlinked this device; the owner must pair it again in Connectors");
    const link = this.links.get(c.id);
    if (!link || link.status !== "online") throw new HouseholdError("WhatsApp is not connected right now; retry in a minute");
    return link.client;
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string) {
    // A pairing under way binds it no more either.
    for (const p of this.pairings.values()) if (p.house === house) p.pets = p.pets.filter(name => name !== pet);
    for (const id of this.bindings.forget("whatsapp", house, pet)) this.abort(id);
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return this.bindings.names("whatsapp", house); }
  /** The secret values it keeps in its connections: none (a linked device's keys are in its store, never in a message). */
  secretValues(): string[] { return []; }
  private abort(id: string) { this.active.get(id)?.abort(); this.active.delete(id); }
  private seconds(value?: string) { return value ? Math.floor(Date.parse(value) / 1000) : undefined; }
  /** The message a reply or reaction points at, as WhatsApp needs it. */
  private ref(c: Connection, chat: string, id: string): WhatsAppMessageRef {
    const m = this.data.message(c.id, chat, id);
    if (!m) throw new HouseholdError("Message not found in this chat; read the chat first");
    return { chat, id, fromMe: m.fromMe, ...(!m.fromMe && m.senderJid ? { sender: m.senderJid } : {}), text: m.text };
  }

  async request(caller: PetIdentity, id: string, operation: string, input: unknown, signal?: AbortSignal, clientRequestId?: string) {
    const { name, spec, params } = whatsappOperation(operation, input), write = spec.write === true;
    const c = this.allowed(caller, id, write), budgetKey = `${caller.house}/${caller.pet}`;
    if (!this.budgets.has(budgetKey)) this.budgets.set(budgetKey, new TokenBucket(2, 20));
    if (!this.budgets.get(budgetKey)!.take()) throw new HouseholdError("Too many WhatsApp requests; retry shortly");
    const result = (data: unknown) => ({ trust: "external", data });
    switch (name) {
      case "chats.list": {
        const chats = this.data.chats(c.id, { limit: params.limit, ...(params.query ? { query: params.query } : {}), ...(params.before ? { before: this.seconds(params.before) } : {}) });
        return result({ chats, ...(chats.length === params.limit && chats.at(-1)?.last ? { nextBefore: chats.at(-1)!.last } : {}) });
      }
      case "messages.list": {
        const range = { limit: params.limit, before: this.seconds(params.before), after: this.seconds(params.after) };
        const chat = params.chat ? await this.chat(c, params.chat, false) : undefined;
        const messages = chat ? this.data.messages(c.id, chat, range) : this.data.recent(c.id, range);
        const oldest = chat ? messages[0] : messages.at(-1);
        return result({ messages, ...(messages.length === params.limit && oldest ? { nextBefore: oldest.at } : {}) });
      }
      case "messages.search": {
        const chat = params.chat ? await this.chat(c, params.chat, false) : undefined;
        return result({ messages: this.data.search(c.id, { query: params.query, limit: params.limit, ...(chat ? { chat } : {}) }) });
      }
      case "contacts.search": return result({ contacts: this.data.contacts(c.id, params) });
      case "media.download": {
        if (!this.files) throw new HouseholdError("File transfer is unavailable");
        const m = this.data.message(c.id, params.chat, params.messageId);
        if (!m) throw new HouseholdError("Message not found in this chat; read the chat first");
        const kept = this.data.file(c.id, params.chat, params.messageId);
        if (!m.raw && !kept) throw new HouseholdError("This message has no file");
        if (!kept && (m.media?.size ?? 0) > FILE_MAX) throw new HouseholdError(`This file is too large to save (over ${FILE_MAX / 1024 / 1024} MB)`);
        let bytes: Uint8Array;
        try { bytes = kept ?? await this.live(c).download(m.raw!); }
        catch (error) { if (error instanceof HouseholdError) throw error; throw new HouseholdError("WhatsApp could not deliver this file; it may have expired on the sender's phone"); }
        if (bytes.length > FILE_MAX) throw new HouseholdError("This file is too large to save");
        this.allowed(caller, id);
        const path = await this.files.save(caller, inboxFileName(`whatsapp-${m.id}`, { kind: "document", name: m.media?.fileName ?? m.kind, mime: m.media?.mimetype }), bytes);
        return result({ path, kind: m.kind, size: bytes.length, ...(m.media?.mimetype ? { mimetype: m.media.mimetype } : {}) });
      }
    }
    // A change: as the owner, to someone. The card names who it goes to, and always its number or JID on a line of
    // its own (`address`), since a name may be one the other side chose for themselves.
    const to = name === "messages.react" ? params.chat : params.to;
    const digits = phoneDigits(to), lookup = digits ? `${digits}@s.whatsapp.net` : to;
    const addressOf = (jid: string) => (jid.endsWith("@s.whatsapp.net") ? `+${jid.split("@")[0]}` : jid.endsWith("@g.us") ? `group ${jid}` : jid);
    // A name as Household knows it (a saved one, or one the other side chose): none or blank is its number; a long one cut.
    const label = (jid: string) => { const known = this.data.name(c.id, jid)?.trim(); return known ? boundedText(known, NAME_MAX) : addressOf(jid); };
    if (name === "messages.send" && params.replyTo && !this.data.message(c.id, lookup, params.replyTo)) throw new HouseholdError("The message to reply to is not in this chat; read the chat first. Nothing was sent.");
    const review: Record<string, unknown> = {
      to: label(lookup),
      address: addressOf(lookup),
      ...(name === "messages.send" ? { text: params.text, ...(params.replyTo ? { replyTo: boundedText(this.data.message(c.id, lookup, params.replyTo)!.text, QUOTE_MAX) } : {}) } : {}),
      ...(name === "files.send" ? { file: params.path, ...(params.caption ? { caption: params.caption } : {}) } : {}),
      ...(name === "messages.react" ? { emoji: params.emoji || "(remove reaction)", message: this.data.message(c.id, lookup, params.messageId)?.text.slice(0, 200) ?? params.messageId } : {}),
    };
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    /** A file is read once, before the owner sees the card: what is approved is exactly what is sent. */
    let file: { bytes: Uint8Array; name: string; mimetype: string } | undefined;
    const snapshot = async () => {
      if (!this.files) throw new HouseholdError("File transfer is unavailable");
      if (name !== "files.send") throw new HouseholdError("Only files.send sends a file"); // its only caller
      const bytes = await this.files.read(caller, params.path, FILE_MAX);
      const fileName = String(params.path).split(/[/\\]/).pop() || "file";
      file = { bytes, name: fileName, mimetype: Bun.file(fileName).type.split(";")[0] || "application/octet-stream" };
      return { ...review, file: `${fileName} (${file.mimetype}, ${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}…)` };
    };
    const execute = async (s?: AbortSignal) => {
      const current = this.allowed(caller, id, true), client = this.live(current);
      controller.signal.throwIfAborted(); s?.throwIfAborted();
      const chat = await this.chat(current, to, true);
      if (name === "files.send" && !file) await snapshot();
      controller.signal.throwIfAborted(); s?.throwIfAborted();
      try {
        if (name === "messages.send") return result({ sent: true, chat, ...(await client.sendText(chat, params.text, params.replyTo ? this.ref(current, chat, params.replyTo) : undefined)) });
        if (name === "files.send") return result({ sent: true, chat, ...(await client.sendFile(chat, file!, params.caption)) });
        await client.react(chat, this.data.message(current.id, chat, params.messageId) ? this.ref(current, chat, params.messageId) : { chat, id: params.messageId, fromMe: false }, params.emoji);
        return result({ reacted: true, chat });
      } catch (error) {
        if (error instanceof HouseholdError) throw error;
        throw new HouseholdError("WhatsApp request failed. The message may have been sent; read the chat before trying again");
      }
    };
    if (this.policy(c) === "approval" || (clientRequestId !== undefined && this.writes)) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      // Asked for approval: carried out by name from what is approved, whatever run decides it: who it goes to as the
      // owner was shown it, the message it quotes or reacts to as it was then, a file's bytes as its blob.
      const shown = { name: label(lookup), address: addressOf(lookup) };
      /** The message pointed at, as Household has it now: what WhatsApp needs of it. */
      const pointed = (messageId: string) => {
        const m = this.data.message(c.id, lookup, messageId);
        return m ? { m, at: { fromMe: m.fromMe, ...(!m.fromMe && m.senderJid ? { sender: m.senderJid } : {}) } } : undefined;
      };
      const durable: DurableWrite = {
        descriptor: WHATSAPP_APPROVAL_OPERATIONS.find((each) => each.id === name)!, accountId: c.jid,
        prepare: async () => {
          if ("text" in params) {
            const quoted = params.replyTo ? pointed(params.replyTo) : undefined;
            const content: WhatsAppSendContent = { to: params.to, text: params.text, ...(quoted && params.replyTo ? { replyTo: { id: params.replyTo, ...quoted.at, text: boundedText(quoted.m.text, QUOTE_MAX) } } : {}), ...shown };
            return { content, blobs: [], review };
          }
          if ("path" in params) {
            const reviewed = await snapshot();
            const bytes = file!.bytes;
            const blob: ApprovalBlob = { name: file!.name, type: file!.mimetype, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
            const content: WhatsAppFileContent = { to: params.to, path: params.path, ...(params.caption !== undefined ? { caption: params.caption } : {}), ...shown };
            return { content, blobs: [blob], review: reviewed };
          }
          const target = pointed(params.messageId);
          const content: WhatsAppReactContent = { chat: params.chat, messageId: params.messageId, emoji: params.emoji, ...(target ? { target: target.at } : {}), message: String(review.message), ...shown };
          return { content, blobs: [], review };
        },
      };
      return this.writes.run({ caller, gate: this.gate, provider: "whatsapp", connection: id, account: c.name ?? c.account ?? `+${c.phone}`, operation, requireApproval: this.policy(c) === "approval", params, review, label: "WhatsApp", preview: (reviewed) => whatsappApprovalPreview(operation, reviewed), ...(name === "files.send" ? { prepare: snapshot, held: () => file?.bytes.length ?? 0 } : {}), clientRequestId, signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]), validate: () => { this.allowed(caller, id, true); }, execute, durable });
    }
    return execute(signal);
  }
  /** A chat's JID: as given, or the one WhatsApp knows a phone number by (asking it, for a send). */
  private async chat(c: Connection, value: string, resolve: boolean) {
    const digits = phoneDigits(value);
    if (digits === undefined) return value;
    if (digits.length < 6) throw new HouseholdError("Give the phone number in international format, like +34600111222");
    if (!resolve) return `${digits}@s.whatsapp.net`;
    const jid = await this.live(c).resolve(digits).catch(() => { throw new HouseholdError("Could not check this number with WhatsApp; retry shortly"); });
    if (!jid) throw new HouseholdError(`+${digits} is not on WhatsApp`);
    return jid;
  }
  /**
   * How an approved change of `descriptor`'s operation is carried out, from its record alone (`ApprovalContext`): only
   * through the connection it was asked on, still paired with the same account (`accountId`, its JID), for a bot still
   * bound to it with sending allowed.
   */
  private executorOf(descriptor: ApprovalOperationDescriptor): ApprovalExecutor {
    return {
      // Its linked device not online (still connecting after a restart, or to be paired again): not decided now, it
      // waits, as for a connector not working. A connection gone is refused by `authorize` (cancelled).
      unavailable: (context) => {
        const c = this.read().find((item) => item.id === context.connection && item.house === context.house);
        const link = c && this.links.get(c.id);
        return !c || (!c.needsReconnect && link?.status === "online") ? undefined : "WhatsApp is not connected right now: try again in a minute. Nothing was done.";
      },
      authorize: (context) => { this.approvedConnection(context); },
      execute: (context, content, blobs, signal) => this.executeApproved(descriptor, context, content, blobs, signal),
    };
  }
  private approvedConnection(context: ApprovalContext): Connection {
    const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "", true);
    if (c.jid !== context.accountId) throw new HouseholdError("This WhatsApp connection is paired with another account now. Nothing was sent.");
    return c;
  }
  /**
   * An approved change carried out: what it asks of the linked device rebuilt from its content and blob
   * (`descriptor.request`). Nothing asked yet (the device not connected, as after a restart; a number WhatsApp can't
   * look up; the bot's access gone; a stop): `NotDone`. Once the device is asked, a send WhatsApp does not confirm may
   * have happened: Household says so and never retries.
   */
  private async executeApproved(descriptor: ApprovalOperationDescriptor, context: ApprovalContext, content: unknown, blobs: readonly ApprovalBlob[], signal: AbortSignal): Promise<unknown> {
    const request = descriptor.request(content, context.id, blobs) as WhatsAppWire;
    const id = context.connection ?? "";
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    const stopped = AbortSignal.any([controller.signal, signal]);
    let client: WhatsAppClient, chat: string, current: Connection;
    try {
      current = this.approvedConnection(context);
      client = this.live(current);
      chat = await this.chat(current, request.call === "react" ? request.chat : request.to, true);
      // Still allowed after the lookup, and not stopped meanwhile: else nothing is sent.
      current = this.approvedConnection(context);
      client = this.live(current);
      if (stopped.aborted) throw new HouseholdError("Its bot lost its access, or the change was stopped.");
    } catch (error) {
      const words = error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "WhatsApp could not be reached.";
      throw new NotDone(/Nothing was (sent|done)\.$/.test(words) ? words : `${words} Nothing was sent.`);
    }
    const blob = blobs[0];
    if (request.call === "sendFile" && !blob) throw new NotDone("The file to send is missing. Nothing was sent.");
    const send = request.call === "sendText" ? client.sendText(chat, request.text, request.quoted ? { chat, ...request.quoted } : undefined).then((sent) => ({ sent: true, chat, ...sent }))
      : request.call === "sendFile" ? client.sendFile(chat, { bytes: blob!.bytes, name: request.file.name, mimetype: request.file.mimetype }, request.caption).then((sent) => ({ sent: true, chat, ...sent }))
      : client.react(chat, { chat, ...request.target }, request.emoji).then(() => ({ reacted: true, chat }));
    void send.catch(() => undefined);
    // Bounded: a send WhatsApp never confirms ends, its outcome unknown, rather than hold its record under way.
    const timeout = AbortSignal.any([stopped, AbortSignal.timeout(request.call === "sendFile" ? FILE_SEND_MS : SEND_MS)]);
    let abandon!: () => void;
    const abandoned = new Promise<never>((_, reject) => { abandon = () => reject(new Error("not confirmed in time")); timeout.addEventListener("abort", abandon, { once: true }); });
    try {
      const data = await Promise.race([send, abandoned]);
      // Done once this device sent it (Baileys gave it its id); WhatsApp's own receipt is not awaited, and the card says so.
      return new DoneThen({ trust: "external", data }, async () => ({ detail: SENT_FROM_DEVICE }));
    } catch (error) {
      if (error instanceof WhatsAppNotConnected) throw new NotDone("WhatsApp is not connected right now. Nothing was sent.");
      throw new MayHaveHappened("WhatsApp did not confirm it, so it may have been sent: read the chat before sending again. It will not be sent again.");
    } finally {
      timeout.removeEventListener("abort", abandon);
      void abandoned.catch(() => undefined);
    }
  }
  stop() {
    this.stopped = true;
    for (const id of [...this.active.keys()]) this.abort(id);
    for (const id of [...this.pairings.keys()]) this.drop(id);
    for (const id of [...this.links.keys()]) this.stopLink(id);
  }
}
