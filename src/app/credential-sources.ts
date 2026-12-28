import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { KeyKindChanged, type CredentialKeys, type CredentialSource, type CredentialSourceDeps, type Keeper, type LiveCredentialSource, type SigninInfo, type SigninMint } from "../core/credential-source";
import type { AgentSubject } from "../core/egress";
import type { Endpoint } from "../core/network-policy";
import type { KeyRef } from "../core/plugin";
import type { ConfigStore } from "../infra/config-store";
import { removeKeyFolder } from "../infra/key-folders";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import type { SubjectSpec } from "./gateway";
import type { KeySource } from "./source-values";

/*
 * The credential sources as the rest of Household uses them: found in the registry (`knownCredentialSources`,
 * app/agents.ts), started once per process, and asked by what they declare, never by which they are.
 */

/** A source's folder: beside the config. */
export const credentialRoot = (configFile: string, source: Pick<CredentialSource, "folder">) => join(dirname(configFile), source.folder);

/** The house Household's own sign-in VMs are under, as the gateway knows them (`utilitySubject`): a name no workspace may take. */
export const UTILITY_SUBJECT = "household-auth";

/**
 * Sign-in VM `pet`'s network subject: its own (`utility`), under the name Household keeps for them, reaching its
 * source's sign-in hosts alone (tunnelled, never intercepted), and only where they resolve to public addresses
 * (`reach: "public"`): a declared name is no exact entry the owner wrote, so a resolver answering with a local address
 * never takes a VM holding sign-in tokens onto the local network. Never a workspace's subject, nor a scout's.
 */
export function utilitySubject(pet: string, hosts: readonly Endpoint[]): SubjectSpec & { subject: AgentSubject } {
  return { subject: { kind: "agent", house: UTILITY_SUBJECT, pet, role: "utility" }, policy: { kind: "allowlist", allow: hosts.map(({ host, port }) => ({ host, port, reach: "public" as const })) }, intercept: [] };
}

/** The config's keys as a source reads and saves its own. */
export function configKeys(config: Pick<ConfigStore, "load" | "addKey" | "updateKey">): CredentialKeys {
  return {
    find: async (name) => (await config.load()).keys.find((key) => key.name === name),
    add: async (name, fields) => { await config.addKey(name, fields); },
    // A source's own replacement, asked again under the config's lock: never over another kind of key put there meanwhile.
    update: async (name, fields, replaces) => {
      let changed = false;
      try {
        await config.updateKey(name, fields, replaces ? { precondition: (household) => {
          const current = household.keys.find((key) => key.name === name);
          changed = current !== undefined && !replaces(current);
          return changed ? "another kind of key" : undefined;
        } } : {});
      } catch (error) {
        if (changed) throw new KeyKindChanged(name);
        throw error;
      }
    },
  };
}

/** A source started, with its declaration. */
export interface StartedSource { source: CredentialSource; live: LiveCredentialSource }

/** The sources started, in the registry's order, each in its own folder beside `configFile`. */
export function startCredentialSources(sources: Iterable<CredentialSource>, configFile: string, deps: (source: CredentialSource) => Omit<CredentialSourceDeps, "root">): StartedSource[] {
  return [...sources].map((source) => ({ source, live: source.start({ root: credentialRoot(configFile, source), ...deps(source) }) }));
}

/** By source id, the keeper of its sign-ins' tokens: a source without one keeps its sign-in keys without a token. */
export const keepersOf = (started: readonly StartedSource[]): Map<string, Keeper> =>
  new Map(started.map(({ source, live }) => [source.id, live.refresh]));

/**
 * Source `id`'s keeper as a key source of `SourceValues`, told what to keep as a plugin's source is (p6-design.md §4.3):
 * each `keep` starts a keeper for the keys it is handed (none: none), whose tokens, renewals and ends go to that
 * generation's `out`. Once that reload has committed, it is the keeper in force and the one before is stopped; one whose
 * reload failed, or was replaced first, is stopped. `whose`: whose sign-ins they are, as the log names them when its
 * keeper can't start ("harness claude-code-tmux").
 */
