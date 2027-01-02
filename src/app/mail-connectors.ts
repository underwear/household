import type { Admission } from "./chat";
import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { adoptCard, botCardHint, repostCards, type ApprovalCardHooks, type AskAgainAt, type ConnectorWrites, type DurableWrite } from "./connector-writes";
import { APPROVAL_STATES, basisOf, DoneThen, MayHaveHappened, NotDone, type AdoptedPost, type ApprovalBlob, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { createHash, randomUUID } from "node:crypto";
import { MAIL_FAIL_CLOSED, mailBindingFields, mailWritePolicy, mailConnectionSchema, mailSendSchema, type MailConnectionInput, type MailConnectionView, type MailConnectorsView, type MailSendInput, type MailSendView } from "../core/mail-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { StoredApproval } from "../infra/approval-store";
import type { KeyValueStore } from "../infra/sqlite-store";
import { mailDriver, mailErrorText, MailTransportError, type MailDelivery, type MailDriver, type MailDriverResult, type MailEnvelope } from "../infra/mail/client";
import { mailCatalog, mailOperation, mailApprovalPreview, MAIL_APPROVAL_OPERATIONS, MAIL_PROVIDER, type MailChangeWire, type MailSendContent, type MailSendWire } from "../infra/mail/operations";
import { chunkedSha256, type ApprovalEnd, type InRunExecutor } from "./approvals";
import { isMailSend, mailCardOf, mailClosing, mailSendOf, sentCopyNote, type MailCardView } from "./mail-approval";
import { TokenBucket } from "./token-bucket";
import type { CallerGate } from "./revocations";
import { CONNECTOR_MARK, guardedConnectorList } from "../core/connector-lists";
import { connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { ACCESS_CHANGED, accessRevision, BindingsUnavailable, type ConnectorBindings } from "./connector-host";
import { ChangedSince } from "../infra/config-store";

const KEY = "house.connectors.mail.v1";
const MAX_ATTACHMENT = 25 * 1024 * 1024, APPROVAL_MS = 10 * 60_000;
/** A request id's key and a message's hash, byte for byte as they always were (p2-design.md §2.4). */
const hash = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
interface Connection extends MailConnectionInput { id: string; house: string; revision: string; connectedAt: string }
/** What is approved of an email sent: its operation (in key space `smtp`). */
const SEND = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === "messages.send")!;
/** What a deleted bot's emails from before incarnations are stamped with: no live incarnation is ever this. */
const RETIRED = "retired";
/** What a refused field of an email is, in the owner's words (the content's own field names). */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  to: "its recipients", cc: "its Cc recipients", bcc: "its Bcc recipients", subject: "its subject", text: "its text",
  from: "the connection's sender address", displayName: "the connection's display name (one line, at most 100 characters)",
  replyHeaders: "the message it answers (its Message-ID or References are too long)", messageId: "its Message-ID", date: "its date",
};
/** What an email sent whose copy could not be appended to Sent says (Household's own words). */
const COPY_FAILED = "SMTP accepted this message, but its Sent copy could not be confirmed. Do not send it again.";
/** An email's message and its files, prepared: what is approved, and sent. */
interface PreparedSend { content: MailSendContent; blobs: ApprovalBlob[] }
export interface MailFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}
export interface MailApproval {
  /**
   * Shows the email as its record's basis has it to the owner; no mail transport here. `hooks`: its presses go through
   * the approvals' service, on the fingerprint the card shows (a card without them answers as before: the service takes
   * the answer it resolves to).
   */
  ask(caller: PetIdentity, send: MailCardView, signal: AbortSignal, at?: Admission, hooks?: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  /**
   * A fresh card for an email asked before a restart, at exactly the place its first card was (`place`), for the same
   * life of its bot; never anywhere else (undefined at once when it can't go there).
   */
  askAgain?(caller: PetIdentity, send: MailCardView, place: AskAgainAt, signal: AbortSignal, hooks: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  /** Where its card belongs, taken as the bot asks (`Chat.admission`): never a turn that starts while the mail is composed. */
  admit?(caller: PetIdentity): Admission;
  /**
   * An email the owner was asked about is over, whichever way: its card says so. `written`: told each card's handle
   * once its end is written on it (nothing then closes it again after a restart).
   */
  settled?(caller: PetIdentity, send: MailCardView, written?: (ref: string) => void): void;
}
/** What a `MailConnectors` works with besides its store: the bots' files, and the rest with defaults. */
export interface MailConnectorsOptions {
  files: MailFiles;
  approval?: MailApproval;
  driver?: MailDriver;
  now?: () => number;
  writes?: ConnectorWrites;
  /** The caller's live incarnation: a send is its bot's, never a bot's made later under its name. */
  incarnation?: (caller: PetIdentity) => string | undefined;
  gate?: CallerGate;
  /** Who uses each connection, and how: Household's records (required: no connector binds anyone on its own). */
  bindings: ConnectorBindings;
}
/**
 * Driver failures before anything reached the mailbox: the connection or its TLS failing before the login, the login
 * refused. A change that failed so did nothing. One that broke once logged in (`session`: a reset, a broken pipe, a TLS
 * failure mid-session) may have reached the mailbox, and is never among these.
 */
const UNREACHED = new Set(["certificate", "certificate-config", "authentication", "starttls", "tls", "connection", "host-not-found", "refused", "refused-local", "unreachable"]);
/** Whether an email's view says it ended. */
const over = (s: MailSendView) => !["preparing", "pending", "sending"].includes(s.state);
/** A composed message's wire form, from the driver's answer to `compose`. */
const composedRaw = (result: MailDriverResult) => ("raw" in result ? result.raw : undefined);
/** What SMTP did, from the driver's answer to `send`: nothing known from any other answer. */
const delivered = (result: MailDriverResult): Partial<MailDelivery> => ("delivery" in result ? result : {});

/** Host credentials and bounded mail operations; agents never receive transport configuration or SMTP access. */
export class MailConnectors {
  private houses: House[] = [];
  private active = new Map<string, AbortController>();
  /** The emails this run's calls wait on, by record id: a replay of one waits on its job. */
  private sending = new Map<string, Promise<MailSendView>>();
  private budgets = new Map<string, TokenBucket>();
  private stopped = false;
  private readonly files: MailFiles;
  private readonly approval?: MailApproval;
  private readonly driver: MailDriver;
  private readonly now: () => number;
  private readonly writes?: ConnectorWrites;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  private readonly bindings: ConnectorBindings;
  constructor(private store: KeyValueStore, options: MailConnectorsOptions) {
    this.files = options.files;
    this.approval = options.approval;
    this.driver = options.driver ?? mailDriver;
    this.now = options.now ?? Date.now;
    this.writes = options.writes;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    this.bindings = options.bindings;
    // Its changes and emails asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of MAIL_APPROVAL_OPERATIONS) this.writes.bind(descriptor, descriptor.keys === "smtp" ? this.sendExecutor() : this.changeExecutor(descriptor), this.gate, "core");
  }
  private connections(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  /**
   * Its list written: every entry fail-closed with the mark (its bots, sending and mailbox changes are Household's
   * records'), or nothing written at all (`guardedConnectorList`, p4-design.md N1).
   */
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(guardedConnectorList("mail", MAIL_FAIL_CLOSED, items))); }
  /** The bots bound to `c` now, each still the bot chosen (its live incarnation): what every call and claim is checked against. */
  private bots(c: Connection) { return this.bindings.bots("mail", c.house, c.id); }
  /** What its owner lets `c`'s bots do: its write policy, sending and mailbox changes (none with no binding). */
  /**
   * The revision of a connection as its owner is shown it to change (`accessRevision`): its bots and every grant
   * (access, sending, mailbox changes), the mailbox it is (its address, its servers and their logins) and its record's
   * own revision (renewed by every save of it): a save or an access change from a view of anything else is refused.
   */
  private accessRevisionOf(c: Connection): string {
    const grant = this.grantOf(c);
    const server = (endpoint: Connection["imap"] | undefined) => endpoint && { host: endpoint.host, port: endpoint.port, username: endpoint.username, security: endpoint.security ?? null };
    return accessRevision("mail", c.house, { id: c.id, account: c.email, bots: this.bots(c), access: grant.writePolicy }, { revision: c.revision, grant, imap: server(c.imap), smtp: server(c.smtp) ?? null });
  }
  private grantOf(c: Pick<Connection, "house" | "id">): { writePolicy: ConnectorWritePolicy; sendPolicy: MailConnectionInput["sendPolicy"]; allowManage: boolean } {
    return { writePolicy: this.bindings.policy("mail", c.house, c.id), ...mailBindingFields(this.bindings.fields("mail", c.house, c.id)) };
  }
  /** The approvals every email goes through: the connectors' shared records and service. */
  private approvals() {
    if (!this.writes) throw new HouseholdError("Sending mail is unavailable in this Household. Nothing was sent.");
    return { store: this.writes.store, service: this.writes.service };
  }
  /** The emails sent through Email connections (of a workspace, of its bot), as kept: stored approvals of their own. */
  private records(filter?: { house: string; agent?: string }): StoredApproval[] {
    return this.writes ? this.writes.store.list(filter).filter(isMailSend) : [];
  }
  private view(c: Connection): MailConnectionView {
    const { house, revision, imap, smtp, ...view } = c;
    const { password: _imapPassword, ...inbound } = imap;
    const outbound = smtp && (({ password, ...rest }) => rest)(smtp);
    return structuredClone({ ...view, ...this.grantOf(c), pets: this.bots(c), imap: inbound, ...(outbound ? { smtp: outbound } : {}) });
  }
  private house(name: string) { const h = this.houses.find(h => h.name === name); if (!h || this.stopped) throw new HouseholdError("Workspace unavailable"); return h; }
  /** The owner's choice of bots, checked: enabled bots it may bind now, or ones bound to it already (`bound`). */
  private pets(house: string, names: string[], bound: readonly string[] = []) {
    const chosen = ownerBindings(this.house(house).pets, names, bound, { enabled: true });
    if (!chosen) throw new HouseholdError("Select enabled bots from this workspace");
    return chosen;
  }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && !this.stopped && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && !this.stopped && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), this.bots(c), caller.pet); }
  /** Household's records of who uses each connection read and taken in: else every bot's call is refused, saying why. */
  private recordsReadable() { if (!this.bindings.usable()) throw new BindingsUnavailable(); }
  accounts(caller: PetIdentity) {
    this.recordsReadable();
    return this.connections().filter(c => this.usable(caller, c)).map(c => { const grant = this.grantOf(c); return { id: c.id, title: c.title, email: c.email, sendPolicy: grant.sendPolicy, writePolicy: grant.writePolicy, allowManage: grant.allowManage, draftsFolder: c.draftsFolder, trashFolder: c.trashFolder }; });
  }
  catalog(caller: PetIdentity) { const accounts = this.accounts(caller); return accounts.length ? mailCatalog(accounts.some(c => c.allowManage && mailWritePolicy(c) !== "disabled")) : []; }
  private allowed(caller: PetIdentity, id: string, manage = false) {
    this.recordsReadable();
    const c = this.connections().find(c => c.id === id && this.usable(caller, c));
    if (!c) throw new HouseholdError("Mail connection unavailable to this bot");
    if (manage && (!this.grantOf(c).allowManage || this.grantOf(c).writePolicy === "disabled")) throw new HouseholdError("Mailbox changes are disabled for this connection");
    return c;
  }
  private accountIdentity(c: Connection) { return hash([c.id, c.imap.host, c.imap.port, c.imap.username]); }
  private signal(id: string, signal?: AbortSignal) {
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    return AbortSignal.any([this.active.get(id)!.signal, ...(signal ? [signal] : [])]);
  }
  private budget(caller: PetIdentity) {
    if (!this.spend(caller)) throw new HouseholdError("Too many mail requests; retry shortly");
  }
  /** One of the caller's mail requests taken from its budget; false (nothing taken) when it has none left now. */
  private spend(caller: PetIdentity): boolean {
    const key = `${caller.house}/${caller.pet}`;
    if (!this.budgets.has(key)) this.budgets.set(key, new TokenBucket(1, 10));
    return this.budgets.get(key)!.take();
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string, incarnation?: string) {
    const touched = this.bindings.forget("mail", house, pet);
    // Each connection it was bound to changed: a new revision (what was approved on it is bound to it as it was).
    const items = this.connections();
    const bound = items.filter(c => c.house === house && touched.includes(c.id));
    // Until this start took the older Households' lists in, the list is theirs: no revision of this one's is written.
    if (!this.bindings.usable()) { for (const c of bound) this.abort(c.id); return this.forgetSends(house, pet, incarnation); }
    for (const c of bound) { c.revision = randomUUID(); this.abort(c.id); }
    // The list and the records together: the records keep the revision written (re-adoption tells an older
    // Household's save by it), so one never moves without the other.
    if (bound.length) this.bindings.atomically(() => {
      this.write(items);
      for (const c of bound) this.bindings.patchFields("mail", house, c.id, { revision: c.revision });
    });
    this.forgetSends(house, pet, incarnation);
  }
  /** A deleted bot's emails: those waiting cancelled, all kept under the deleted incarnation. */
  private forgetSends(house: string, pet: string, incarnation?: string) {
    // Its emails (of the deleted incarnation, and its name's from before incarnations): those waiting are cancelled; one
    // being submitted finishes as it would. All stay in the owner's record, under the deleted incarnation (those from
    // before stamped so): a bot made again under its name never sees them, nor replays them.
    const own = (r: StoredApproval) => r.house === house && r.agent === pet && (r.incarnation === undefined || r.incarnation === incarnation);
    for (const r of this.records({ house, agent: pet })) if (own(r) && (r.state === "preparing" || r.state === "pending")) this.withdraw(r.id, "The requesting bot was deleted.");
    if (this.writes) {
      const store = this.writes.store;
      store.transaction(() => {
        for (const r of this.records({ house, agent: pet })) if (own(r) && r.incarnation === undefined) store.update(r.id, APPROVAL_STATES, { incarnation: incarnation ?? RETIRED }, this.now());
      });
    }
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return this.bindings.names("mail", house); }
  /** The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. */
  secretValues(): string[] { return this.connections().flatMap(c => [c.imap.password, ...(c.smtp?.password ? [c.smtp.password] : [])]); }
  /** A connection changed or went: its emails waiting are cancelled (what was approved is bound to it as it was), its work stops. */
  private abort(id: string) {
    for (const r of this.records()) if (r.connection === id && (r.state === "pending" || r.state === "preparing")) this.withdraw(r.id, "Connection access changed.");
    this.active.get(id)?.abort(); this.active.delete(id);
  }
  /**
   * An email waiting or being prepared withdrawn, saying why: cancelled now, or (being decided) by its decision's own
   * check, before anything is sent.
   */
  private withdraw(id: string, detail: string) {
    const { service } = this.approvals();
    if (!service.cancel(id, detail)) service.withdraw(id);
  }
  /**
   * A reload: a removed workspace's connections go; the bindings of the rest stay as the owner left them
   * (`core/connector-bindings.ts`), and work under way through one stops only when it lost a caller.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const all = this.connections(), kept = all.filter(c => houses.some(h => h.name === c.house));
    const lost = all.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), this.bots(c)));
    this.houses = structuredClone(houses);
    for (const c of lost) this.abort(c.id);
    // Until Household's records can be read and took the older Households' lists in, the list is theirs (its entries may
    // name bots): left as it is, never written (the guard would refuse it, and the reload with it); a removed
    // workspace's connections go at the first reload after.
    if (this.bindings.usable()) this.write(kept);
    for (const r of this.records()) if ((r.state === "preparing" || r.state === "pending") && !this.available({ house: r.house, pet: r.agent })) this.withdraw(r.id, "The requesting bot is no longer available.");
  }
  /** A workspace's connections, and its emails (those under way first, then the newest; at most 100), as their records say. */
  list(house: string): MailConnectorsView {
    this.house(house);
    const sends = this.records({ house }).reverse().flatMap((r) => mailSendOf(r) ?? []).sort((a, b) => Number(over(a)) - Number(over(b)) || b.createdAt.localeCompare(a.createdAt));
    // Each with the revision of its bots and access as listed (a save of it gives it back: `save`'s `seen`).
    return { connections: this.connections().filter(c => c.house === house).map(c => ({ ...this.view(c), accessRevision: this.accessRevisionOf(c) })), sends: sends.slice(0, 100) };
  }
  private input(house: string, input: unknown, old?: Connection): MailConnectionInput {
    const parsed = mailConnectionSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Check mail server, security, sender, permissions and bot settings");
    const value = parsed.data;
    if (value.writePolicy !== undefined) {
      if (value.writePolicy === "disabled") { value.allowManage = false; value.sendPolicy = "disabled"; }
      else if (value.sendPolicy !== "disabled") value.sendPolicy = value.writePolicy;
    }
    value.pets = this.pets(house, value.pets, old && this.bots(old));
    for (const kind of ["imap", "smtp"] as const) {
      const endpoint = value[kind], prior = old?.[kind];
      if (!endpoint) continue;
      // A kept password goes only where it went, trusted as it was: another server, port, user, security mode or trusted
      // certificate takes it again (a certificate of one's own would let a lookalike server read it).
      if (!endpoint.password && prior && endpoint.host === prior.host && endpoint.port === prior.port && endpoint.username === prior.username
        && endpoint.security === prior.security && (endpoint.tlsCertificate ?? "") === (prior.tlsCertificate ?? "")) endpoint.password = prior.password;
      if (!endpoint.password) throw new HouseholdError(`Enter the ${kind.toUpperCase()} password; retained passwords require the same server, port, username and TLS settings`);
    }
    return value;
  }
  async test(house: string, input: unknown, id?: string) {
    this.house(house);
    const old = id ? this.connections().find(c => c.id === id && c.house === house) : undefined;
    if (id && !old) throw new HouseholdError("Mail connection not found");
    await this.driver(this.input(house, input, old), "probe", {});
    return { ok: true, message: "Mail connection verified. No message was sent or changed." };
  }
  /**
   * `seen`: the revision of an existing connection's bots and access as the form was opened on it (`list`'s
   * `accessRevision`): checked right before it is written (after the server is tried), refused once they changed since.
   */
  async save(house: string, input: unknown, id?: string, seen?: string) {
    this.house(house);
    const old = id ? this.connections().find(c => c.id === id && c.house === house) : undefined;
    if (id && !old) throw new HouseholdError("Mail connection not found");
    const config = this.input(house, input, old);
    // The bots chosen, as they are now: one deleted or made again while the server is tried is not bound.
    const chosen = chosenIncarnations(config.pets, pet => this.incarnation({ house, pet }));
    await this.driver(config, "probe", {});
    this.house(house);
    const all = this.connections(), now = old && all.find(c => c.id === old.id && c.house === house);
    config.pets = this.pets(house, stillChosen(config.pets, chosen, pet => this.incarnation({ house, pet })), now && this.bots(now));
    if (old && !all.some(c => c.id === old.id && c.revision === old.revision)) throw new HouseholdError("Connection changed while testing; reopen it");
    if (seen !== undefined && (!now || this.accessRevisionOf(now) !== seen)) throw new ChangedSince(ACCESS_CHANGED);
    if (!old && all.filter(c => c.house === house).length >= 20) throw new HouseholdError("Maximum 20 mail connections per workspace");
    // Its entry fail-closed with the mark, with no write policy of its own; the bots, sending and mailbox changes chosen
    // go to Household's records alone (N1), first: records that can't take them now refuse the save.
    const { writePolicy: _writePolicy, ...settings } = config;
    const c: Connection = { ...settings, pets: [CONNECTOR_MARK], sendPolicy: "disabled", allowManage: false, id: old?.id ?? randomUUID(), house, revision: randomUUID(), connectedAt: old?.connectedAt ?? new Date(this.now()).toISOString() };
    this.bindings.choose("mail", house, c.id, { account: c.email, names: config.pets, writePolicy: mailWritePolicy(config), fields: { sendPolicy: config.sendPolicy, allowManage: config.allowManage, revision: c.revision } });
    if (old) this.abort(old.id);
    this.write([...all.filter(c => c.id !== old?.id), c]);
    return this.view(c);
  }
  /**
   * The owner's choice of a connection's bots and access alone (the generic access route), as a save of its settings
   * would make it: read only turns sending and mailbox changes off; another access is what sending asks, when it sends.
   */
  setAccess(house: string, id: string, pets: string[], policy?: ConnectorWritePolicy) {
    this.house(house);
    const c = this.connections().find(c => c.id === id && c.house === house);
    if (!c) throw new HouseholdError("Mail connection not found");
    const names = this.pets(house, pets, this.bots(c));
    const grant = this.grantOf(c);
    const writePolicy = policy !== undefined ? connectorWritePolicySchema.parse(policy) : grant.writePolicy;
    const fields = writePolicy === "disabled" ? { sendPolicy: "disabled" as const, allowManage: false } : { sendPolicy: grant.sendPolicy === "disabled" ? grant.sendPolicy : writePolicy, allowManage: grant.allowManage };
    this.bindings.choose("mail", house, id, { account: c.email, names, writePolicy, fields: { ...fields, revision: c.revision } });
    this.abort(id);
    return this.view(c);
  }
  disconnect(house: string, id: string) {
    this.house(house);
    const items = this.connections();
    if (!items.some(c => c.house === house && c.id === id)) throw new HouseholdError("Mail connection not found");
    // What waits for approval on it (a change, an email) is cancelled first, saying why (its card, its record, its bot).
    this.writes?.connectionRemoved("mail", house, id, "email");
    this.abort(id); this.write(items.filter(c => c.house !== house || c.id !== id));
    this.bindings.remove("mail", house, id);
  }
  /** Whether its connection `id` of workspace `house` is kept now (the start's check of what waited: `connectionGone`). */
  connected(house: string, id: string) { return this.connections().some(c => c.house === house && c.id === id); }
  async request(caller: PetIdentity, id: string, operation: string, input: unknown, signal?: AbortSignal, clientRequestId?: string) {
    const { params, manage } = mailOperation(operation, input), c = this.allowed(caller, id, manage);
    const account = this.accountIdentity(c);
    if (params.ref && (params.ref as { account: string }).account !== account) throw new HouseholdError("Message reference belongs to a different mail account; search again");
    const queryKey = hash([params.mailbox, params.query, params.searchMode]);
    if (params.cursor && ((params.cursor as { account: string }).account !== account || (params.cursor as { queryKey: string }).queryKey !== queryKey)) throw new HouseholdError("Search cursor belongs to a different account, mailbox or query");
    this.budget(caller);
    const combined = this.signal(id, signal); combined.throwIfAborted();
    const execute = async (combined: AbortSignal) => {
      let data: unknown;
      try {
        let result: MailDriverResult;
        if (operation === "drafts.save") {
          const wire = await this.driver(c, "compose", { ...params, messageId: `<${randomUUID()}@household.local>`, date: new Date(this.now()).toUTCString() }, combined);
          this.allowed(caller, id, true); combined.throwIfAborted();
          result = await this.driver(c, operation, { mailbox: c.draftsFolder, raw: composedRaw(wire) }, combined);
        } else result = await this.driver(c, operation, params, combined);
        data = result;
        if (!manage) { combined.throwIfAborted(); this.allowed(caller, id); }
        if (operation === "messages.search") {
          if (!("items" in result)) throw new Error("not a search page");
          data = { ...result, items: result.items.map(item => ({ ...item, ref: { ...item.ref, account } })), ...(result.next ? { next: { ...result.next, account, queryKey } } : {}) };
        }
        if (operation === "attachments.download") {
          if (!("data" in result)) throw new Error("not an attachment");
          const bytes = Buffer.from(result.data, "base64");
          if (bytes.length > MAX_ATTACHMENT) throw new HouseholdError("Attachment exceeds 25 MiB");
          const name = String(result.filename).replace(/[/\\\x00-\x1f]/g, "_").slice(0, 180) || "attachment";
          const path = await this.files.save(caller, name, bytes);
          combined.throwIfAborted(); this.allowed(caller, id);
          data = { filename: name, contentType: result.contentType, size: bytes.length, path };
        }
        return { trust: "external", data };
      } catch (error) {
        const reason = error instanceof MailTransportError ? error.message : "Mail operation failed or was cancelled.";
        throw new HouseholdError(manage ? `${reason} The mailbox may have changed; inspect it before retrying.` : reason);
      }
    };
    if (manage && (this.grantOf(c).writePolicy === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      const review = { ...params, ...(operation === "messages.trash" ? { destination: c.trashFolder } : {}), ...(operation === "drafts.save" ? { mailbox: c.draftsFolder } : {}) };
      // Asked for approval: carried out by name from what is approved (its parameters, the folder as named now).
      const descriptor = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === operation)!;
      const content = { params, ...(operation === "messages.trash" ? { destination: c.trashFolder } : {}), ...(operation === "drafts.save" ? { mailbox: c.draftsFolder, messageId: `<${randomUUID()}@household.local>`, date: new Date(this.now()).toUTCString() } : {}) };
      const durable: DurableWrite = { descriptor, accountId: this.accountOf(c), prepare: async () => ({ content, blobs: [], review }) };
      return this.writes.run({ caller, gate: this.gate, provider: "mail", connection: id, account: c.email, operation, requireApproval: this.grantOf(c).writePolicy === "approval", params, review, label: "the mailbox", preview: (reviewed) => mailApprovalPreview(operation, reviewed), clientRequestId, signal: combined, validate: () => { this.allowed(caller, id, true); }, execute, durable });
    }
    return execute(combined);
  }
  /**
   * The account an approval is bound to: the mailbox's identity and the connection's revision (a saved change of its
   * server, user, folders or sender makes another): an approval of one is never carried out on another.
   */
  private accountOf(c: Connection) { return `${this.accountIdentity(c)}:${c.revision}`; }
  /**
   * How an approved mailbox change is carried out, from its record alone: only through the connection it was asked on,
   * unchanged since (`accountOf`), for a bot still bound to it with changes allowed; the driver asked what its request
   * rebuilds. Nothing reached the server (stopped, the server not reachable, its login refused): `NotDone`; any other
   * failure may have changed the mailbox.
   */
  private changeExecutor(descriptor: ApprovalOperationDescriptor): ApprovalExecutor {
    const connection = (context: ApprovalContext) => {
      const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "", true);
      if (this.accountOf(c) !== context.accountId) throw new HouseholdError("This mail connection changed since it was asked (its server, account or folders), so the change was not made. Nothing was done.");
      return c;
    };
    return {
      authorize: (context) => { connection(context); },
      execute: async (context, content, _blobs, signal) => {
        const c = connection(context);
        const combined = this.signal(c.id, signal);
        if (combined.aborted) throw new NotDone("Nothing was sent to the mail server: its bot lost its access, or the change was stopped. Nothing was done.");
        const wire = descriptor.request(content, context.id, []) as MailChangeWire;
        let reached = false;
        try {
          let params = wire.params;
          if (wire.compose) {
            const composed = await this.driver(c, "compose", wire.compose, combined);
            connection(context); combined.throwIfAborted();
            params = { ...params, raw: composedRaw(composed) };
          }
          reached = true;
          return { trust: "external", data: await this.driver(c, wire.operation, params, combined) };
        } catch (error) {
          if (!reached || (error instanceof MailTransportError && UNREACHED.has(error.code))) throw new NotDone(`${error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "The change was stopped."} Nothing was done.`);
          throw new HouseholdError(`${error instanceof MailTransportError ? error.message : "Mail operation failed or was cancelled."} The mailbox may have changed; inspect it before retrying.`);
        }
      },
    };
  }
  /** Whether the email is the caller's: its name's, and its incarnation's (one from before incarnations: its name's while it lives). */
  private mine(r: StoredApproval, caller: PetIdentity): boolean {
    return r.house === caller.house && r.agent === caller.pet && (r.incarnation === undefined || r.incarnation === this.incarnation(caller));
  }
  cancelSend(caller: PetIdentity, id: string) {
    const r = this.writes?.store.get(id);
    if (!r || !isMailSend(r)) throw new HouseholdError("Mail send request not found");
    this.allowed(caller, r.connection ?? "");
    if (!this.mine(r, caller)) throw new HouseholdError("Mail send request unavailable to this bot");
    if (r.state !== "preparing" && r.state !== "pending") return { cancelled: false, state: mailSendOf(r)!.state, detail: r.state === "executing" ? "Submission has started; cancellation cannot be guaranteed." : "This request has already ended." };
    this.withdraw(id, "Withdrawn before submission.");
    return { cancelled: true, state: "cancelled" };
  }
  sendStatus(caller: PetIdentity, id?: string) {
    const accounts = this.accounts(caller);
    const service = this.writes?.service;
    return this.records({ house: caller.house, agent: caller.pet }).filter(r => this.mine(r, caller) && (!id || r.id === id) && accounts.some(c => c.id === r.connection)).flatMap((r) => {
      const view = mailSendOf(r);
      if (!view) return [];
      // Waiting with no card up in the owner's chat: said, with where the owner finds it and how its card is resent.
      const card = service?.cardDelivery(r);
      return [card ? { ...view, card: botCardHint(card, "send it again with the same clientRequestId") } : view];
    });
  }
  /** Whether the connection sends nothing now. */
  private sendingOff(c: Connection) { const grant = this.grantOf(c); return grant.sendPolicy === "disabled" || grant.writePolicy === "disabled" || !c.smtp; }
  /**
   * An email to send (p2-design.md §2.2): kept as a stored approval in its own key space (`smtp`), its request id and
   * message hashed as they always were, so a request id used before (even before the records) never sends again. Its
   * message is prepared (the attachments read once, the reply headers, the sender and its display name as the connection
   * has them now, its Message-ID and Date), composed once to be sure it can be, then fingerprinted with what the owner
   * is shown. Asked for approval, it is durable: carried out by name from its record, whatever run decides it; sent
   * without asking (policy `auto`), it is sent now, from this run. The call waits for its end, and answers how it went.
   */
  async sendMessage(caller: PetIdentity, id: string, input: unknown, signal?: AbortSignal): Promise<MailSendView> {
    const at = this.approval?.admit?.(caller);
    const c = this.allowed(caller, id);
    if (this.sendingOff(c)) throw new HouseholdError("Sending is disabled for this mail connection");
    const parsed = mailSendSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Invalid outgoing message; supply recipients, subject, text and a unique clientRequestId");
    const params = parsed.data;
    if (params.replyTo && params.replyTo.account !== this.accountIdentity(c)) throw new HouseholdError("Reply reference belongs to a different mail account; search again");
    const { store, service } = this.approvals();
    const key = hash([caller.house, caller.pet, id, params.clientRequestId]), inputHash = hash(params);
    const prior = store.byKey("smtp", key);
    // Another incarnation's under the same name: never replayed to this one, nothing of it said.
    if (prior && !this.mine(prior, caller)) throw new HouseholdError("clientRequestId was already used; choose a new ID");
    if (prior) {
      if (prior.requestHash !== inputHash) throw new HouseholdError("clientRequestId was already used for a different message; choose a new ID");
      // Under way in this run: the replay waits for it; else it is answered as its record says (waiting, or how it ended).
      const view = mailSendOf(prior);
      if (!view) throw new HouseholdError("clientRequestId was already used; choose a new ID");
      // Asked again while it waits with no card up: its card is resent, never the email (it is sent once, on a decision).
      // Its card resent costs a mail request (none left: not resent, the replay still answered as its record says).
      if (prior.state === "pending" && service.cardDelivery(prior)?.resendable && this.spend(caller)) service.resendCard(prior.id, "bot");
      return this.sending.get(prior.id) ?? view;
    }
    if (store.used("smtp", key)) throw new HouseholdError("clientRequestId was already used; its message history has expired. No message was resent. Inspect Sent before considering a new send.");
    this.budget(caller);
    const asked = this.grantOf(c).writePolicy === "approval";
    const recordId = randomUUID(), created = this.now(), incarnation = this.incarnation(caller);
    // Its bot's admission as it asks (`revocations`): fenced off by a revocation, it is never sent.
    const admitted = this.gate?.admit(caller);
    const context: ApprovalContext = { id: recordId, house: caller.house, agent: caller.pet, ...(incarnation ? { incarnation } : {}), connection: id, accountId: this.accountOf(c), account: c.email };
    /** Sent without asking: from this run, on what it prepared (kept in memory, never as blobs). */
    let prepared: PreparedSend | undefined;
    const inRun: InRunExecutor = {
      authorize: () => {
        this.sendConnection(context);
        if (admitted && this.gate && !this.gate.admitted(admitted)) throw new HouseholdError("Its bot lost its access meanwhile. Nothing was sent.");
      },
      execute: (running) => (prepared ? this.executeSend(context, prepared.content, prepared.blobs, running) : Promise.reject(new NotDone("The email was not prepared. Nothing was sent."))),
    };
    service.create({
      id: recordId, provider: MAIL_PROVIDER, operation: SEND.id, operationVersion: SEND.version, house: caller.house, agent: caller.pet, ...(incarnation ? { incarnation } : {}),
      connection: id, accountId: context.accountId, account: c.email, policy: asked ? "approval" : "auto", durable: asked, keyNamespace: "smtp", idempotencyKey: key, requestHash: inputHash,
      params, fingerprint: "", state: "preparing", cards: [], run: service.run, createdAt: created, updatedAt: created, expiresAt: created + APPROVAL_MS, data: {},
    }, asked ? undefined : inRun, [this.signal(id, signal), ...(admitted ? [admitted.signal] : [])], admitted);
    const job = this.submit(caller, c, context, params, asked, at, (ready) => { prepared = ready; });
    this.sending.set(recordId, job);
    try { return await job; } finally { this.sending.delete(recordId); }
  }
  /**
   * An email's record prepared and put to its owner (asked) or sent (not): what the owner is shown (its preview), its
   * content and its files' hashes fingerprinted in its basis; its files kept as blobs when it waits (counted against the
   * caps first). A preparation that fails, or is withdrawn meanwhile, ends it cancelled, nothing sent.
   */
  private async submit(caller: PetIdentity, c: Connection, context: ApprovalContext, params: MailSendInput, asked: boolean, at: Admission | undefined, keep: (prepared: PreparedSend) => void): Promise<MailSendView> {
    const { store, service } = this.approvals();
    const id = context.id;
    const ended = service.ended(id)!;
    const signal = service.signal(id);
    let abort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined); signal.addEventListener("abort", abort, { once: true }); });
      const prepared = await Promise.race([this.prepareSend(caller, c, id, params, store.get(id)!.createdAt, signal), cancelled]);
      signal.throwIfAborted();
      if (!prepared) throw new HouseholdError("The request was withdrawn. Nothing was submitted.");
      // The connection still as it was asked on, still sending.
      this.sendConnection(context);
      keep(prepared);
      // Its files count against the caps (refused past one, nothing kept); waiting, they are kept apart from the database.
      service.hold(id, prepared.blobs.reduce((total, blob) => total + blob.bytes.length, 0));
      if (asked) service.putBlobs(id, prepared.blobs);
      const blobs = prepared.blobs.map(({ name, type, size, sha256 }) => ({ ...(name !== undefined ? { name } : {}), type, size, sha256 }));
      const basis = basisOf({ provider: MAIL_PROVIDER, operation: SEND.id, operationVersion: SEND.version, house: context.house, agent: context.agent, ...(context.incarnation !== undefined ? { incarnation: context.incarnation } : {}), connection: context.connection, accountId: context.accountId, account: context.account, preview: SEND.preview(prepared.content, blobs)!, content: prepared.content, blobs });
      service.prepared(id, { basis, fingerprint: hash(basis) });
    } catch (error) {
      service.cancel(id, error instanceof HouseholdError ? error.message : "Could not prepare the outgoing message. Nothing was submitted.", error);
      return this.finish(caller, await ended, false);
    } finally { if (abort) signal.removeEventListener("abort", abort); }
    if (!asked) return this.finish(caller, await service.runAuto(id), false);
    if (service.ask(id)) void this.askOwner(caller, id, signal, at);
    return this.finish(caller, await ended, true);
  }
  /**
   * What an email is: its attachments read once (their bytes kept as they were then, whatever the files become), the
   * reply headers of the message it answers, the sender and its display name as the connection has them now, its
   * Message-ID (from its record's id) and Date. Composed once, as it will be sent: one that can't be is never asked for.
   */
  private async prepareSend(caller: PetIdentity, c: Connection, id: string, params: MailSendInput, createdAt: number, signal: AbortSignal): Promise<PreparedSend> {
    const blobs: ApprovalBlob[] = [];
    let total = 0;
    for (const item of params.attachments) {
      const bytes = new Uint8Array(await this.files.read(caller, item.path, MAX_ATTACHMENT));
      total += bytes.length;
      if (total > MAX_ATTACHMENT) throw new HouseholdError("Outgoing attachments exceed 25 MiB in total");
      const type = /^(message|multipart)\//i.test(item.contentType) ? "application/octet-stream" : item.contentType;
      blobs.push({ name: item.filename, type, size: bytes.length, sha256: chunkedSha256(bytes), bytes });
      signal.throwIfAborted();
    }
    const original = params.replyTo ? await this.driver(c, "reply.headers", { ref: params.replyTo }, signal) as MailEnvelope : undefined;
    const parsed = SEND.content.safeParse({
      to: params.to, cc: params.cc, bcc: params.bcc, subject: params.subject, text: params.text, from: c.email, displayName: c.displayName,
      ...(original ? { replyHeaders: { messageId: original.messageId, references: original.references } } : {}),
      messageId: `<${id}@household.local>`, date: new Date(createdAt).toUTCString(),
    });
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? "");
      throw new HouseholdError(`Household can't send this email as it is: ${FIELD_WORDS[field] ?? "part of it"} can't be sent as it is. Nothing was sent.`);
    }
    const content = parsed.data as MailSendContent;
    await this.driver(c, "compose", (SEND.request(content, id, blobs) as MailSendWire).compose, signal);
    return { content, blobs };
  }
  /**
   * Its card, put to the owner: what its record's basis shows; a press goes through the approvals' service on that
   * fingerprint (`hooks.decide`), and a card that answers without it has its answer taken the same way. No card (the bot
   * in no chat, the messenger down): it waits in the admin's Approvals until it expires. A card that could not be put to
   * the owner at all (too long to review in a chat, D-50) ends it now, saying why.
   */
  private async askOwner(caller: PetIdentity, id: string, signal: AbortSignal, at?: Admission): Promise<void> {
    const { store, service } = this.approvals();
    const record = store.get(id), card = record && mailCardOf(record);
    if (!record || !card) return;
    const fingerprint = record.fingerprint;
    let pressed = false;
    const hooks: ApprovalCardHooks = {
      decide: (answer, by) => { pressed = true; return service.decide(id, answer === "approved" ? "approve" : "deny", { via: "chat", ...by, fingerprint }); },
      posted: (posted, tag) => service.cardPosted(id, posted, 0, tag),
      delivery: (attempt) => service.cardAttempt(id, attempt),
      closed: (ref) => service.cardEnded(id, ref),
      askable: () => service.cardAskable(id),
      tag: (where) => service.cardTag(id, where),
    };
    let answer: "approved" | "denied" | undefined, failure: unknown;
    try { answer = await this.approval?.ask(caller, card, AbortSignal.any([signal, service.askingSignal(id)]), at, hooks); }
    catch (error) { failure = error; }
    if ((answer === "approved" || answer === "denied") && !pressed) await service.decide(id, answer === "approved" ? "approve" : "deny", { via: "chat", fingerprint });
    else if (answer === undefined && failure !== undefined) service.cancel(id, failure instanceof HouseholdError ? failure.message : "Approval could not be completed. Nothing was sent.", failure);
    // A card that closed unanswered as its time ran out: expired now, not when its timer comes round.
    else if (answer === undefined) service.expireIfDue(id);
  }
  /** How the bot's call ends: what its record says; still waiting as Household stops, its call is told so. */
  private finish(caller: PetIdentity, end: ApprovalEnd, asked: boolean): MailSendView {
    if ((end.record.state === "pending" || end.record.state === "preparing") && end.error instanceof HouseholdError) throw end.error;
    // Every end of an email the owner was asked about goes on its card.
    const card = asked ? mailCardOf(end.record) : undefined;
    if (card) {
      try { this.approval?.settled?.(caller, card, (ref) => this.writes?.service.cardEnded(end.record.id, ref)); } catch { /* the email's record is what counts */ }
    }
    return mailSendOf(end.record)!;
  }
  /**
   * The connection an email is sent through, as it was asked on: still there, its bot still bound to it, still the same
   * (`accountOf`: a saved change of its server, account, sender, display name or folders makes another), still sending.
   */
  private sendConnection(context: ApprovalContext): Connection {
    const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "");
    if (this.accountOf(c) !== context.accountId) throw new HouseholdError("This mail connection changed since the email was asked for (its server, account, sender or folders), so it was not sent. Nothing was sent.");
    if (this.sendingOff(c)) throw new HouseholdError("Sending is turned off for this mail connection now, so the email was not sent. Nothing was sent.");
    return c;
  }
  /** How an approved email is carried out, from its record alone: by name, whatever run decides it. */
  private sendExecutor(): ApprovalExecutor {
    return {
      authorize: (context) => { this.sendConnection(context); },
      execute: (context, content, blobs, signal) => this.executeSend(context, content as MailSendContent, blobs, signal),
    };
  }
  /**
   * An email sent, from what was approved: composed with its record's id as seed (the same message, byte for byte, as
   * was composed when it was asked), sent to its every recipient (Bcc in the envelope only), then a copy appended to
   * Sent. Nothing reached the server (the connection changed, the bot's access ended, the composition failed, SMTP refused
   * it before its data): `NotDone`. SMTP may have taken it (the driver failed, the data cut off): it may have been sent,
   * never sent again. Accepted, it is done at once (`DoneThen`: a crash while its copy is appended leaves it sent, so it
   * is never asked for again); its copy failing is said on it, never a reason to send again.
   */
  private async executeSend(context: ApprovalContext, content: MailSendContent, blobs: readonly ApprovalBlob[], signal: AbortSignal): Promise<unknown> {
    let c: Connection, raw: string | undefined;
    const wire = SEND.request(content, context.id, blobs) as MailSendWire;
    let combined: AbortSignal | undefined;
    try {
      c = this.sendConnection(context);
      combined = this.signal(c.id, signal);
      combined.throwIfAborted();
      raw = composedRaw(await this.driver(c, "compose", wire.compose, combined));
      this.sendConnection(context); combined.throwIfAborted();
      if (!raw) throw new HouseholdError("The email could not be composed.");
    } catch (error) {
      throw new NotDone(`${error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "The send was stopped: its bot lost its access, or Household is stopping."} Nothing was sent.`);
    }
    let result: Partial<MailDelivery>;
    try { result = delivered(await this.driver(c, "send", { raw, recipients: wire.recipients }, combined)); }
    catch { result = { delivery: "unknown", error: "mail" }; }
    if (result.delivery === "not-sent") throw new NotDone(mailErrorText(result.error ?? "mail"));
    // Nothing was appended to Sent: it can't be found there; a recipient or the server's logs say whether it went.
    if (result.delivery !== "sent") throw new MayHaveHappened("SMTP may have accepted the message. Do not resend it automatically: check with a recipient, or the mail server's logs, before sending it again.");
    // Accepted: never sent again, whatever its copy does.
    if (!c.sentFolder) return { delivery: "sent", sentCopy: "none" };
    const folder = c.sentFolder, signalled = combined;
    return new DoneThen({ delivery: "sent", sentCopy: "pending" }, async () => {
      try {
        signalled.throwIfAborted(); this.sendConnection(context);
        await this.driver(c, "append", { mailbox: folder, raw }, signalled);
        return { result: { delivery: "sent", sentCopy: "saved" } };
      } catch {
        return { result: { delivery: "sent", sentCopy: "failed" }, detail: COPY_FAILED };
      }
    });
  }
  /**
   * Fresh cards for the emails an earlier run asked for that wait again (adopted after a restart), each where its last
   * card was, as every connector's change gets one (`repostCards`); its end, from wherever it is decided, written on it.
   */
  repost(ids: readonly string[]): Promise<void> {
    const askAgain = this.approval?.askAgain;
    if (!this.writes || !askAgain) return Promise.resolve();
    return repostCards({
      service: this.writes.service, now: this.now(), ids, cardOf: mailCardOf,
      askAgain: (caller, send, place, signal, hooks) => askAgain.call(this.approval, caller, send, place, signal, hooks),
      settled: (caller, send, written) => { try { this.approval?.settled?.(caller, send, written); } catch { /* the email's record is what counts */ } },
    });
  }
  /**
   * An email's card an earlier run asked for whose newest post's answer was lost, taken as `post`, a post a press named
   * by its tag (`adoptCard`); undefined for any other record.
   */
  adopt(record: StoredApproval, post: AdoptedPost): Promise<boolean> | undefined {
    const askAgain = this.approval?.askAgain;
    if (!this.writes || !askAgain) return undefined;
    return adoptCard({
      service: this.writes.service, record, post, cardOf: mailCardOf,
      askAgain: (caller, send, place, signal, hooks) => askAgain.call(this.approval, caller, send, place, signal, hooks),
      settled: (caller, send, written) => { try { this.approval?.settled?.(caller, send, written); } catch { /* the email's record is what counts */ } },
    });
  }
  /** What an email's card posted before a restart says once it is closed (`mailClosing`); undefined for any other record. */
  closing(record: StoredApproval, timezone?: string): { text: string; line: string } | undefined {
    const card = mailCardOf(record);
    return card && this.writes ? mailClosing(card, record, this.writes.service.run, this.now(), timezone) : undefined;
  }
  /** How an email ended, for the owner's Approvals (web and CLI), when «Done» is not all: sent, its copy in Sent not confirmed or not saved. */
  ending(record: StoredApproval): string | undefined {
    const note = sentCopyNote(record);
    return note === undefined ? undefined : `Sent; ${note}`;
  }
  /** Work under way through every connection stops; an email waiting for its owner is the approvals' service's to keep. */
  stop() {
    this.stopped = true;
    // Ended as Household stops (an email waiting for its owner waits on, the next start keeps it; one this run carries
    // ends saying Household restarted), whichever of the approvals' service and this stops first.
    for (const id of this.sending.keys()) this.writes?.service.withdraw(id, true);
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }
}
