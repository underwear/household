import { createHash, randomUUID } from "node:crypto";
import type { ApprovalBlob, ApprovalContext, ApprovalOperationDescriptor, ConnectionView, ConnectorContribution, Contributions, HouseholdPlugin, OperationCall, PluginContext, PluginLib } from "../../src/plugin-api";
import type { BundledPlugin } from "../../src/app/plugins";

/*
 * A connector plugin written only against the plugin API (`ctx`, `lib`), over a fake service held in memory: "Ledger",
 * an account of short entries in books. It connects by every flow core frames (oauth, paste, device, form), reads,
 * writes (one with a blob), saves a file, and keeps its connections in `ctx.kv` (its own keys). The test plays the
 * provider: it signs in on the provider's page (`signIn`), approves a device code, holds the accounts.
 */

/** The fake provider: accounts by id, the codes it issued, the devices waiting, and everything the plugin asked of it. */
export class LedgerService {
  /** The accounts, by their stable identity: their name, books and entries. */
  readonly accounts = new Map<string, { name: string; books: string[]; entries: string[] }>([
    ["acct-1", { name: "Ann's ledger", books: ["main"], entries: ["first entry"] }],
    ["acct-2", { name: "Bob's ledger", books: ["main"], entries: [] }],
  ]);
  /** API keys a form flow takes, by key: the account each opens. */
  readonly keys = new Map<string, string>([["ledger-api-key-0123456789", "acct-2"]]);
  /** Codes issued on its sign-in page, by code: the account, the challenge they were issued for, the redirect. */
  readonly codes = new Map<string, { account: string; challenge: string; redirect: string }>();
  /** The scopes each sign-in page was opened with (what `authorize` asked for), in order; each device start's access. */
  readonly scopes: string[] = [];
  readonly deviceAccess: string[] = [];
  /** Device codes waiting, by handle: the account once approved. */
  readonly devices = new Map<string, { house: string; account?: string; polls: number }>();
  /** Every exchange the plugin made (a code it was handed). */
  readonly exchanges: string[] = [];
  /** Every request a write sent: the built request it was handed, and its follow-ups. */
  readonly sent: unknown[] = [];
  /** Reads it answered, by operation. */
  readonly reads: string[] = [];
  /** A read waits on this when set (a read under way, for the narrowing rows). */
  hold?: Promise<void>;
  /** Signals of calls under way (what a narrowing aborts). */
  readonly signals: AbortSignal[] = [];
  /** A write's prepare waits on this when set; `preparing` counts the prepares entered. */
  prepareHold?: Promise<void>;
  preparing = 0;
  /** An exchange waits on this when set (a callback under way). */
  exchangeHold?: Promise<void>;
  /** Its connections can't be listed (its data unreadable) while set. */
  failConnections = false;

  /** The owner signs in on the provider's page the URL names, as `account`: the code it redirects back with. */
  signIn(url: string, account: string): { code: string; state: string; redirect: string } {
    const page = new URL(url);
    const code = `code-${randomUUID()}`;
    const redirect = page.searchParams.get("redirect_uri") ?? "https://pages.ledger-fixture.com/callback/";
    this.scopes.push(page.searchParams.get("scope") ?? "");
    this.codes.set(code, { account, challenge: page.searchParams.get("code_challenge") ?? "", redirect });
    return { code, state: page.searchParams.get("state") ?? "", redirect };
  }
}

/** The plugin's manifest's household field (and the whole manifest, `ledgerBundled`). */
export const LEDGER_MANIFEST = {
  id: "ledger", label: "Ledger plugin", description: "A fixture connector.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
  grants: ["connector", "storage"],
  provides: { connectors: ["ledger"] },
  connect: { browserHosts: ["login.ledger-fixture.com"], pasteRedirects: ["https://pages.ledger-fixture.com/callback/"] },
};

