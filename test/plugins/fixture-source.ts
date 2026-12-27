import type { HouseholdPlugin, PluginContext, PluginLib, SecretRef, SourceOut, SourceRef } from "../../src/plugin-api";
import type { BundledPlugin } from "../../src/app/plugins";

/*
 * A credential source plugin written only against the plugin API (`ctx`, `lib`): "Vault", which mints short-lived
 * tokens for its accounts, over a fake service held in memory. Its accounts are per workspace (the test says which); at
 * each `keep` it publishes a fresh token for each ref it is handed (unless told to hold back), and remembers each `out`
 * it was given, so a test can publish late, on a superseded one, or for a ref it was never handed.
 */

/** The fake vault: each workspace's accounts, the tokens it minted, and every `keep` it was asked. */
export class VaultService {
  /** Its accounts, by workspace. */
  readonly accounts = new Map<string, string[]>([["work", ["acct-1", "acct-2"]], ["play", ["acct-9"]]]);
  /** How many tokens it minted. */
  minted = 0;
  /** Every `keep`: its generation, the refs it was handed, the `out` it publishes on. */
  readonly keeps: { generation: number; refs: readonly SecretRef[]; out: SourceOut }[] = [];
  /** Publish a token for each ref at `keep` (else the test publishes). */
  auto = true;
  /** When each token it mints runs out (none: it does not say). */
  expiresAt?: () => number;
  /** Its `accounts` fails while set. */
  failAccounts = false;
  /** Every `ctx` it was given, per activation. */
  readonly contexts: PluginContext[] = [];
  /** What each form it was handed held, in order (its secret field's value included: a test checks it was given once). */
  readonly submitted: Record<string, unknown>[] = [];
  /** The signal each form's submit was handed, in order. */
  readonly signals: AbortSignal[] = [];
  /** By `<workspace>/<account>`, the secret each account's form gave (what removing it must delete). */
  readonly kept = new Map<string, string>();
  /** Extra members of each account's view (a test's misbehaving plugin: a secret field shown back, say). */
  view: (house: string, id: string) => Record<string, unknown> = () => ({});
  /** Its form's submit fails with this while set (a provider's refusal quoting what it was given, say). */
  failSubmit?: (fields: Record<string, unknown>) => Error;
  /** It has no disconnect (an older plugin). */
  noDisconnect = false;
  /** Its form's submit waits for this while set. */
  hold?: Promise<void>;
  /** Its form's submit, once it has committed the account, waits for this while set, then fails with `failAfterCommit`. */
  afterCommit?: Promise<void>;
  failAfterCommit?: Error;
  /** Its disconnect waits for this while set; each one asked, as `<workspace>/<account>`. */
  disconnectHold?: Promise<void>;
  readonly disconnects: string[] = [];
  /** Its form replaces an account the workspace has (a plugin breaking the contract) while set. */
  replaces = false;
  /** Its disconnect of this account (`<workspace>/<account>`) fails after it deleted it, while set. */
  failAfterDisconnect?: string;
  /** Its disconnect of this account (`<workspace>/<account>`) fails while set. */
  failDisconnect?: string;

  /** A new token for `account`: long enough to be redacted, recognisable in a test. */
  token(account: string): string {
    return `vault-token-${account}-${++this.minted}-0123456789`;
  }

  /** The `out` of the latest `keep`. */
  get out(): SourceOut { return this.keeps.at(-1)!.out; }
  /** The refs of the latest `keep`. */
  get refs(): readonly SecretRef[] { return this.keeps.at(-1)?.refs ?? []; }
}

/** The hosts its values may go to. */
export const VAULT_HOSTS = ["api.vault-fixture.com", "uploads.vault-fixture.com"];

/** Its manifest's household field. */
export const VAULT_MANIFEST = {
  id: "vault", label: "Vault plugin", description: "A fixture credential source.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
  grants: ["credential-source"],
  provides: { credentialSources: [{ id: "vault", hosts: VAULT_HOSTS }] },
};

/** How the fixture misbehaves, for the rows that check core refuses it. */
export interface VaultOptions {
  /** What its describe gives for its source, in place of the right one. */
  described?: (lib: PluginLib) => unknown;
  /** What its activate gives for its source, in place of the right one. */
  contributed?: (right: Record<string, unknown>) => unknown;
}

