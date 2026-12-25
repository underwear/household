import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { connectorWritePolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { CONNECTOR_MARK, guardedConnectorList } from "../core/connector-lists";
import { ConnectorBindings } from "./connector-host";
import type { ConnectorWrites, DurableWrite } from "./connector-writes";
import { NotDone, type ApprovalBlob, type ApprovalContext, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../core/approval-records";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { googleConnectSchema, GOOGLE_FAIL_CLOSED, GOOGLE_SCOPES, GOOGLE_WRITE_SCOPES, type GoogleConnectionView, type GoogleService } from "../core/google-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { boundedBytes, boundedText, googleClient, googleJson, GoogleHttpError, MAX_DRIVE_FILE_BYTES, type GoogleFetch } from "../infra/google/client";
import { decodeMail, draftMessage, DRIVE_EXPORTS, googleRequest, operationCatalog, googleApprovalPreview, GOOGLE_APPROVAL_OPERATIONS, GOOGLE_OPERATIONS, MAX_DRAFT_ATTACHMENT_BYTES, recipientAddresses, recipientLine, type DraftSendContent, type GoogleOperation, type GoogleWire, type UploadContent } from "../infra/google/operations";
import { TokenBucket } from "./token-bucket";
import { storableName } from "../infra/pet-inbox";
import type { CallerGate } from "./revocations";

const KEY = "house.connectors.google.v1";
interface Connection extends GoogleConnectionView { house: string; subject: string; accessToken: string; refreshToken: string; expiresAt: number }
interface Pending {
  consumed?: boolean; house: string; services: GoogleService[]; write: boolean; writePolicy: ConnectorWritePolicy; pets: string[]; verifier: string; redirect: string; binding: string; expires: number;
  /** The bots chosen, each as it was then (`chosenIncarnations`). */
  chosen: ReadonlyMap<string, string | undefined>;
  /** The connection this sign-in reconnects, if any: its bots bound already stay choosable though not placed now. */
  connection?: string;
}
/** The pet's home as Drive transfers see it: uploads read its outbox, downloads land in its inbox. */
export interface GoogleFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}
/** A Google request with the caller's token; `timeoutMs` bounds it alone (a file's bytes get longer than its metadata). */
type Call = (target: URL, init?: RequestInit, timeoutMs?: number) => Promise<Response>;
const TRANSFER_MS = 300_000;
const MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", tif: "image/tiff", tiff: "image/tiff",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", json: "application/json", xml: "application/xml",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet", zip: "application/zip",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime",
};
const mediaTypeOf = (name: string) => MEDIA_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
/** What each Google Workspace type exports as (Drive's export formats, of those Household offers). */
const EXPORTABLE: Record<string, (keyof typeof DRIVE_EXPORTS)[]> = {
  document: ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"],
  spreadsheet: ["application/pdf", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "text/csv"],
  presentation: ["application/pdf", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "text/plain"],
  drawing: ["application/pdf", "image/png"],
};
/** A Drive name as saved: an export's extension added when missing, then made storable. */
export function inboxName(original: string, extension?: string) {
  const name = original.trim() || "drive-file";
  return storableName(extension && !name.toLowerCase().endsWith(`.${extension}`) ? `${name}.${extension}` : name);
}
const nonce = () => randomBytes(32).toString("base64url");
const scopesFor = (services: GoogleService[], write: boolean) => ["openid", "email", ...services.flatMap(s => [...GOOGLE_SCOPES[s], ...(write ? GOOGLE_WRITE_SCOPES[s] : [])])];

/** What a `GoogleConnectors` works with besides its store; each has a default (none: no writes, files or gate). */
export interface GoogleConnectorsOptions {
  /** The OAuth client: Household's, or the one the environment names. */
  client?: { id: string; secret: string };
  fetcher?: GoogleFetch;
  now?: () => number;
  writes?: ConnectorWrites;
  files?: GoogleFiles;
  /** The caller's live incarnation: what a sign-in under way binds, and a write is stamped with. */
  incarnation?: (caller: PetIdentity) => string | undefined;
  gate?: CallerGate;
  /** Who uses each connection, and how (Household's records); in memory, by `incarnation`, for one made alone. */
  bindings?: ConnectorBindings;
}

/** Owner-only OAuth enrollment; pets act only through the closed operation registry, and change only what a
 * connection the owner let write was granted. Tokens stay in
 * the host's private SQLite database (and its private backups), never in config views or pet environments. */