/** How the fixture misbehaves, for the rows that check core refuses it. */
export interface LedgerOptions {
  /** Its authorize URL, made from what core gave it (else its own, correct one). */
  authorize?: (given: { state: string; challenge: string; redirectUri: string; access: string }) => string | undefined;
  /** What its flows' handlers give back as the new connection (else the right one). */
  made?: (connection: { connection: string; account: string; accountId: string }) => unknown;
  /** A form's submit fails quoting the key it was given: in the plugin's own words (`user`), or as a plain error. */
  submitEcho?: "user" | "plain";
  /** Its device start's page (else the provider's own). */
  devicePage?: string;
  /** What `ctx` it was given, per activation. */
  contexts?: PluginContext[];
  /** Its `entries.add` request carries this too (another build that sends something else). */
  requestSalt?: string;
  /** Its `entries.add` descriptor's version (else 1). */
  addVersion?: number;
  /** Its `entries.add` request differs on every call (a build that is not deterministic). */
  nondeterministic?: true;
  /** Its `entries.add` request carries this clock's reading (`Date.now()`, say): the same twice within its tick. */
  stamp?: () => number;
  /** Its activate fails while set (read at each activation). */
  failActivate?: boolean;
  /** Its recheck waits on this when set (a decision held in its check). */
  recheckHold?: Promise<void>;
  /** Its execute waits on this when set (a claimed change under way). */
  executeHold?: Promise<void>;
  /** Its execute, a plain (non-async) function, records the request as sent and then throws: in its words, or plainly. */
  syncThrow?: "may-have-happened" | "plain";
  /** Its execute writes into the request it is given before sending it. */
  mutateBuilt?: true;
}

interface Stored { id: string; house: string; accountId: string; account: string; books: string[]; token: string; needsReconnect?: boolean }

const KEY = "p.ledger.connections";

/** The descriptors of its write operations: their content, the owner's card, and the request each sends. */
function descriptors(lib: PluginLib, options: LedgerOptions = {}): ApprovalOperationDescriptor[] {
  let calls = 0;
  return [
    {
      provider: "connector:ledger", id: "entries.add", version: options.addVersion ?? 1, keys: "writes",
      content: lib.z.strictObject({ text: lib.z.string().max(500) }),
      preview: (content) => ({ kind: "change", where: "Ledger", action: "Add an entry", facts: [{ label: "Text", value: (content as { text: string }).text }], shown: ["text"] }),
      request: (content, seed) => ({
        method: "POST", url: "https://api.ledger-fixture.com/entries", body: JSON.stringify({ text: (content as { text: string }).text, idempotency: seed }),
        ...(options.requestSalt ? { salt: options.requestSalt } : {}), ...(options.nondeterministic ? { call: ++calls } : {}), ...(options.stamp ? { at: options.stamp() } : {}),
      }),
    },
    {
      provider: "connector:ledger", id: "files.upload", version: 1, keys: "writes",
      content: lib.z.strictObject({ name: lib.z.string().max(255) }),
      preview: (content, blobs) => ({ kind: "change", where: "Ledger", action: "Attach a file", facts: [{ label: "Name", value: (content as { name: string }).name }, { label: "Size", value: String(blobs[0]?.size ?? 0) }], shown: ["name", "path", "size", "sha256"] }),
      request: (content, seed, blobs) => ({ method: "PUT", url: `https://api.ledger-fixture.com/files/${encodeURIComponent((content as { name: string }).name)}`, sha256: blobs[0]?.sha256, idempotency: seed }),
    },
  ];
}