/** The Vault plugin module over `service`. */
export function vaultPlugin(service: VaultService, options: VaultOptions = {}): HouseholdPlugin {
  return {
    describe(lib: PluginLib) {
      const right = { id: "vault", label: "Vault", target: "secret", connect: [{ kind: "form", label: "Add a vault account", fields: [{ key: "name", label: "Account", type: "string", maxLength: 40 }, { key: "secret", label: "Its secret", type: "string", secret: true, multiline: true }, { key: "scope", label: "Scope", type: "string", maxLength: 40 }] }] };
      return { credentialSources: [(options.described?.(lib) ?? right) as never] };
    },
    activate(ctx: PluginContext) {
      service.contexts.push(ctx);
      const right: Record<string, unknown> = {
        id: "vault",
        flows: { form: { submit: async (a: { house: string; fields: Record<string, unknown>; signal?: AbortSignal }) => {
          service.submitted.push({ ...a.fields });
          if (a.signal) service.signals.push(a.signal);
          if (service.hold) await service.hold;
          if (service.failSubmit) throw service.failSubmit(a.fields);
          const name = String(a.fields.name);
          const list = service.accounts.get(a.house) ?? [];
          // An add only adds (the contract): one the workspace has is removed first, then added again.
          if (list.includes(name) && !service.replaces) throw new Error(`${name} is already connected`);
          if (!list.includes(name)) service.accounts.set(a.house, [...list, name]);
          if (typeof a.fields.secret === "string") service.kept.set(`${a.house}/${name}`, a.fields.secret);
          if (service.afterCommit) await service.afterCommit;
          if (service.failAfterCommit) throw service.failAfterCommit;
          return { connection: name, account: `Vault ${name}`, accountId: name };
        } } },
        accounts: (house: string) => {
          if (service.failAccounts) throw new Error("the vault's account list can't be read");
          return (service.accounts.get(house) ?? []).map((id) => ({ id, account: `Vault ${id}`, accountId: id, services: [], writable: [], ...service.view(house, id) }));
        },
        ...(service.noDisconnect ? {} : {
          disconnect: async (house: string, account: string) => {
            service.disconnects.push(`${house}/${account}`);
            if (service.disconnectHold) await service.disconnectHold;
            if (service.failDisconnect === `${house}/${account}`) throw new Error("the vault would not let it go");
            service.accounts.set(house, (service.accounts.get(house) ?? []).filter((id) => id !== account));
            service.kept.delete(`${house}/${account}`);
            if (service.failAfterDisconnect === `${house}/${account}`) throw new Error("the vault answered badly after letting it go");
          },
        }),
        keep: (generation: number, refs: readonly SourceRef[], out: SourceOut) => {
          // A secret source is handed its secrets' refs only.
          service.keeps.push({ generation, refs: refs as readonly SecretRef[], out });
          if (!service.auto) return;
          for (const ref of refs) out.publish(ref, service.token(ref.account), service.expiresAt?.());
        },
      };
      return { credentialSources: [(options.contributed?.(right) ?? right) as never] };
    },
  };
}

/** The Vault plugin as a bundled one. */
export function vaultBundled(service: VaultService, options: VaultOptions = {}, household: Record<string, unknown> = {}): BundledPlugin {
  return {
    manifest: { name: "household-plugin-vault", version: "1.0.0", type: "module", household: { ...VAULT_MANIFEST, ...household } },
    load: async () => vaultPlugin(service, options),
  };
}

/**
 * The fixture's accounts as Household settled them (each added through it, as every real one is): written into the
 * records of the database at `path` for every account `service` has now (its own accounts are made by hand, not added).
 */
export async function settleVault(path: string, service: VaultService): Promise<void> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(path);
  try {
    for (const [house, ids] of service.accounts) for (const id of ids) db.run("INSERT INTO source_account_revisions (owner, source, house, account, revision) VALUES ('vault', 'vault', ?, ?, ?) ON CONFLICT (owner, source, house, account) DO UPDATE SET revision = excluded.revision", [house, id, `settled-${house}-${id}`]);
  } finally { db.close(); }
}