export function keeperSource(id: string, keeper: Keeper, whose: string): KeySource {
  let inForce: { stop(): void } | undefined;
  /** Every keeper started and not stopped yet: Household's stop ends them all. */
  const running = new Set<{ stop(): void }>();
  let stopped = false;
  const end = (session: { stop(): void } | undefined) => {
    if (!session) return;
    running.delete(session);
    session.stop();
  };
  return {
    id,
    async keep(_generation, refs, out, given) {
      const refOf = (name: string): KeyRef => refs.find((ref) => ref.key === name) ?? { target: "key", key: name, account: "" };
      /** By key, the renewals this keeper said started and not yet ended, each settled when it says so. */
      const underway = new Map<string, (() => void)[]>();
      let session: { stop(): void } | undefined;
      if (refs.length && !stopped) {
        try {
          session = await keeper({
            keys: [...given.keys],
            log: given.log,
            onToken: (name, token, expiresAt) => { if (token) out.publish(refOf(name), token, expiresAt); else out.withdraw(refOf(name)); },
            renewing: (name, started) => {
              const open = underway.get(name) ?? [];
              underway.set(name, open);
              if (!started) { open.shift()?.(); return; }
              let done!: () => void;
              const over = new Promise<void>((settle) => { done = settle; });
              open.push(done);
              out.renewing(refOf(name), over);
            },
            ended: (name) => out.ended(refOf(name)),
            mayRenew: given.mayRenew,
            committed: out.committed,
            reloaded: out.reloaded,
          });
          running.add(session);
        } catch {
          // Fixed words: what a keeper says may quote a store.
          given.log(`the sign-ins of ${whose} could not be checked; their bots wait for the next reload`);
          for (const ref of refs) out.withdraw(ref);
        }
      }
      if (stopped) end(session);
      void out.committed.then((committed) => {
        if (!committed) { end(session); return; }
        if (inForce !== session) end(inForce);
        inForce = session;
      });
    },
    // Found off: its keepers end; a later keep (on again) starts its own.
    off() {
      for (const session of [...running]) end(session);
      inForce = undefined;
    },
    stop() {
      stopped = true;
      for (const session of [...running]) end(session);
      inForce = undefined;
    },
  };
}

/** The started sources' keepers as key sources, each by its id; `extra`: more by id, each in place of a started one's. */
export function keeperSources(started: readonly StartedSource[], extra: ReadonlyMap<string, Keeper> = new Map()): KeySource[] {
  const keepers = new Map([...keepersOf(started), ...extra]);
  return [...keepers].map(([id, keeper]) => {
    const source = started.find((each) => each.source.id === id)?.source;
    return keeperSource(id, keeper, source ? `harness ${source.harness}` : `credential source ${id}`);
  });
}

/** Whose sign-in key `key` is, from the first source holding one of that name. */
export function signinInfo(started: readonly StartedSource[], key: string): SigninInfo | undefined {
  for (const { live } of started) {
    const info = live.info(key);
    if (info) return info;
  }
  return undefined;
}

/**
 * A removed key's sign-in, forgotten by every source holding one of its name (its tokens, a refresh token too, go with
 * the key), each after any renewal of it.
 */
export async function forgetSignin(started: readonly StartedSource[], key: string): Promise<void> {
  for (const { live } of started) await live.forget?.(key);
}

/** A source's way to make a new sign-in, found by the source's id (`signinFlows`). */
export interface SigninFlow { source: CredentialSource; mint: SigninMint }

/** The started sources that make new sign-ins, each with its flow, in the registry's order: looked up by source id. */
export const signinFlows = (started: readonly StartedSource[]): SigninFlow[] =>
  started.flatMap(({ source, live }) => (live.mint ? [{ source, mint: live.mint }] : []));

/**
 * Key `key`'s folder deleted in every source's folder beside `configFile` (`<folder>/<key>/`), without starting any
 * source: a key removed while no daemon runs, so no renewal of it can be under way (whoever calls holds the instance
 * lock). Read from the sources' and the sign-in stores' declared folders (each once); the name checked before it becomes
 * a path, no link followed. Every folder is tried, whatever one of them refuses; then what was left is said, folder by
 * folder (removed by hand, or by `house key rm` again once fixed): no record keeps it (offline removal is recordless).
 */
/** Whether key `key` has a folder in any of `sources`' folders beside `configFile` (a link or anything else counts: there is something to clean). */
export async function signinFoldersPresent(sources: Iterable<Pick<CredentialSource, "folder">>, configFile: string, key: string): Promise<boolean> {
  assertName("key", key);
  for (const source of sources) if (await lstat(join(credentialRoot(configFile, source), key)).then(() => true, () => false)) return true;
  return false;
}

export async function removeSigninFolders(sources: Iterable<Pick<CredentialSource, "folder">>, configFile: string, key: string): Promise<void> {
  assertName("key", key); // before a name can become a path: no `..`, no `/`
  const roots = [...new Set([...sources].map((source) => credentialRoot(configFile, source)))];
  const left: string[] = [];
  for (const root of roots) {
    try { await removeKeyFolder(root, key); } catch (error) {
      left.push(error instanceof HouseholdError ? error.message : `${join(root, key)} could not be removed (${(error as NodeJS.ErrnoException).code ?? "error"}): remove it by hand`);
    }
  }
  if (left.length) throw new HouseholdError(`key '${key}' was removed, but not all of its sign-in: ${left.join("; ")}`);
}