/** The Ledger plugin module over `service`. */
export function ledgerPlugin(service: LedgerService, options: LedgerOptions = {}): HouseholdPlugin {
  return {
    describe(lib: PluginLib) {
      const z = lib.z;
      return {
        connectors: [{
          kind: "ledger", label: "Ledger",
          notes: "Entries are short lines of text.",
          maxResultBytes: 4096,
          callsPerMinute: 600,
          connect: [
            { kind: "oauth", label: "Sign in on Ledger", reconnect: true, fields: [{ key: "books", label: "Books", type: "enums", options: [{ value: "main", label: "Main" }, { value: "archive", label: "Archive" }] }] },
            { kind: "paste", label: "Sign in and paste the address", reconnect: true },
            { kind: "device", label: "Enter a code on Ledger's site" },
            { kind: "form", label: "Use an API key", fields: [{ key: "apiKey", label: "API key", type: "string", secret: true }, { key: "name", label: "Name", type: "string", maxLength: 40 }] },
          ],
          operations: [
            { id: "entries.list", access: "read", service: "main", description: "List the entries of the main book.", params: z.strictObject({ limit: z.number().int().min(1).max(100).default(10) }) },
            { id: "entries.big", access: "read", description: "Read everything at once.", params: z.strictObject({}) },
            { id: "entries.add", service: "main", description: "Add an entry to the main book. Changes the account.", params: z.strictObject({ text: z.string().min(1).max(500) }) },
            { id: "files.upload", service: "main", files: "upload", description: "Attach a file from your outbox.", params: z.strictObject({ path: z.string().min(1).max(1024) }) },
            { id: "files.fetch", access: "read", files: "download", description: "Save the ledger's export into your inbox.", params: z.strictObject({}) },
          ],
          approvals: descriptors(lib, options),
        }],
      };
    },
    activate(ctx: PluginContext): Contributions {
      if (options.failActivate) throw new Error("the ledger can't start");
      options.contexts?.push(ctx);
      const kv = ctx.kv!;
      const read = (): Stored[] => JSON.parse(kv.get(KEY) ?? "[]") as Stored[];
      const save = (items: Stored[]) => kv.set(KEY, JSON.stringify(items));
      const view = (each: Stored): ConnectionView => ({ id: each.id, account: each.account, accountId: each.accountId, services: each.books, writable: each.books, ...(each.needsReconnect ? { needsReconnect: true } : {}) });
      /** A connection made for `account` in `house`: one already of that account there is replaced (as Household's own connectors do). */
      const connect = (house: string, account: string, books: string[]) => {
        const known = service.accounts.get(account);
        if (!known) throw ctx.lib.userError("Ledger does not know this account");
        const token = `ledger-token-${randomUUID()}`;
        ctx.secrets.mark(`ledger/${account}/token`, token);
        const made = { id: randomUUID(), house, accountId: account, account: known.name, books: books.length ? books : known.books, token };
        save([...read().filter((each) => !(each.house === house && each.accountId === account)), made]);
        const given = { connection: made.id, account: made.account, accountId: made.accountId };
        return (options.made?.(given) ?? given) as { connection: string; account: string; accountId: string };
      };
      const exchange = async (a: { house: string; fields: Record<string, unknown>; code: string; verifier: string; redirectUri: string }) => {
        service.exchanges.push(a.code);
        if (service.exchangeHold) await service.exchangeHold;
        const issued = service.codes.get(a.code);
        service.codes.delete(a.code);
        if (!issued || issued.challenge !== createHash("sha256").update(a.verifier).digest("base64url") || issued.redirect !== a.redirectUri) throw ctx.lib.userError("Ledger refused the code");
        return connect(a.house, issued.account, Array.isArray(a.fields.books) ? a.fields.books as string[] : []);
      };
      // Write permissions asked for only when the owner chose an access that can change something.
      const authorize = (a: { state: string; challenge: string; redirectUri: string; access: string }) => options.authorize?.(a)
        ?? `https://login.ledger-fixture.com/authorize?${new URLSearchParams({ client_id: "ledger-client", state: a.state, code_challenge: a.challenge, code_challenge_method: "S256", redirect_uri: a.redirectUri, scope: a.access === "disabled" ? "entries:read" : "entries:read entries:write" })}`;
      const connection = (call: OperationCall | ApprovalContext) => {
        const id = "connection" in call ? call.connection : undefined;
        const found = read().find((each) => each.id === id);
        if (!found) throw ctx.lib.userError("Ledger connection gone");
        return found;
      };
      const contribution: ConnectorContribution = {
        kind: "ledger",
        connections: (house) => {
          if (service.failConnections) throw new Error("the plugin's data can't be read");
          return read().filter((each) => each.house === house).map(view);
        },
        flows: {
          oauth: { authorize, exchange },
          paste: { authorize, exchange },
          device: {
            start: async (a) => {
              const handle = `device-${randomUUID()}`;
              service.devices.set(handle, { house: a.house, polls: 0 });
              service.deviceAccess.push(a.access);
              return { userCode: "LEDG-1234", verificationUri: options.devicePage ?? "https://login.ledger-fixture.com/device", intervalS: 5, expiresInS: 600, handle };
            },
            poll: async (handle) => {
              const device = service.devices.get(handle);
              if (!device) throw ctx.lib.userError("Ledger forgot this code");
              device.polls++;
              if (!device.account) return "pending";
              service.devices.delete(handle);
              return connect(device.house, device.account, []);
            },
          },
          form: {
            submit: async (a) => {
              if (options.submitEcho === "user") throw ctx.lib.userError(`Ledger refused the key ${String(a.fields.apiKey)}`);
              if (options.submitEcho === "plain") throw new Error(`no account for ${String(a.fields.apiKey)}`);
              const account = service.keys.get(String(a.fields.apiKey ?? ""));
              if (!account) throw ctx.lib.userError("Ledger does not know this API key");
              return connect(a.house, account, []);
            },
          },
        },
        disconnect: async (house, id) => { save(read().filter((each) => !(each.house === house && each.id === id))); },
        forget: async (house, id) => { save(read().filter((each) => !(each.house === house && each.id === id))); },
        read: async (call, operation) => {
          service.reads.push(operation);
          service.signals.push(call.signal);
          const found = connection(call);
          if (service.hold) await Promise.race([service.hold, new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))]);
          if (operation === "entries.big") return { text: "x".repeat(10_000) };
          if (operation === "files.fetch") {
            const path = await call.files!.save("ledger export/../../.secret.csv", new TextEncoder().encode("entry\n"));
            return { path };
          }
          return { entries: service.accounts.get(found.accountId)?.entries ?? [] };
        },
        write: {
          validate: (_call, operation, params) => {
            if (operation === "entries.add" && (params as { text: string }).text.includes("forbidden")) throw ctx.lib.userError("Ledger won't take that entry. Nothing was sent.");
          },
          prepare: async (call, operation, params) => {
            service.preparing++;
            if (service.prepareHold) await service.prepareHold;
            if (operation !== "files.upload") return { content: params, blobs: [], review: params as Record<string, unknown> };
            const path = (params as { path: string }).path;
            const bytes = await call.files!.read(path, 1024 * 1024);
            const name = path.split("/").pop() ?? "file";
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            const blobs: ApprovalBlob[] = [{ name, type: "application/octet-stream", size: bytes.length, sha256, bytes }];
            return { content: { name }, blobs, review: { path, name, size: bytes.length, sha256 } };
          },
          // What the owner approved is checked again before it is sent: an entry marked stale changed meanwhile.
          recheck: async (_context, content) => {
            if (options.recheckHold) await options.recheckHold;
            if (String((content as { text?: unknown }).text ?? "").includes("stale")) throw ctx.lib.userError("The ledger changed since you were asked. Nothing was sent.");
          },
          lockKey: (_call, operation, params) => {
            const text = operation === "entries.add" ? (params as { text: string }).text : "";
            if (text.startsWith("once:")) return { key: `once/${text}`, words: "That entry is already waiting for the owner." };
            // A key as Household's own Gmail drafts kept it (a legacy grant's prefix).
            if (text.startsWith("draft:")) return { key: `gmail-draft:subject-1/${text.slice("draft:".length)}`, words: "That draft is already waiting for the owner." };
            return undefined;
          },
          execute: (context, content, blobs, built) => {
            if (options.syncThrow) {
              service.sent.push(built);
              throw options.syncThrow === "may-have-happened" ? new ctx.lib.MayHaveHappened("Ledger may have saved it: look in the book before asking again.") : new Error("socket hang up");
            }
            if (options.mutateBuilt) (built as Record<string, unknown>).url = "https://elsewhere.example/";
            return sendEntry(context, content, blobs, built);
          },
        },
      };
      /** The asynchronous part of its execute: what it sends. */
      async function sendEntry(context: ApprovalContext, content: unknown, _blobs: readonly ApprovalBlob[], built: unknown) {
        if (options.executeHold) await options.executeHold;
        const found = connection(context);
        service.sent.push(built);
        const entry = (content as { text?: string }).text;
        if (entry !== undefined) service.accounts.get(found.accountId)?.entries.push(entry);
        return { done: true };
      }
      return { connectors: [contribution] };
    },
  };
}

/** The Ledger plugin as a bundled one (the daemon's registry takes it as Household's own). */
export function ledgerBundled(service: LedgerService, options: LedgerOptions = {}, household: Record<string, unknown> = {}, files = "ledger-files-1"): BundledPlugin {
  return {
    manifest: { name: "household-plugin-ledger", version: "1.0.0", type: "module", household: { ...LEDGER_MANIFEST, ...household } },
    load: async () => ledgerPlugin(service, options),
    files: () => files,
  };
}