export class GoogleConnectors {
  private houses: House[] = [];
  private pending = new Map<string, Pending>();
  private refreshes = new Map<string, Promise<string>>();
  private active = new Map<string, AbortController>();
  private budgets = new Map<string, TokenBucket>();
  private readonly client: { id: string; secret: string };
  private readonly fetcher: GoogleFetch;
  private readonly now: () => number;
  private readonly writes?: ConnectorWrites;
  private readonly files?: GoogleFiles;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  private readonly bindings: ConnectorBindings;
  constructor(private store: KeyValueStore, options: GoogleConnectorsOptions = {}) {
    this.client = options.client ?? googleClient();
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.writes = options.writes;
    this.files = options.files;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
    const of = options.incarnation;
    this.bindings = options.bindings ?? ConnectorBindings.alone(of && ((house, pet) => of({ house, pet })));
    // Its changes asked for approval are carried out by name, by these, whatever run asked (p2-design.md §2.2).
    if (this.writes) for (const descriptor of GOOGLE_APPROVAL_OPERATIONS) this.writes.bind(descriptor, this.executorOf(descriptor), this.gate, "core");
  }
  private read(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  /**
   * Its list written: every entry fail-closed with the mark (its bots and access are Household's records'), or nothing
   * written at all (`guardedConnectorList`, p4-design.md N1): an entry naming bots can only be an older Household's.
   */
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(guardedConnectorList("google", GOOGLE_FAIL_CLOSED, items))); }
  /** The bots bound to `c` now, each still the bot chosen (its live incarnation): what every call and claim is checked against. */
  private bots(c: Connection) { return this.bindings.bots("google", c.house, c.id); }
  /** `c`'s access, as its owner chose it (read only with no binding). */
  private policy(c: Connection) { return this.bindings.policy("google", c.house, c.id); }
  private view(c: Connection): GoogleConnectionView {
    return { writePolicy: this.policy(c), id: c.id, email: c.email, services: [...c.services], writable: [...(c.writable ?? [])], pets: this.bots(c), connectedAt: c.connectedAt, needsReconnect: c.needsReconnect };
  }
  /**
   * A reload: a removed workspace's connections go; the bindings of the rest stay as the owner left them
   * (`core/connector-bindings.ts`), and work under way through one stops only when it lost a caller.
   */
  setHouses(houses: House[]) {
    // All or nothing: what it reads first (which may fail, and then changes nothing); then the workspaces swapped and
    // the work of callers lost cancelled, measured against the workspaces it had.
    const saved = this.read();
    const kept = saved.filter(c => houses.some(h => h.name === c.house));
    const lost = saved.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), this.bots(c)));
    this.houses = structuredClone(houses);
    for (const c of lost) this.abort(c.id);
    this.write(kept);
    for (const [state, pending] of this.pending) if (!houses.some(h => h.name === pending.house) || pending.expires <= this.now()) this.pending.delete(state);
  }
  /**
   * A deleted bot is no longer bound to any connection of its workspace (an owner's edit binds a bot made again under
   * its name anew); work under way for it is cancelled.
   */
  forgetBot(house: string, pet: string) {
    // A sign-in under way binds it no more either.
    for (const p of this.pending.values()) if (p.house === house) p.pets = p.pets.filter(name => name !== pet);
    for (const id of this.bindings.forget("google", house, pet)) this.abort(id);
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return this.bindings.names("google", house); }
  /** The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. */
  secretValues(): string[] { return this.read().flatMap(c => [c.accessToken, c.refreshToken]); }
  /** The connection a sign-in reconnects, of this workspace. */
  private target(house: string, id: string | undefined) {
    if (id === undefined) return undefined;
    this.house(house);
    const c = this.read().find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    return c;
  }
  /**
   * The bots a sign-in finishing binds, checked again: still the bots chosen (one deleted or made again meanwhile is
   * not), each one it may bind now or bound to the connection it reconnects as that is now. Those bound to it count
   * only while it is still there and the account signed in to is its own (`sameAccount`; before Google says which,
   * as it may be); another account is a new connection, given nothing of it.
   */
  private granted(p: Pending, sameAccount?: (c: Connection) => boolean) {
    const target = p.connection === undefined ? undefined : this.read().find(c => c.house === p.house && c.id === p.connection);
    const bound = target && (!sameAccount || sameAccount(target)) ? this.bots(target) : undefined;
    return this.pets(p.house, stillChosen(p.pets, p.chosen, pet => this.incarnation({ house: p.house, pet })), bound);
  }
  private house(name: string) {
    const house = this.houses.find(h => h.name === name);
    if (!house) throw new HouseholdError("Workspace not found");
    return house;
  }
  /** The owner's choice of bots, checked: bots it may bind now, or ones bound to it already (`bound`). */
  private pets(house: string, pets: string[], bound: readonly string[] = []) {
    const chosen = ownerBindings(this.house(house).pets, pets, bound);
    if (!chosen) throw new HouseholdError("Select configured bots from this workspace");
    return chosen;
  }
  list(house: string) {
    this.house(house);
    return { ready: !!this.client.id && !!this.client.secret, connections: this.read().filter(c => c.house === house).map(c => this.view(c)) };
  }
  begin(house: string, input: unknown, origin: string, binding: string) {
    const parsed = googleConnectSchema.safeParse(input);
    if (!parsed.success) throw new HouseholdError("Select services and bots for this connection");
    const target = this.target(house, parsed.data.connection);
    const pets = this.pets(house, parsed.data.pets, target && this.bots(target));
    const writePolicy = connectorWritePolicy(parsed.data.writePolicy, parsed.data.write);
    if (!this.client.id || !this.client.secret) throw new HouseholdError("Google OAuth is not configured in this build");
    const base = new URL(origin);
    if (base.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(base.hostname) || base.username || base.password) throw new HouseholdError("Connect Google from the local Household dashboard");
    for (const [key, p] of this.pending) if (p.expires <= this.now()) this.pending.delete(key);
    if (this.pending.size >= 20) throw new HouseholdError("Too many pending connections; retry in ten minutes");
    const state = nonce(), verifier = nonce();
    const services = [...new Set(parsed.data.services)];
    const redirect = `${base.origin}/api/connectors/google/callback`;
    const chosen = chosenIncarnations(pets, pet => this.incarnation({ house, pet }));
    this.pending.set(state, { house, services, write: writePolicy !== "disabled", writePolicy, pets, chosen, ...(target ? { connection: target.id } : {}), verifier, redirect, binding, expires: this.now() + 600_000 });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({ client_id: this.client.id, redirect_uri: redirect, response_type: "code", scope: scopesFor(services, writePolicy !== "disabled").join(" "), state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", access_type: "offline", prompt: "consent select_account" }).toString();
    return { url: url.toString() };
  }
  async finish(url: URL, binding: string) {
    const state = url.searchParams.get("state") ?? "";
    const p = this.pending.get(state);
    if (!p || p.consumed || p.expires <= this.now() || p.binding !== binding || `${url.origin}${url.pathname}` !== p.redirect) throw new HouseholdError("Google sign-in expired or does not match this dashboard; start again");
    p.consumed = true; // keep a consumed entry while exchanging so reconciliation can cancel it
    this.granted(p);
    if (url.searchParams.has("error")) { this.pending.delete(state); throw new HouseholdError("Google connection was not authorized"); }
    const code = url.searchParams.get("code");
    if (!code || code.length > 4096) throw new HouseholdError("Missing Google authorization code");
    try {
      const tokens = await this.token({ code, redirect_uri: p.redirect, code_verifier: p.verifier, grant_type: "authorization_code" });
      if (typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string") throw new Error("missing tokens");
      const identity = await googleJson(this.fetcher, "https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` } });
      if (typeof identity.sub !== "string" || typeof identity.email !== "string" || identity.email_verified !== true) throw new Error("invalid identity");
      const granted = new Set(typeof tokens.scope === "string" ? tokens.scope.split(" ") : []);
      const services = p.services.filter(s => GOOGLE_SCOPES[s].every(scope => granted.has(scope)));
      if (!services.length) throw new HouseholdError("No requested service was authorized; connect again and allow at least one service");
      // A write scope left unticked on Google's screen leaves its service readable, not gone.
      const writable = p.write ? services.filter(s => GOOGLE_WRITE_SCOPES[s].every(scope => granted.has(scope))) : [];
      if (this.pending.get(state) !== p) throw new HouseholdError("Connection was cancelled; start again");
      const pets = this.granted(p, c => c.subject === identity.sub); // house/pets can have been removed during OAuth
      const items = this.read();
      const old = items.find(c => c.house === p.house && c.subject === identity.sub);
      // Its entry fail-closed with the mark; the bots and access chosen go to Household's records alone (N1), first:
      // records that can't take them now refuse the sign-in before anything else changes.
      const c: Connection = { id: randomUUID(), house: p.house, subject: identity.sub, email: identity.email, services, writable, pets: [CONNECTOR_MARK], writePolicy: "disabled", connectedAt: new Date(this.now()).toISOString(), accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: this.expiry(tokens.expires_in), needsReconnect: false };
      this.bindings.choose("google", p.house, c.id, { account: identity.email, accountId: identity.sub, names: pets, writePolicy: p.writePolicy, ...(old ? { from: old.id } : {}) });
      // Reconnecting replaces this account's grants and services; no accumulated hidden permissions.
      // A new connection in its place: what waits for approval on the old one is cancelled, saying so (its card, its bot).
      if (old) { this.writes?.connectionRemoved("google", p.house, old.id, "Google", "reconnected"); this.abort(old.id); }
      this.write([...items.filter(i => i !== old), c]);
      if (old) this.bindings.remove("google", p.house, old.id);
      return p.house;
    } catch (error) {
      if (error instanceof HouseholdError) throw error;
      throw new HouseholdError("Google connection failed; check the enabled APIs and OAuth permissions, then try again");
    } finally { this.pending.delete(state); }
  }
  private expiry(seconds: unknown) { return this.now() + (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000; }
  private token(params: Record<string, string>) {
    return googleJson(this.fetcher, "https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ client_id: this.client.id, client_secret: this.client.secret, ...params }) });
  }
  setPets(house: string, id: string, pets: string[], policy?: ConnectorWritePolicy) {
    this.house(house);
    const items = this.read();
    const c = items.find(c => c.house === house && c.id === id);
    if (!c) throw new HouseholdError("Connection not found");
    const allowed = this.pets(house, pets, this.bots(c));
    const writePolicy = policy !== undefined ? connectorWritePolicySchema.parse(policy) : this.policy(c);
    this.bindings.choose("google", house, id, { account: c.email, accountId: c.subject, names: allowed, writePolicy });
    this.abort(id);
    return this.view(c);
  }
  private abort(id: string) { this.active.get(id)?.abort(); this.active.delete(id); }
  disconnect(house: string, id: string) {
    this.house(house);
    const items = this.read();
    if (!items.some(c => c.house === house && c.id === id)) throw new HouseholdError("Connection not found");
    // What waits for approval on it is cancelled first, saying why (its card, its record, its bot).
    this.writes?.connectionRemoved("google", house, id, "Google");
    this.abort(id); this.write(items.filter(c => c.house !== house || c.id !== id));
    this.bindings.remove("google", house, id);
    // Google revocation affects the entire shared client grant, including other houses/installations.
    // Disconnect deletes this local connection only; the UI links to Google's account-wide revocation.
  }
  /** Whether its connection `id` of workspace `house` is kept now (the start's check of what waited: `connectionGone`). */
  connected(house: string, id: string) { return this.read().some(c => c.house === house && c.id === id); }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), this.bots(c), caller.pet); }
  accounts(caller: PetIdentity) {
    return this.read().filter(c => this.usable(caller, c)).map(c => this.view(c));
  }
  catalog(caller: PetIdentity) {
    const accounts = this.accounts(caller);
    return operationCatalog([...new Set(accounts.flatMap(c => c.services))], [...new Set(accounts.flatMap(c => c.writePolicy === "disabled" ? [] : c.writable))]);
  }
  private allowed(caller: PetIdentity, id: string, service: GoogleService, write = false) {
    const c = this.read().find(c => c.id === id && this.usable(caller, c) && c.services.includes(service));
    if (!c) throw new HouseholdError("Google connection or service unavailable to this bot");
    if (write && (!c.writable?.includes(service) || this.policy(c) === "disabled")) throw new HouseholdError(`This account's ${service} is read only; the owner can reconnect it with Ask me first or Full access on the workspace's Connectors page`);
    if (c.needsReconnect) throw new HouseholdError("Reconnect this Google account in the workspace's Connectors page");
    return c;
  }
  private async access(c: Connection): Promise<string> {
    if (c.expiresAt > this.now() + 60_000) return c.accessToken;
    if (this.refreshes.has(c.id)) return this.refreshes.get(c.id)!;
    const refresh = (async () => {
      try {
        const tokens = await this.token({ grant_type: "refresh_token", refresh_token: c.refreshToken });
        if (typeof tokens.access_token !== "string") throw new Error("missing token");
        const items = this.read(), current = items.find(i => i.id === c.id);
        if (!current) throw new HouseholdError("Connection was removed");
        current.accessToken = tokens.access_token; current.expiresAt = this.expiry(tokens.expires_in);
        if (typeof tokens.refresh_token === "string") current.refreshToken = tokens.refresh_token;
        this.write(items); return current.accessToken;
      } catch (error) {
        if (error instanceof GoogleHttpError && error.reason === "invalid_grant") {
          const items = this.read(), current = items.find(i => i.id === c.id);
          if (current) { current.needsReconnect = true; this.write(items); }
          throw new HouseholdError("Google authorization expired or was revoked; reconnect this account");
        }
        throw new HouseholdError("Could not refresh Google authorization; retry or reconnect this account");
      }
    })();
    this.refreshes.set(c.id, refresh);
    try { return await refresh; } finally { this.refreshes.delete(c.id); }
  }
  async request(caller: PetIdentity, id: string, operation: string, params: unknown, signal?: AbortSignal, clientRequestId?: string) {
    const { url, spec, init, params: review } = googleRequest(operation, params);
    const write = spec.write === true;
    const c = this.allowed(caller, id, spec.service, write);
    if (spec.file && !this.files) throw new HouseholdError("Drive file transfers are unavailable in this Household");
    const budgetKey = `${caller.house}/${caller.pet}`;
    if (!this.budgets.has(budgetKey)) this.budgets.set(budgetKey, new TokenBucket(1, 10));
    if (!this.budgets.get(budgetKey)!.take()) throw new HouseholdError("Too many Google requests; retry shortly");
    // An upload is snapshotted once, after a retry of the same request has had its answer: the owner approves, and
    // Drive receives, exactly these bytes, and a retry never needs the file again.
    let file: { bytes: Uint8Array; contentType: string } | undefined;
    const snapshot = async () => {
      const p = review as { path: string; name?: string; contentType?: string; parents?: string[]; description?: string };
      let bytes: Uint8Array;
      try { bytes = await this.files!.read(caller, p.path, MAX_DRIVE_FILE_BYTES); } catch (error) {
        throw new HouseholdError(`Could not read ~/.household/outbox/${p.path} (${error instanceof HouseholdError ? error.message : "unreadable"}); files up to 50 MiB can be uploaded. Nothing was uploaded.`);
      }
      const name = p.name ?? basename(p.path), contentType = p.contentType ?? mediaTypeOf(name);
      file = { bytes, contentType };
      init.body = JSON.stringify(Object.fromEntries(Object.entries({ name, parents: p.parents, description: p.description }).filter(([, v]) => v !== undefined)));
      return { ...p, name, contentType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    const execute = async (signal?: AbortSignal) => {
      try {
        const access = await this.access(this.allowed(caller, id, spec.service, write));
        this.allowed(caller, id, spec.service, write);
        controller.signal.throwIfAborted(); signal?.throwIfAborted();
        // Every provider request is checked first, synchronously: one whose bot lost its access since its admission
        // (its fenced signal), or whose connection changed, sends nothing; an upload's bytes included.
        const call: Call = (target, request = {}, timeoutMs = 30_000) => {
          controller.signal.throwIfAborted(); signal?.throwIfAborted();
          return this.fetcher(target, { ...request, headers: { ...request.headers as Record<string, string>, authorization: `Bearer ${access}` }, redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
        };
        let data: unknown, download: Awaited<ReturnType<GoogleConnectors["download"]>> | undefined;
        if (spec.file === "upload") data = await this.upload(call, url, String(init.body), file!);
        else if (spec.file === "download") download = await this.download(call, url, review as { id: string; exportMimeType?: keyof typeof DRIVE_EXPORTS });
        else {
          const response = await call(url, { method: init.method, body: init.body, headers: init.headers as Record<string, string> | undefined });
          if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
          // Confirmed: a change whose answer cannot be read to its end any more (cut off meanwhile) is done all the same.
          let raw: string;
          try { raw = await boundedText(response); }
          catch (error) { if (!write) throw error; raw = ""; }
          // A change is done from its status alone: what its answer says is best-effort (one that cannot be read is
          // still done); a read's answer is the read.
          const read = () => spec.text ? { text: raw } : !raw.trim() ? { done: true } : spec.message ? decodeMail(JSON.parse(raw)) : JSON.parse(raw);
          if (!write) data = read();
          else { try { data = read(); } catch { data = { done: true }; } }
        }
        // A read cancelled meanwhile gives nothing; a change Google confirmed is recorded as done whatever happens next:
        // no check sits between its confirmation and its result.
        if (controller.signal.aborted && !write) throw new Error("cancelled");
        // A change went through even if access was revoked meanwhile: say what happened rather than hide it.
        if (!write) this.allowed(caller, id, spec.service);
        if (download) {
          const { bytes, ...meta } = download;
          let path: string;
          try { path = await this.files!.save(caller, meta.name, bytes); } catch { throw new HouseholdError("The file was downloaded but could not be saved into your inbox; retry shortly"); }
          data = { ...meta, path };
        }
        return { trust: "external", data };
      } catch (error) {
        if (error instanceof HouseholdError) throw error;
        if (error instanceof GoogleHttpError) throw new HouseholdError(`Google returned ${error.status}. Check access, enabled APIs and permissions; reconnect if authorization was revoked.`);
        if (error instanceof Error && error.message.startsWith("Google response too large")) throw new HouseholdError(error.message);
        throw new HouseholdError(write ? "Google write outcome is unknown; inspect the account before trying again" : "Google request failed or was cancelled; retry with a narrower request");
      }
    };
    if (write && (this.policy(c) === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      const requireApproval = this.policy(c) === "approval";
      // The owner approves where an email goes: recipients its card cannot read as addresses are refused, not guessed.
      if (requireApproval && operation === "gmail.messages.send") {
        const mail = review as { to: string[]; cc?: string[]; bcc?: string[] };
        for (const list of [mail.to, mail.cc ?? [], mail.bcc ?? []]) {
          if (recipientAddresses(recipientLine(list)) === undefined) throw new HouseholdError(`Household can't read "${list.join(", ")}" as email addresses, so it won't send this email for approval. Write each recipient as name@example.org or Name <name@example.org>. Nothing was sent.`);
        }
      }
      // Asked for approval: carried out by name from what is approved (its content and blobs), whatever run decides it.
      const descriptor = GOOGLE_APPROVAL_OPERATIONS.find((each) => each.id === operation)!;
      const durable: DurableWrite = {
        descriptor, accountId: c.subject,
        // A draft is not sent as it is: it is read into an email's fields, the card shows them, and a new message composed
        // from exactly those is sent in its thread, then the draft is deleted. What can't be read so is refused. One card
        // per draft at a time, per Gmail account (connected in any workspace), across restarts: a second waits for the first.
        ...(operation === "gmail.drafts.send" ? { lock: { key: `gmail-draft:${c.subject}/${(review as { id: string }).id}`, words: "A card to send this draft is already waiting for the owner's answer; wait for it instead of asking again. Nothing was sent." } } : {}),
        prepare: operation === "gmail.drafts.send" ? (preparing) => this.readDraft(caller, id, (review as { id: string }).id, AbortSignal.any([controller.signal, preparing]))
          : spec.file === "upload" ? async () => {
            const reviewed = await snapshot();
            const content: UploadContent = { path: reviewed.path, name: reviewed.name, contentType: reviewed.contentType, ...(reviewed.parents ? { parents: reviewed.parents } : {}), ...(reviewed.description !== undefined ? { description: reviewed.description } : {}) };
            return { content, blobs: [{ name: reviewed.name, type: reviewed.contentType, size: reviewed.size, sha256: reviewed.sha256, bytes: file!.bytes }], review: reviewed };
          }
          : undefined,
      };
      return await this.writes.run({ caller, gate: this.gate, provider: "google", connection: id, account: c.email, operation, requireApproval, params: review, prepare: spec.file === "upload" ? snapshot : undefined, label: "Google", preview: (reviewed) => googleApprovalPreview(operation, reviewed), clientRequestId, signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]), validate: () => { this.allowed(caller, id, spec.service, true); }, execute,
        // What it holds in memory while it waits, made without asking: an upload's bytes (counted by the caps).
        held: () => file?.bytes.length ?? 0, durable });
    }
    if (spec.file === "upload") await snapshot();
    return execute(signal);
  }
  /**
   * A draft read for sending as a new message (its approval's content): its fields at the revision read, and its
   * attachments as blobs; refused (nothing sent) when it can't be shown faithfully.
   */
  private async readDraft(caller: PetIdentity, id: string, draftId: string, signal: AbortSignal): Promise<{ content: DraftSendContent; blobs: ApprovalBlob[]; review: Record<string, unknown> }> {
    const access = await this.access(this.allowed(caller, id, "gmail", true));
    this.allowed(caller, id, "gmail", true);
    signal.throwIfAborted();
    const preparing = () => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const full = await googleJson(this.fetcher, `https://www.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`, { headers: { authorization: `Bearer ${access}` }, signal: preparing() });
    if (typeof full.message?.id !== "string" || !full.message.payload) throw new HouseholdError("The Gmail draft changed or could not be reviewed. Read it again before requesting approval.");
    const refuse = (why: string) => new HouseholdError(`Household can't show this draft for review (${why}), so it won't send it. Nothing was sent.`);
    const read = draftMessage(decodeMail(full.message, true));
    if ("why" in read) throw refuse(read.why);
    const blobs: ApprovalBlob[] = [];
    let total = 0;
    for (const file of read.files) {
      let bytes: Uint8Array;
      if (file.data !== undefined) bytes = Buffer.from(file.data, "base64url");
      else {
        const response = await this.fetcher(`https://www.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(full.message.id)}/attachments/${encodeURIComponent(file.attachmentId!)}`, { headers: { authorization: `Bearer ${access}` }, redirect: "error", signal: preparing() });
        if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
        let body: { data?: unknown };
        try { body = JSON.parse(Buffer.from(await boundedBytes(response, Math.ceil(MAX_DRAFT_ATTACHMENT_BYTES * 4 / 3) + 4096)).toString("utf8")); } catch { throw refuse("an attachment of it is larger than the 18 MiB Household sends, or could not be read"); }
        if (typeof body.data !== "string") throw refuse("an attachment of it could not be read");
        bytes = Buffer.from(body.data, "base64url");
      }
      total += bytes.length;
      if (total > MAX_DRAFT_ATTACHMENT_BYTES) throw refuse("its attachments are larger than the 18 MiB Household sends");
      blobs.push({ name: file.name, type: file.type, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes });
    }
    const descriptor = GOOGLE_APPROVAL_OPERATIONS.find((each) => each.id === "gmail.drafts.send")!;
    const parsed = descriptor.content.safeParse({ draftId, revision: full.message.id, fields: read.fields });
    if (!parsed.success) throw refuse("a recipient, its subject or a reference is too long or malformed for an email");
    const content = parsed.data as DraftSendContent;
    const attachments = blobs.map(({ name, type, size, sha256 }) => ({ name, type, size, sha256 }));
    return { content, blobs, review: { id: draftId, ...content.fields, ...(attachments.length ? { attachments } : {}) } };
  }
  /**
   * How an approved change of `descriptor`'s operation is carried out, from its record alone (`ApprovalContext`):
   * allowed only through the connection it was asked on, still signed in to the same account (`accountId`), for a bot
   * still bound to it with writing allowed; a draft only at the revision the owner saw.
   */
  private executorOf(descriptor: ApprovalOperationDescriptor): ApprovalExecutor {
    const service = GOOGLE_OPERATIONS[descriptor.id as GoogleOperation].service;
    const connection = (context: ApprovalContext) => {
      const c = this.allowed({ house: context.house, pet: context.agent }, context.connection ?? "", service, true);
      if (c.subject !== context.accountId) throw new HouseholdError("This Google connection is signed in to another account now, so the change was not made. Nothing was done.");
      return c;
    };
    return {
      authorize: (context) => { connection(context); },
      ...(descriptor.id === "gmail.drafts.send" ? {
        // Approved: the draft is read again, and sent only if it is still the revision the owner saw.
        recheck: async (context: ApprovalContext, content: unknown, signal: AbortSignal) => {
          const { draftId, revision } = content as DraftSendContent;
          const access = await this.access(connection(context));
          const now = await this.draftRevision(draftId, access, signal).catch(() => { throw new HouseholdError("Household could not check the draft again before sending it, so it didn't send it. Ask again shortly."); });
          if (now !== revision) throw new HouseholdError("The draft changed (or was removed) after you were asked to approve it, so Household didn't send it. Nothing was sent; ask again to send it as it is now.");
        },
      } : {}),
      execute: (context, content, blobs, signal) => this.executeApproved(descriptor, context, content, blobs, signal),
    };
  }
  /**
   * An approved change carried out: its request rebuilt from its content and its record's id (`descriptor.request`),
   * the token fetched now. Nothing sent yet (the token, the bot's access, a refusal Google guarantees had no effect):
   * `NotDone`. Anything after a byte went out may have happened: Household says so and never retries.
   */
  private async executeApproved(descriptor: ApprovalOperationDescriptor, context: ApprovalContext, content: unknown, blobs: readonly ApprovalBlob[], signal: AbortSignal): Promise<unknown> {
    const caller = { house: context.house, pet: context.agent }, id = context.connection ?? "";
    const service = GOOGLE_OPERATIONS[descriptor.id as GoogleOperation].service;
    const request = descriptor.request(content, context.id, blobs) as GoogleWire;
    if (!this.active.has(id)) this.active.set(id, new AbortController());
    const controller = this.active.get(id)!;
    let access: string;
    try {
      access = await this.access(this.allowed(caller, id, service, true));
      // Still the account the owner approved for, after the token fetch (a reconnect meanwhile): else nothing is sent.
      if (this.allowed(caller, id, service, true).subject !== context.accountId) throw new HouseholdError("This Google connection is signed in to another account now, so the change was not made.");
    } catch (error) {
      throw new NotDone(`${error instanceof HouseholdError ? error.message.replace(/\.?$/, ".") : "Household could not get Google's authorization."} Nothing was done.`);
    }
    /** Whether a request went out whose effect is not known: from then on a failure may have changed the account. */
    let sent = false;
    // Every provider request is checked first, synchronously: one whose bot lost its access meanwhile sends nothing.
    const call: Call = (target, init = {}, timeoutMs = 30_000) => {
      controller.signal.throwIfAborted(); signal.throwIfAborted();
      sent = true;
      return this.fetcher(target, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${access}` }, redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), signal]) });
    };
    /** An upload's session opened: its bytes may be at Drive from then on. */
    let opened = false;
    try {
      let data: unknown;
      if (descriptor.id === "drive.files.upload") {
        const blob = blobs[0];
        if (!blob) throw new NotDone("The file to upload is missing. Nothing was uploaded.");
        data = await this.upload(call, new URL(request.url), request.body ?? "", { bytes: blob.bytes, contentType: (content as UploadContent).contentType }, () => { opened = true; }, request.headers);
      } else {
        const response = await call(new URL(request.url), { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}) });
        if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
        // Confirmed: a change whose answer cannot be read to its end any more (cut off meanwhile) is done all the same.
        let raw = "";
        try { raw = await boundedText(response); } catch { raw = ""; }
        try { data = raw.trim() ? JSON.parse(raw) : { done: true }; } catch { data = { done: true }; }
      }
      if (descriptor.id === "gmail.drafts.send") data = { ...(data as Record<string, unknown>), draft: await this.draftCleanup(content as DraftSendContent, access, call, signal) };
      return { trust: "external", data };
    } catch (error) {
      if (error instanceof NotDone) throw error;
      const upload = descriptor.id === "drive.files.upload";
      if (!sent || (upload && !opened)) throw new NotDone(error instanceof GoogleHttpError ? `Google refused the change (${error.status}). Nothing was done. Check access, enabled APIs and permissions; reconnect if authorization was revoked.` : error instanceof HouseholdError ? error.message : "Nothing was sent to Google: its bot lost its access, or the change was stopped. Nothing was done.");
      if (!upload && error instanceof GoogleHttpError && error.status >= 400 && error.status < 500) throw new NotDone(`Google refused the change (${error.status}). Nothing was done. Check access, enabled APIs and permissions; reconnect if authorization was revoked.`);
      throw new HouseholdError("Google write outcome is unknown; inspect the account before trying again");
    }
  }
  /**
   * A draft sent: it goes, so it is not sent twice, but only the revision sent; a newer one (edited meanwhile) stays.
   * A draft that stays is said so, never an error (the email went).
   */
  private async draftCleanup(content: DraftSendContent, access: string, call: Call, signal: AbortSignal): Promise<string> {
    let cleanup: "deleted" | "kept" | "edited" | "unchecked" = "unchecked";
    try {
      const unchanged = (await this.draftRevision(content.draftId, access, signal)) === content.revision;
      if (!unchanged) cleanup = "edited";
      else {
        cleanup = "kept";
        if (await call(new URL(`/gmail/v1/users/me/drafts/${encodeURIComponent(content.draftId)}`, "https://www.googleapis.com"), { method: "DELETE" }).then(async (response) => { await response.body?.cancel(); return response.ok; }, () => false)) cleanup = "deleted";
      }
    } catch { /* unchecked */ }
    return cleanup === "deleted" ? "deleted" : cleanup === "kept" ? "kept: Household could not delete it; delete it in Gmail so it is not sent again" : cleanup === "edited" ? "kept: it was edited after it was sent; the newer version stays in your drafts" : "kept: Household could not check it; delete it in Gmail if it is the version that was sent, so it is not sent again";
  }
  /** A draft's current revision (its message id, new with every edit), or undefined when it is gone. */
  private async draftRevision(draftId: string, access: string, signal?: AbortSignal): Promise<string | undefined> {
    // Fenced as every provider request of the call is: checked first, and aborted with it.
    signal?.throwIfAborted();
    try {
      const now = await googleJson(this.fetcher, `https://www.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=minimal`, { headers: { authorization: `Bearer ${access}` }, ...(signal ? { signal } : {}) });
      return typeof now.message?.id === "string" ? now.message.id : undefined;
    } catch (error) {
      if (error instanceof GoogleHttpError && error.status === 404) return undefined;
      throw error;
    }
  }
  /** Drive's resumable upload: open a session with the metadata, then send the bytes to it. Works for any size. */
  /**
   * `headers`: the session start's, as an approval's request rebuilt them (what its pin covers); else made here from
   * the file.
   */
  private async upload(call: Call, url: URL, metadata: string, file: { bytes: Uint8Array; contentType: string }, opened?: () => void, headers?: Record<string, string>) {
    const start = await call(url, { method: "POST", body: metadata, headers: headers ?? { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": file.contentType, "x-upload-content-length": String(file.bytes.length) } });
    await start.body?.cancel();
    if (!start.ok) throw new GoogleHttpError(start.status);
    // The session must stay on the upload endpoint asked for: a token never goes anywhere a response points. It is
    // kept nowhere: it lives in this call only.
    const session = URL.parse(start.headers.get("location") ?? "");
    if (!session || session.protocol !== "https:" || session.host !== url.host || session.pathname !== url.pathname || session.username || session.password) throw new HouseholdError("Google did not open a usable upload session; nothing was uploaded. Retry shortly.");
    opened?.();
    const response = await call(session, { method: "PUT", body: file.bytes as Uint8Array<ArrayBuffer>, headers: { "content-type": file.contentType } }, TRANSFER_MS);
    if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
    return JSON.parse(await boundedText(response));
  }
  /** A stored file as is, or a Google Docs, Sheets, Slides or Drawings file exported (PDF by default). */
  private async download(call: Call, url: URL, params: { id: string; exportMimeType?: keyof typeof DRIVE_EXPORTS }) {
    const head = await call(url);
    if (!head.ok) { await head.body?.cancel(); throw new GoogleHttpError(head.status); }
    const meta = JSON.parse(await boundedText(head));
    if (typeof meta.name !== "string" || typeof meta.mimeType !== "string") throw new Error("invalid Drive metadata");
    if (meta.mimeType === "application/vnd.google-apps.folder") throw new HouseholdError("A folder cannot be downloaded; list its files with drive.files.list, q: '<folder id>' in parents");
    const workspace = meta.mimeType.startsWith("application/vnd.google-apps.");
    const formats = workspace ? EXPORTABLE[meta.mimeType.slice("application/vnd.google-apps.".length)] : undefined;
    if (workspace && !formats) throw new HouseholdError(`This Drive item (${meta.mimeType}) cannot be downloaded or exported`);
    if (formats && params.exportMimeType && !formats.includes(params.exportMimeType)) throw new HouseholdError(`This file exports as ${formats.join(", ")}; not as ${params.exportMimeType}`);
    if (!workspace && params.exportMimeType) throw new HouseholdError("exportMimeType is only for Google Docs, Sheets, Slides and Drawings; omit it to download this file as is");
    if (!workspace && Number(meta.size) > MAX_DRIVE_FILE_BYTES) throw new HouseholdError("This Drive file exceeds 50 MiB, the download limit");
    const exportType = workspace ? params.exportMimeType ?? "application/pdf" : undefined;
    const target = new URL(url); target.search = "";
    if (exportType) { target.pathname += "/export"; target.searchParams.set("mimeType", exportType); }
    else { target.searchParams.set("alt", "media"); target.searchParams.set("supportsAllDrives", "true"); }
    const response = await call(target, {}, TRANSFER_MS);
    if (!response.ok) {
      await response.body?.cancel();
      if (exportType && response.status === 403) throw new HouseholdError("Google refused to export this file (403); exports are limited to 10 MB. Open it in Drive and download it from there.");
      throw new GoogleHttpError(response.status);
    }
    const bytes = await boundedBytes(response, MAX_DRIVE_FILE_BYTES, "Google response too large: this Drive file exceeds 50 MiB, the download limit");
    const extension = exportType ? DRIVE_EXPORTS[exportType] : undefined;
    const name = inboxName(meta.name, extension);
    return { id: typeof meta.id === "string" ? meta.id : params.id, name, mimeType: exportType ?? meta.mimeType, size: bytes.length, bytes };
  }
  stop() { for (const id of this.active.keys()) this.abort(id); this.pending.clear(); }
}
