import type { Admission } from "./chat";
import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import type { ConnectorWrites, DurableWrite } from "./connector-writes";
import { NotDone, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { createHash, randomUUID } from "node:crypto";
import { MAIL_NO_CHAT, mailWritePolicy, mailConnectionSchema, mailSendSchema, type MailConnectionInput, type MailConnectionView, type MailConnectorsView, type MailSendInput, type MailSendView } from "../core/mail-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { mailDriver, mailErrorText, MailTransportError, type MailDelivery, type MailDriver, type MailDriverResult } from "../infra/mail/client";
import { mailCatalog, mailOperation, mailApprovalPreview, MAIL_APPROVAL_OPERATIONS, type MailChangeWire } from "../infra/mail/operations";
import { TokenBucket } from "./token-bucket";
import type { CallerGate } from "./revocations";

const KEY = "house.connectors.mail.v1", SENDS = "house.connectors.mail.sends.v1", USED = "house.connectors.mail.used.v1.";
const MAX_ATTACHMENT = 25 * 1024 * 1024, APPROVAL_MS = 10 * 60_000;
const hash = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
interface Connection extends MailConnectionInput { id: string; house: string; revision: string; connectedAt: string }
/** `incarnation`: the asking bot's (`IncarnationStore`); none on records from before incarnations, until its bot is deleted. */
interface Send extends MailSendView { house: string; revision: string; key: string; inputHash: string; raw?: string; incarnation?: string }
export interface MailFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}
export interface MailApproval {
  /** Shows the immutable message to the owner and returns a decision; no mail transport here. */
  ask(caller: PetIdentity, send: MailSendView, signal: AbortSignal, at?: Admission): Promise<"approved" | "denied" | undefined>;
  /** Where its card belongs, taken as the bot asks (`Chat.admission`): never a turn that starts while the mail is composed. */
  admit?(caller: PetIdentity): Admission;
  /** A send the owner was asked about is over, whichever way (`approved`: after their approval): its card says so. */
  settled?(caller: PetIdentity, send: MailSendView, approved: boolean): void;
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
}
/** Driver failures before anything reached the mailbox (no connection, no login): a change that failed so did nothing. */
const UNREACHED = new Set(["certificate", "certificate-config", "authentication", "starttls", "tls", "connection", "host-not-found", "refused", "refused-local", "unreachable"]);
const terminal = (s: Send) => !["preparing", "pending", "sending"].includes(s.state);
/** A composed message's wire form, from the driver's answer to `compose`. */
const composedRaw = (result: MailDriverResult) => ("raw" in result ? result.raw : undefined);
/** What SMTP did, from the driver's answer to `send`: nothing known from any other answer. */
const delivered = (result: MailDriverResult): Partial<MailDelivery> => ("delivery" in result ? result : {});

