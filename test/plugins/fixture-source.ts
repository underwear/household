import type { HouseholdPlugin, PluginContext, PluginLib, SourceOut, SourceRef } from "../../src/plugin-api";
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
  readonly keeps: { generation: number; refs: readonly SourceRef[]; out: SourceOut }[] = [];
  /** Publish a token for each ref at `keep` (else the test publishes). */
  auto = true;
  /** When each token it mints runs out (none: it does not say). */
  expiresAt?: () => number;
  /** Its `accounts` fails while set. */
  failAccounts = false;
  /** Every `ctx` it was given, per activation. */
  readonly contexts: PluginContext[] = [];

  /** A new token for `account`: long enough to be redacted, recognisable in a test. */
  token(account: string): string {
    return `vault-token-${account}-${++this.minted}-0123456789`;
  }

  /** The `out` of the latest `keep`. */
  get out(): SourceOut { return this.keeps.at(-1)!.out; }
  /** The refs of the latest `keep`. */
  get refs(): readonly SourceRef[] { return this.keeps.at(-1)?.refs ?? []; }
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
      const right = { id: "vault", label: "Vault", target: "secret", connect: [{ kind: "form", label: "Add a vault account", fields: [{ key: "name", label: "Account", type: "string", maxLength: 40 }] }] };
      return { credentialSources: [(options.described?.(lib) ?? right) as never] };
    },
    activate(ctx: PluginContext) {
      service.contexts.push(ctx);
      const right: Record<string, unknown> = {
        id: "vault",
        flows: { form: { submit: async (a: { fields: Record<string, unknown> }) => ({ connection: String(a.fields.name), account: String(a.fields.name), accountId: String(a.fields.name) }) } },
        accounts: (house: string) => {
          if (service.failAccounts) throw new Error("the vault's account list can't be read");
          return (service.accounts.get(house) ?? []).map((id) => ({ id, account: `Vault ${id}`, accountId: id, services: [], writable: [] }));
        },
        keep: (generation: number, refs: readonly SourceRef[], out: SourceOut) => {
          service.keeps.push({ generation, refs, out });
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
