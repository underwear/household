import type { SubscriptionMarker } from "../core/agent";
import type { BackupData } from "../core/backup-data";
import type { CredentialSource } from "../core/credential-source";
import type { Provider } from "../core/keys";
import { dirname, join } from "node:path";
import type { LegacyGrant } from "./plugin-host";
import type { DeletionSource } from "./key-deletions";

/*
 * The sign-ins' stores as core owns them (p6-design.md §4.5, §4.11): one folder beside household.yaml per source, one
 * folder per key in it, the files each key's folder holds. Described statically (each call compiles the same, from data alone), from Household's registry
 * (`LegacyGrant.signinStore`: the plugin of the store and its files) and the source's own declaration (its provider,
 * its marker with its exact parser, its folder, its data in backups), never from a plugin installed now: an override, a
 * failed manifest or a plugin turned off changes nothing of what core deletes, backs up or hands out.
 */

/** A store's names (its folder, each file): one plain lower-case segment, no dotfile, no `..`. */
const STORE_NAME = /^(?=.{1,63}$)[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;

/** One sign-in store, as core owns it. */
export interface SigninStoreSpec {
  /** The bundled plugin whose run may hold a key's store (`ctx.signins`): the registry's id of it. */
  readonly plugin: string;
  /** Its source's id: its records' (`<source>.delete.v1.<key>`), its backup's (`data/<source>/`). */
  readonly source: string;
  readonly provider: Provider;
  /** Its keys' marker, with the exact parser of its account (`claude-signin:<org>`). */
  readonly marker: SubscriptionMarker;
  /** Its folder beside household.yaml (`claude-auth`): one folder per key in it. */
  readonly folder: string;
  /** The files a key's folder holds (`credentials.json`, `account.json`): the only ones a store handle reads or writes. */
  readonly files: readonly string[];
  /** Its data in backups (core/backup-data.ts): the source's declaration's. */
  readonly backup: BackupData;
}

/**
 * The stores the registry `grants` names, each compiled with its source among `sources` (the declarations this build
 * has). Throws (a build's mistake, never an owner's) unless every store has its source, plain names, and its own source,
 * marker prefix, folder and plugin: one owner each.
 */
export function compileSigninStores(sources: readonly CredentialSource[], grants: Readonly<Record<string, LegacyGrant>>): SigninStoreSpec[] {
  const stores = Object.entries(grants).flatMap(([plugin, grant]): SigninStoreSpec[] => {
    const store = grant.signinStore;
    if (!store) return [];
    const source = sources.find((each) => each.id === store.source);
    if (!source) throw new Error(`sign-in store of ${plugin}: no credential source ${store.source} is declared`);
    if (!STORE_NAME.test(source.folder)) throw new Error(`sign-in store of ${plugin}: its folder is not a plain name`);
    if (!store.files.length || !store.files.every((file) => STORE_NAME.test(file)) || new Set(store.files).size !== store.files.length) throw new Error(`sign-in store of ${plugin}: its files are plain names, at least one, each once`);
    return [Object.freeze({ plugin, source: source.id, provider: source.provider, marker: source.marker, folder: source.folder, files: Object.freeze([...store.files]), backup: source.backup })];
  });
  for (const [what, of] of [["plugin", (each: SigninStoreSpec) => each.plugin], ["source", (each: SigninStoreSpec) => each.source], ["marker", (each: SigninStoreSpec) => each.marker.prefix], ["folder", (each: SigninStoreSpec) => each.folder]] as const) {
    const seen = stores.map(of);
    if (new Set(seen).size !== seen.length) throw new Error(`two sign-in stores share a ${what}`);
  }
  // No marker is another's start: a key's value names one store at most.
  for (const a of stores) for (const b of stores) if (a !== b && b.marker.prefix.startsWith(a.marker.prefix)) throw new Error("two sign-in stores' markers overlap");
  return stores;
}

/** Whether `key` is a sign-in of `store`: a key of its provider whose value starts with its marker (`namesSource`'s rule). */
export const namesStore = (store: Pick<SigninStoreSpec, "provider" | "marker">, key: { provider: string; value: string }): boolean =>
  key.provider === store.provider && key.value.startsWith(store.marker.prefix);

/**
 * The stores as a removal with Household stopped deletes from them (`removeKeyStopped`): none of their sources runs, so
 * core deletes `<folder>/<key>/` itself (infra/key-folders.ts), keyed by each source's id as the daemon's are.
 */
export const storeDeletionSources = (stores: readonly SigninStoreSpec[], configFile: string): DeletionSource[] =>
  stores.map((store) => ({ id: store.source, names: (key) => namesStore(store, key), on: () => false, root: join(dirname(configFile), store.folder) }));