/** Host credentials and bounded mail operations; agents never receive transport configuration or SMTP access. */
export class MailConnectors {
  private houses: House[] = [];
  private active = new Map<string, AbortController>();
  private waiting = new Map<string, { decide: (answer: "approved" | "denied" | "cancelled") => void; controller: AbortController }>();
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
  constructor(private store: KeyValueStore, options: MailConnectorsOptions) {
    this.files = options.files;
    this.approval = options.approval;
    this.driver = options.driver ?? mailDriver;
    this.now = options.now ?? Date.now;
    this.writes = options.writes;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    // Its mailbox changes asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of MAIL_APPROVAL_OPERATIONS) if (descriptor.keys === "writes") this.writes.bind(descriptor, this.changeExecutor(descriptor), this.gate);
  }
  /**
   * The start's claim on what an earlier run left (`Connector.claimStart`): called once this daemon is the only one (the
   * control socket bound), never as the service is made, so a second start that fails there rewrites nothing. A crash
   * is never a reason to resend or honor an approval from a lost call: a send under way may have gone (unknown), one
   * waiting is cancelled; every request id stays used.
   */
  claimStart() {
    const sends = this.sends();
    for (const s of sends) {
      this.remember(s);
      if (s.state === "sending") { s.state = "unknown"; s.detail = "Household restarted during submission. The server may have accepted this message; inspect Sent and do not blindly resend."; }
      else if (!terminal(s)) { s.state = "cancelled"; s.detail = "Household restarted before submission."; }
      delete s.raw;
    }
    this.store.set(SENDS, JSON.stringify(sends));
  }
  private connections(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  private sends(): Send[] { return JSON.parse(this.store.get(SENDS) ?? "[]"); }
  private send(id: string) { const s = this.sends().find(s => s.id === id); if (!s) throw new HouseholdError("Mail send request not found"); return s; }
  private remember(s: Send) {
    // Tiny permanent tombstones are independent of bounded message history. Write before
    // starting work: even a crash between these writes must never permit a second send.
    if (!this.store.get(USED + s.key)) this.store.set(USED + s.key, JSON.stringify({ id: s.id, inputHash: s.inputHash }));
  }
  private putSend(send: Send) {
    const stored = this.sends().find(s => s.id === send.id);
    if (stored?.incarnation !== undefined) send.incarnation = stored.incarnation; // stamped when its bot was deleted: it stays its
    this.remember(send);
    const items = this.sends(), index = items.findIndex(s => s.id === send.id);
    if (index < 0) items.push(send); else items[index] = send;
    const cutoff = this.now() - 30 * 86400_000;
    const keep = items.filter(s => !terminal(s) || Date.parse(s.createdAt) >= cutoff);
    const old = keep.filter(terminal).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-100);
    const retained = new Set(old.map(s => s.id));
    // Preserve insertion order, including requests created in the same millisecond.
    this.store.set(SENDS, JSON.stringify(keep.filter(s => !terminal(s) || retained.has(s.id))));
  }
  private sendView(s: Send): MailSendView { const { house, revision, key, inputHash, raw, ...view } = s; return structuredClone(view); }
  private view(c: Connection): MailConnectionView {
    const { house, revision, imap, smtp, ...view } = c;
    const { password: _imapPassword, ...inbound } = imap;
    const outbound = smtp && (({ password, ...rest }) => rest)(smtp);
    return structuredClone({ ...view, writePolicy: mailWritePolicy(c), imap: inbound, ...(outbound ? { smtp: outbound } : {}) });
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
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && !this.stopped && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), c.pets, caller.pet); }
  accounts(caller: PetIdentity) {
    return this.connections().filter(c => this.usable(caller, c)).map(c => ({ id: c.id, title: c.title, email: c.email, sendPolicy: c.sendPolicy, writePolicy: mailWritePolicy(c), allowManage: c.allowManage, draftsFolder: c.draftsFolder, trashFolder: c.trashFolder }));
  }
  catalog(caller: PetIdentity) { const accounts = this.accounts(caller); return accounts.length ? mailCatalog(accounts.some(c => c.allowManage && mailWritePolicy(c) !== "disabled")) : []; }
  private allowed(caller: PetIdentity, id: string, manage = false) {
    const c = this.connections().find(c => c.id === id && this.usable(caller, c));
    if (!c) throw new HouseholdError("Mail connection unavailable to this bot");
    if (manage && (!c.allowManage || mailWritePolicy(c) === "disabled")) throw new HouseholdError("Mailbox changes are disabled for this connection");
    return c;
  }
  private accountIdentity(c: Connection) { return hash([c.id, c.imap.host, c.imap.port, c.imap.username]); }
  private signal(id: string, signal?: AbortSignal) {
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    return AbortSignal.any([this.active.get(id)!.signal, ...(signal ? [signal] : [])]);
  }
  private budget(caller: PetIdentity) {
    const key = `${caller.house}/${caller.pet}`;
    if (!this.budgets.has(key)) this.budgets.set(key, new TokenBucket(1, 10));
    if (!this.budgets.get(key)!.take()) throw new HouseholdError("Too many mail requests; retry shortly");
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string, incarnation?: string) {
    const items = this.connections();
    const bound = items.filter(c => c.house === house && c.pets.includes(pet));
    for (const c of bound) { c.pets = c.pets.filter(name => name !== pet); c.revision = randomUUID(); this.abort(c.id); }
    if (bound.length) this.store.set(KEY, JSON.stringify(items));
    // Its sends (of the deleted incarnation, and its name's from before incarnations): those waiting are cancelled; one
    // being submitted finishes as it would. All stay in the owner's record, under the deleted incarnation (those from
    // before stamped so): a bot made again under its name never sees them, nor replays them.
    const own = (s: Send) => s.house === house && s.pet === pet && (s.incarnation === undefined || s.incarnation === incarnation);
    for (const s of this.sends()) if (own(s) && ["preparing", "pending"].includes(s.state)) this.cancel(s.id, "The requesting bot was deleted.");
    const sends = this.sends();
    if (sends.some(s => own(s) && s.incarnation === undefined)) this.store.set(SENDS, JSON.stringify(sends.map(s => own(s) && s.incarnation === undefined ? { ...s, incarnation: incarnation ?? "retired" } : s)));
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return [...new Set(this.connections().filter(c => c.house === house).flatMap(c => c.pets))]; }
  /** The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. */
  secretValues(): string[] { return this.connections().flatMap(c => [c.imap.password, ...(c.smtp?.password ? [c.smtp.password] : [])]); }
  private abort(id: string) {
    this.active.get(id)?.abort(); this.active.delete(id);
    for (const s of this.sends()) if (s.connection === id && ["pending", "preparing"].includes(s.state)) this.cancel(s.id, "Connection access changed.");
  }
  /**
   * A reload: a removed workspace's connections go; the bindings of the rest stay as the owner left them
   * (`core/connector-bindings.ts`), and work under way through one stops only when it lost a caller.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const all = this.connections(), kept = all.filter(c => houses.some(h => h.name === c.house));
    const lost = all.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), c.pets));
    this.houses = structuredClone(houses);
    for (const c of lost) this.abort(c.id);
    this.store.set(KEY, JSON.stringify(kept));
    for (const s of this.sends()) if (["preparing", "pending"].includes(s.state) && !this.available({ house: s.house, pet: s.pet })) this.cancel(s.id, "The requesting bot is no longer available.");
  }
  list(house: string): MailConnectorsView { this.house(house); return { connections: this.connections().filter(c => c.house === house).map(c => this.view(c)), sends: this.sends().filter(s => s.house === house).reverse().sort((a, b) => Number(terminal(a)) - Number(terminal(b)) || b.createdAt.localeCompare(a.createdAt)).map(s => this.sendView(s)) }; }
  private input(house: string, input: unknown, old?: Connection): MailConnectionInput {
    const parsed = mailConnectionSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Check mail server, security, sender, permissions and bot settings");
    const value = parsed.data;
    if (value.writePolicy !== undefined) {
      if (value.writePolicy === "disabled") { value.allowManage = false; value.sendPolicy = "disabled"; }
      else if (value.sendPolicy !== "disabled") value.sendPolicy = value.writePolicy;
    }
    value.pets = this.pets(house, value.pets, old?.pets);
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
  async save(house: string, input: unknown, id?: string) {
    this.house(house);
    const old = id ? this.connections().find(c => c.id === id && c.house === house) : undefined;
    if (id && !old) throw new HouseholdError("Mail connection not found");
    const config = this.input(house, input, old);
    // The bots chosen, as they are now: one deleted or made again while the server is tried is not bound.
    const chosen = chosenIncarnations(config.pets, pet => this.incarnation({ house, pet }));
    await this.driver(config, "probe", {});
    this.house(house);
    const all = this.connections(), now = old && all.find(c => c.id === old.id && c.house === house);
    config.pets = this.pets(house, stillChosen(config.pets, chosen, pet => this.incarnation({ house, pet })), now?.pets);
    if (old && !all.some(c => c.id === old.id && c.revision === old.revision)) throw new HouseholdError("Connection changed while testing; reopen it");
    if (!old && all.filter(c => c.house === house).length >= 20) throw new HouseholdError("Maximum 20 mail connections per workspace");
    const c: Connection = { ...config, id: old?.id ?? randomUUID(), house, revision: randomUUID(), connectedAt: old?.connectedAt ?? new Date(this.now()).toISOString() };
    if (old) this.abort(old.id);
    this.store.set(KEY, JSON.stringify([...all.filter(c => c.id !== old?.id), c]));
    return this.view(c);
  }
  disconnect(house: string, id: string) {
    this.house(house);
    const items = this.connections();
    if (!items.some(c => c.house === house && c.id === id)) throw new HouseholdError("Mail connection not found");
    this.abort(id); this.store.set(KEY, JSON.stringify(items.filter(c => c.house !== house || c.id !== id)));
  }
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
    if (manage && (mailWritePolicy(c) === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      const review = { ...params, ...(operation === "messages.trash" ? { destination: c.trashFolder } : {}), ...(operation === "drafts.save" ? { mailbox: c.draftsFolder } : {}) };
      // Asked for approval: carried out by name from what is approved (its parameters, the folder as named now).
      const descriptor = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === operation)!;
      const content = { params, ...(operation === "messages.trash" ? { destination: c.trashFolder } : {}), ...(operation === "drafts.save" ? { mailbox: c.draftsFolder, messageId: `<${randomUUID()}@household.local>`, date: new Date(this.now()).toUTCString() } : {}) };
      const durable: DurableWrite = { descriptor, accountId: this.accountOf(c), prepare: async () => ({ content, blobs: [], review }) };
      return this.writes.run({ caller, gate: this.gate, provider: "mail", connection: id, account: c.email, operation, requireApproval: mailWritePolicy(c) === "approval", params, review, label: "the mailbox", preview: (reviewed) => mailApprovalPreview(operation, reviewed), clientRequestId, signal: combined, validate: () => { this.allowed(caller, id, true); }, execute, durable });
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
  private cancel(id: string, detail = "Withdrawn before submission.") {
    const s = this.send(id);
    if (!["preparing", "pending"].includes(s.state)) return { cancelled: false, state: s.state, detail: s.state === "sending" ? "Submission has started; cancellation cannot be guaranteed." : "This request has already ended." };
    s.state = "cancelled"; s.detail = detail; delete s.raw; this.putSend(s);
    this.waiting.get(id)?.decide("cancelled"); this.waiting.get(id)?.controller.abort();
    return { cancelled: true, state: s.state };
  }
  cancelSend(caller: PetIdentity, id: string) {
    const s = this.send(id); this.allowed(caller, s.connection);
    if (!this.mine(s, caller)) throw new HouseholdError("Mail send request unavailable to this bot");
    return this.cancel(id);
  }
  sendStatus(caller: PetIdentity, id?: string) {
    return this.sends().filter(s => this.mine(s, caller) && (!id || s.id === id) && this.accounts(caller).some(c => c.id === s.connection)).map(s => this.sendView(s));
  }
  /** Whether the send is the caller's: its name's, and its incarnation's (one from before incarnations: its name's while it lives). */
  private mine(s: Send, caller: PetIdentity): boolean {
    return s.house === caller.house && s.pet === caller.pet && (s.incarnation === undefined || s.incarnation === this.incarnation(caller));
  }
  decide(house: string, id: string, decision: "approved" | "denied" | "cancelled") {
    this.house(house); const s = this.send(id);
    if (s.house !== house) throw new HouseholdError("Mail send request not found");
    if (decision === "cancelled") return this.cancel(id);
    const pending = this.waiting.get(id);
    if (s.state !== "pending" || !pending || Date.parse(s.expiresAt) <= this.now()) throw new HouseholdError("This approval request is no longer pending");
    // First decision wins even before the awaiting continuation runs.
    this.waiting.delete(id); pending.decide(decision); pending.controller.abort();
    return { ok: true };
  }
  async sendMessage(caller: PetIdentity, id: string, input: unknown, signal?: AbortSignal): Promise<MailSendView> {
    const at = this.approval?.admit?.(caller);
    const c = this.allowed(caller, id);
    if ((c.sendPolicy === "disabled" || mailWritePolicy(c) === "disabled") || !c.smtp) throw new HouseholdError("Sending is disabled for this mail connection");
    const parsed = mailSendSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Invalid outgoing message; supply recipients, subject, text and a unique clientRequestId");
    const params = parsed.data;
    if (params.replyTo && params.replyTo.account !== this.accountIdentity(c)) throw new HouseholdError("Reply reference belongs to a different mail account; search again");
    const key = hash([caller.house, caller.pet, id, params.clientRequestId]), inputHash = hash(params);
    const prior = this.sends().find(s => s.key === key);
    // Another incarnation's under the same name: never replayed to this one, nothing of it said.
    if (prior && !this.mine(prior, caller)) throw new HouseholdError("clientRequestId was already used; choose a new ID");
    if (prior) {
      if (prior.inputHash !== inputHash) throw new HouseholdError("clientRequestId was already used for a different message; choose a new ID");
      return this.sending.get(prior.id) ?? this.sendView(prior);
    }
    if (this.store.get(USED + key)) throw new HouseholdError("clientRequestId was already used; its message history has expired. No message was resent. Inspect Sent before considering a new send.");
    this.budget(caller);
    if (this.sends().filter(s => !terminal(s)).length >= 20) throw new HouseholdError("Too many mail submissions in progress");
    const requestId = randomUUID(), createdAt = new Date(this.now()).toISOString();
    const incarnation = this.incarnation(caller);
    const s: Send = { ...(incarnation ? { incarnation } : {}), id: requestId, connection: id, house: caller.house, pet: caller.pet, revision: c.revision, key, inputHash, from: c.email, to: params.to, cc: params.cc, bcc: params.bcc, subject: params.subject, text: params.text, attachments: [], state: "preparing", messageId: `<${requestId}@household.local>`, createdAt, expiresAt: new Date(this.now() + APPROVAL_MS).toISOString() };
    this.putSend(s);
    const job = this.submit(caller, c, s.id, params, this.signal(id, signal), at);
    this.sending.set(s.id, job);
    try { return await job; } finally { this.sending.delete(s.id); }
  }
  private async submit(caller: PetIdentity, c: Connection, id: string, params: MailSendInput, signal: AbortSignal, at?: Admission): Promise<MailSendView> {
    const cancelled = () => { if (["preparing", "pending"].includes(this.send(id).state)) this.cancel(id, "The originating call was cancelled."); };
    signal.addEventListener("abort", cancelled, { once: true });
    /** Whether the owner was asked (then the card says how the send ended, every way), and whether they approved. */
    let asked = false, approved = false;
    const settled = () => { if (asked) try { this.approval?.settled?.(caller, this.sendView(this.send(id)), approved); } catch { /* the send's record is what counts */ } };
    try {
      signal.throwIfAborted();
      const attachments = [], summaries = [];
      let total = 0;
      for (const item of params.attachments) {
        const bytes = await this.files.read(caller, item.path, MAX_ATTACHMENT);
        total += bytes.length;
        if (total > MAX_ATTACHMENT) throw new HouseholdError("Outgoing attachments exceed 25 MiB in total");
        const contentType = /^(message|multipart)\//i.test(item.contentType) ? "application/octet-stream" : item.contentType;
        attachments.push({ filename: item.filename, contentType, data: Buffer.from(bytes).toString("base64") });
        summaries.push({ filename: item.filename, contentType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
      const replyHeaders = params.replyTo ? await this.driver(c, "reply.headers", { ref: params.replyTo }, signal) : undefined;
      let s = this.send(id);
      const composed = await this.driver(c, "compose", { ...params, attachments, replyHeaders, messageId: s.messageId, date: new Date(s.createdAt).toUTCString() }, signal);
      signal.throwIfAborted();
      s = this.send(id); if (s.state === "cancelled") return this.sendView(s);
      s.raw = composedRaw(composed); s.attachments = summaries;
      if (mailWritePolicy(c) === "approval") {
        asked = true;
        s.state = "pending"; this.putSend(s);
        const controller = new AbortController();
        let settle!: (decision: "approved" | "denied" | "cancelled") => void;
        const decision = new Promise<"approved" | "denied" | "cancelled">(resolve => { settle = resolve; });
        this.waiting.set(id, { decide: settle, controller });
        const timer = setTimeout(() => this.cancel(id, "Approval expired before submission."), Math.max(0, Date.parse(s.expiresAt) - this.now()));
        // The owner decides in the bot's chat. No card there (a bot in no channel, a chat that went away): nothing
        // could approve this, so it ends now with why, instead of waiting out its ten minutes unseen.
        if (this.approval) void this.approval.ask(caller, this.sendView(s), controller.signal, at).then(answer => {
          if (answer && this.waiting.has(id)) this.decide(s.house, id, answer);
          else if (!answer && !controller.signal.aborted && this.waiting.has(id)) this.cancel(id, MAIL_NO_CHAT);
        // A card that could not be put to the owner says why (too long to review here, D-50): it ends now, nothing sent.
        }).catch((error: unknown) => { if (error instanceof HouseholdError && this.waiting.has(id)) this.cancel(id, error.message); });
        const answer = await decision;
        clearTimeout(timer); this.waiting.delete(id); controller.abort();
        s = this.send(id);
        if (answer !== "approved" || s.state === "cancelled") {
          if (s.state !== "cancelled") { s.state = answer === "denied" ? "denied" : "cancelled"; delete s.raw; this.putSend(s); }
          settled();
          return this.sendView(s);
        }
        approved = true;
      } else this.putSend(s);
      signal.throwIfAborted();
      const current = this.allowed(caller, c.id);
      if (current.revision !== c.revision || (current.sendPolicy === "disabled" || mailWritePolicy(current) === "disabled")) throw new HouseholdError("Mail connection changed; submit a new request");
      s = this.send(id);
      if (s.state === "cancelled") return this.sendView(s);
      // Synchronous boundary: cancellation and duplicate clicks cannot interleave with this claim.
      s.state = "sending"; this.putSend(s);
      let result: Partial<MailDelivery>;
      try { result = delivered(await this.driver(current, "send", { raw: s.raw, recipients: [...new Set([...s.to, ...s.cc, ...s.bcc])] }, signal)); }
      catch { result = { delivery: "unknown", error: "mail" }; }
      s = this.send(id);
      if (result.delivery !== "sent") {
        s.state = result.delivery === "not-sent" ? "failed" : "unknown";
        s.detail = s.state === "unknown" ? "SMTP may have accepted the message. Do not automatically resend; inspect Sent and confirm delivery first." : mailErrorText(result.error ?? "mail");
        delete s.raw; this.putSend(s); settled(); return this.sendView(s);
      }
      // Commit SMTP acceptance before any separate Sent APPEND. Never retry SMTP for a copy failure.
      const raw = s.raw;
      s.state = "sent"; delete s.raw; this.putSend(s);
      if (current.sentFolder) {
        try {
          signal.throwIfAborted(); this.allowed(caller, c.id);
          await this.driver(current, "append", { mailbox: current.sentFolder, raw }, signal);
        } catch { s.state = "sent-copy-failed"; s.detail = "SMTP accepted this message, but its Sent copy could not be confirmed. Do not send it again."; this.putSend(s); }
      }
      settled();
      return this.sendView(s);
    } catch (error) {
      const s = this.send(id);
      if (!terminal(s)) { s.state = signal.aborted ? "cancelled" : "failed"; s.detail = error instanceof MailTransportError || error instanceof HouseholdError ? error.message : "Could not prepare the outgoing message. Nothing was submitted."; delete s.raw; this.putSend(s); }
      settled(); // a connection changed after approval, a send cancelled: its card says so too
      return this.sendView(s);
    } finally { signal.removeEventListener("abort", cancelled); this.waiting.get(id)?.controller.abort(); this.waiting.delete(id); }
  }
  stop() { this.stopped = true; for (const id of this.active.keys()) this.abort(id); }
}
