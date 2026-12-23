import { callersLost, chosenIncarnations, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../core/connector-bindings";
import { connectorWritePolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import type { ConnectorWrites } from "./connector-writes";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { googleConnectSchema, GOOGLE_SCOPES, GOOGLE_WRITE_SCOPES, type GoogleConnectionView, type GoogleService } from "../core/google-connectors";
import type { House } from "../core/household";
import { HouseholdError } from "../core/errors";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import { boundedBytes, boundedText, googleClient, googleJson, GoogleHttpError, MAX_DRIVE_FILE_BYTES, type GoogleFetch } from "../infra/google/client";
import { composeDraft, decodeMail, draftMessage, DRIVE_EXPORTS, googleRequest, operationCatalog, googleApprovalPreview, MAX_DRAFT_ATTACHMENT_BYTES, recipientAddresses, recipientLine, type MailAttachment } from "../infra/google/operations";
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
  /** The drafts (`Google account/draft`) with a card to send them waiting: one at a time each. */
  private draftsAwaiting = new Set<string>();
  private readonly client: { id: string; secret: string };
  private readonly fetcher: GoogleFetch;
  private readonly now: () => number;
  private readonly writes?: ConnectorWrites;
  private readonly files?: GoogleFiles;
  private readonly incarnation: (caller: PetIdentity) => string | undefined;
  private readonly gate?: CallerGate;
  constructor(private store: KeyValueStore, options: GoogleConnectorsOptions = {}) {
    this.client = options.client ?? googleClient();
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.writes = options.writes;
    this.files = options.files;
    this.incarnation = options.incarnation ?? (() => undefined);
    this.gate = options.gate;
  }
  private read(): Connection[] { return JSON.parse(this.store.get(KEY) ?? "[]"); }
  private write(items: Connection[]) { this.store.set(KEY, JSON.stringify(items)); }
  private view(c: Connection): GoogleConnectionView {
    return { writePolicy: connectorWritePolicy(c.writePolicy, !!c.writable?.length), id: c.id, email: c.email, services: [...c.services], writable: [...(c.writable ?? [])], pets: [...c.pets], connectedAt: c.connectedAt, needsReconnect: c.needsReconnect };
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
    const lost = saved.filter(c => !kept.includes(c) || callersLost(workspacePets(this.houses, c.house), workspacePets(houses, c.house), c.pets));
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
    const items = this.read();
    const bound = items.filter(c => c.house === house && c.pets.includes(pet));
    if (!bound.length) return;
    for (const c of bound) { c.pets = c.pets.filter(name => name !== pet); this.abort(c.id); }
    this.write(items);
  }
  /** The bots bound to any connection of the workspace (a bot taken out of the config among them): what a deletion clears. */
  boundBots(house: string) { return [...new Set(this.read().filter(c => c.house === house).flatMap(c => c.pets))]; }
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
    const bound = target && (!sameAccount || sameAccount(target)) ? target.pets : undefined;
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
    const pets = this.pets(house, parsed.data.pets, target?.pets);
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
      // Reconnecting replaces this account's grants and services; no accumulated hidden permissions.
      if (old) this.abort(old.id);
      const c: Connection = { id: randomUUID(), house: p.house, subject: identity.sub, email: identity.email, services, writable, pets, writePolicy: p.writePolicy, connectedAt: new Date(this.now()).toISOString(), accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: this.expiry(tokens.expires_in), needsReconnect: false };
      this.write([...items.filter(i => i !== old), c]);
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
    const allowed = this.pets(house, pets, c.pets);
    if (policy !== undefined) c.writePolicy = connectorWritePolicySchema.parse(policy);
    c.pets = allowed; this.write(items); this.abort(id);
    return this.view(c);
  }
  private abort(id: string) { this.active.get(id)?.abort(); this.active.delete(id); }
  disconnect(house: string, id: string) {
    this.house(house);
    const items = this.read();
    if (!items.some(c => c.house === house && c.id === id)) throw new HouseholdError("Connection not found");
    this.abort(id); this.write(items.filter(c => c.house !== house || c.id !== id));
    // Google revocation affects the entire shared client grant, including other houses/installations.
    // Disconnect deletes this local connection only; the UI links to Google's account-wide revocation.
  }
  available(caller: PetIdentity) { return !this.gate?.revoked(caller) && mayUseConnectors(workspacePets(this.houses, caller.house), caller.pet); }
  /** Whether `caller` may use the connection `c` now (`core/connector-bindings.ts`). */
  private usable(caller: PetIdentity, c: Connection) { return !this.gate?.revoked(caller) && c.house === caller.house && mayUse(workspacePets(this.houses, caller.house), c.pets, caller.pet); }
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
    if (write && (!c.writable?.includes(service) || connectorWritePolicy(c.writePolicy, !!c.writable?.length) === "disabled")) throw new HouseholdError(`This account's ${service} is read only; the owner can reconnect it with Ask me first or Full access on the workspace's Connectors page`);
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
    /** Where the change goes: the operation's own endpoint, or (a draft sent as a new message) messages.send. */
    let target = url;
    /** A draft sent as a new message: its id and the revision (message id) reviewed, deleted once sent if unchanged. */
    let draft: { id: string; revision: string; access: string } | undefined;
    /** The draft this request holds the one waiting card of, and whether the request has ended (it takes none then). */
    let awaiting: string | undefined, ended = false;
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
          const response = await call(target, { method: init.method, body: init.body, headers: init.headers as Record<string, string> | undefined });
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
        if (draft) {
          // Sent: the draft goes, so it is not sent twice, but only the revision sent; a newer one (edited meanwhile)
          // stays. A draft that stays is said so, never an error (the email went).
          // The email went: a cleanup cut off (its bot's access ended meanwhile) or failing keeps the draft, said so,
          // never an "outcome unknown".
          let cleanup: "deleted" | "kept" | "edited" | "unchecked" = "unchecked";
          try {
            const unchanged = (await this.draftRevision(draft.id, draft.access, signal)) === draft.revision;
            if (!unchanged) cleanup = "edited";
            else {
              cleanup = "kept";
              if (await call(new URL(`/gmail/v1/users/me/drafts/${encodeURIComponent(draft.id)}`, "https://www.googleapis.com"), { method: "DELETE" }).then(async (response) => { await response.body?.cancel(); return response.ok; }, () => false)) cleanup = "deleted";
            }
          } catch { /* unchecked */ }
          data = { ...(data as Record<string, unknown>), draft: cleanup === "deleted" ? "deleted" : cleanup === "kept" ? "kept: Household could not delete it; delete it in Gmail so it is not sent again" : cleanup === "edited" ? "kept: it was edited after it was sent; the newer version stays in your drafts" : "kept: Household could not check it; delete it in Gmail if it is the version that was sent, so it is not sent again" };
        }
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
    if (write && (connectorWritePolicy(c.writePolicy, !!c.writable?.length) === "approval" || (clientRequestId !== undefined && this.writes))) {
      if (!this.writes) throw new HouseholdError("Connector approval service is unavailable; nothing changed");
      const requireApproval = connectorWritePolicy(c.writePolicy, !!c.writable?.length) === "approval";
      // The owner approves where an email goes: recipients its card cannot read as addresses are refused, not guessed.
      if (requireApproval && operation === "gmail.messages.send") {
        const mail = review as { to: string[]; cc?: string[]; bcc?: string[] };
        for (const list of [mail.to, mail.cc ?? [], mail.bcc ?? []]) {
          if (recipientAddresses(recipientLine(list)) === undefined) throw new HouseholdError(`Household can't read "${list.join(", ")}" as email addresses, so it won't send this email for approval. Write each recipient as name@example.org or Name <name@example.org>. Nothing was sent.`);
        }
      }
      // A draft is not sent as it is: it is read into an email's fields, the card shows them, and a new message composed
      // from exactly those is sent in its thread, then the draft is deleted. What can't be read so is refused. A draft ID
      // is mutable: preparation runs after deduplication, so a retry of a sent draft still returns its result.
      const prepare = spec.file === "upload" ? snapshot : requireApproval && operation === "gmail.drafts.send" ? async (preparationSignal: AbortSignal) => {
        const access = await this.access(this.allowed(caller, id, "gmail", true));
        this.allowed(caller, id, "gmail", true);
        const draftId = (review as { id: string }).id;
        // One card per draft at a time, per Gmail account (connected in any workspace): a second request for it waits
        // for the first's answer instead. Taken only while this request lives: never after it was cancelled or ended
        // (an await above may outlast it), and released when it ends, however it ends.
        const key = `${c.subject}/${draftId}`;
        if (ended) throw new HouseholdError("The request ended before the draft was read. Nothing was sent.");
        preparationSignal.throwIfAborted();
        if (this.draftsAwaiting.has(key)) throw new HouseholdError("A card to send this draft is already waiting for the owner's answer; wait for it instead of asking again. Nothing was sent.");
        this.draftsAwaiting.add(key);
        awaiting = key;
        const preparing = () => AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), preparationSignal]);
        const full = await googleJson(this.fetcher, `https://www.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`, { headers: { authorization: `Bearer ${access}` }, signal: preparing() });
        if (typeof full.message?.id !== "string" || !full.message.payload) throw new HouseholdError("The Gmail draft changed or could not be reviewed. Read it again before requesting approval.");
        const refuse = (why: string) => new HouseholdError(`Household can't show this draft for review (${why}), so it won't send it. Nothing was sent.`);
        const read = draftMessage(decodeMail(full.message, true));
        if ("why" in read) throw refuse(read.why);
        const files: MailAttachment[] = [];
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
          files.push({ name: file.name, type: file.type, bytes });
        }
        const composed = composeDraft(draftId, read.fields, files);
        if (!composed) throw refuse("a recipient, its subject or a reference is too long or malformed for an email");
        target = composed.url;
        init.body = composed.body;
        init.headers = { "content-type": "application/json" };
        draft = { id: draftId, revision: full.message.id, access };
        return composed.review;
      } : undefined;
      // Approved: the draft is read again, and sent only if it is still the revision the owner saw.
      const recheck = async (signal: AbortSignal) => {
        if (!draft) return;
        const access = await this.access(this.allowed(caller, id, "gmail", true));
        draft.access = access;
        const revision = await this.draftRevision(draft.id, access, signal).catch(() => { throw new HouseholdError("Household could not check the draft again before sending it, so it didn't send it. Ask again shortly."); });
        if (revision !== draft.revision) throw new HouseholdError("The draft changed (or was removed) after you were asked to approve it, so Household didn't send it. Nothing was sent; ask again to send it as it is now.");
      };
      try {
        return await this.writes.run({ caller, gate: this.gate, provider: "google", connection: id, account: c.email, operation, requireApproval, params: review, prepare, label: "Google", preview: (reviewed) => googleApprovalPreview(operation, reviewed), clientRequestId, signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]), validate: () => { this.allowed(caller, id, spec.service, true); }, recheck, execute,
          // What it holds in memory while it waits: an upload's bytes, a draft's composed email (counted by the caps).
          held: () => (file?.bytes.length ?? 0) + (draft && typeof init.body === "string" ? init.body.length : 0) });
      } finally {
        ended = true;
        if (awaiting) this.draftsAwaiting.delete(awaiting);
      }
    }
    if (spec.file === "upload") await snapshot();
    return execute(signal);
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
  private async upload(call: Call, url: URL, metadata: string, file: { bytes: Uint8Array; contentType: string }) {
    const start = await call(url, { method: "POST", body: metadata, headers: { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": file.contentType, "x-upload-content-length": String(file.bytes.length) } });
    await start.body?.cancel();
    if (!start.ok) throw new GoogleHttpError(start.status);
    // The session must stay on the upload endpoint asked for: a token never goes anywhere a response points.
    const session = URL.parse(start.headers.get("location") ?? "");
    if (!session || session.protocol !== "https:" || session.host !== url.host || session.pathname !== url.pathname || session.username || session.password) throw new HouseholdError("Google did not open a usable upload session; nothing was uploaded. Retry shortly.");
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
