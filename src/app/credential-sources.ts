import { dirname, join } from "node:path";
import { KeyEditRefused, KeyEditUncertain, KeyKindChanged, namesSource, type CredentialKeys, type CredentialSource, type CredentialSourceDeps, type Keeper, type LiveCredentialSource, type SigninInfo, type SigninMint } from "../core/credential-source";
import type { AgentKey } from "../core/keys";
import type { AgentSubject } from "../core/egress";
import type { Endpoint } from "../core/network-policy";
import type { KeyRef } from "../core/plugin";
import type { ConfigStore, EditOptions } from "../infra/config-store";
import type { Household } from "../core/household";
import { readKeyFile, readKeyFileSync, removeKeyFile, removeKeyFolder, writeKeyFile } from "../infra/key-folders";
import { sweepLegacy } from "../infra/legacy-sweep";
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

/**
 * A config edit's outcome as the store saw it (`publishing`, `afterWrite`), never inferred from an error's class:
 * thrown before its text could be published (a check, the lock, the write count, the temporary file), definitely
 * refused (`KeyEditRefused`, household.yaml as it was); thrown once its rename was asked for and before it was told
 * written, `KeyEditUncertain`; once written, committed (a failure after it changes nothing).
 */
async function keyEdit(name: string, run: (options: EditOptions) => Promise<unknown>, refusal?: () => Error | undefined): Promise<void> {
  let began = false, committed = false;
  try {
    await run({ publishing: () => { began = true; }, afterWrite: () => { committed = true; } });
  } catch (error) {
    if (committed) return;
    if (began) throw new KeyEditUncertain(name);
    throw refusal?.() ?? new KeyEditRefused(name, error);
  }
}

/** The config's keys as a source reads and saves its own, each edit telling its outcome (`keyEdit`). */
export function configKeys(config: Pick<ConfigStore, "load" | "addKey" | "updateKey">, permit?: unknown): CredentialKeys {
  return {
    find: async (name) => (await config.load()).keys.find((key) => key.name === name),
    // `permit`: what its adds carry to the key guards (a built-in source's own, its attempt's fence lets it through).
    add: (name, fields, still) => keyEdit(name, (options) => config.addKey(name, fields, {
      ...options,
      ...(permit === undefined ? {} : { permit }),
      ...(still ? { precondition: () => (still() ? undefined : "no longer wanted") } : {}),
    })),
    // A source's own replacement, asked again under the config's lock: never over another kind of key put there
    // meanwhile, and only while its caller still wants it (`still`).
    update: (name, fields, replaces, still) => {
      let changed = false;
      return keyEdit(name, (options) => config.updateKey(name, fields, {
        ...options,
        ...(replaces || still ? { precondition: (household: Household) => {
          if (still && !still()) return "no longer wanted";
          const current = household.keys.find((key) => key.name === name);
          changed = replaces !== undefined && current !== undefined && !replaces(current);
          return changed ? "another kind of key" : undefined;
        } } : {}),
      }), () => (changed ? new KeyKindChanged(name) : undefined));
    },
  };
}

/** A source started, with its declaration. */
export interface StartedSource { source: CredentialSource; live: LiveCredentialSource }

/** The sources started, in the registry's order, each in its own folder beside `configFile`. */
export function startCredentialSources(sources: Iterable<CredentialSource>, configFile: string, deps: (source: CredentialSource) => Omit<CredentialSourceDeps, "root">): StartedSource[] {
  // A stored source (its plugin keeps its keys, core its files: p68-design.md §2.1) is never started here.
  return [...sources].flatMap((source) => (source.start ? [source as CredentialSource & Required<Pick<CredentialSource, "start">>] : [])).map((source) => {
    const root = credentialRoot(configFile, source);
    // Its forget deletes through core's checked removal (infra/key-folders.ts), under its own lock.
    return { source, live: source.start({
      root, removeKey: async (key) => { await removeKeyFolder(root, key); },
      readKeyFile: (key, file, max) => readKeyFile(root, key, file, max),
      writeKeyFile: (key, file, text) => writeKeyFile(root, key, file, text),
      removeKeyFile: async (key, file) => { await removeKeyFile(root, key, file); },
      readKeyFileSync: (key, file, max) => readKeyFileSync(root, key, file, max),
      sweepLegacy: (spec, sweep) => sweepLegacy(root, spec, sweep),
      ...deps(source),
    }) };
  });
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

/**
 * Whose sign-in key `key` is: asked of the one source its provider and value (its marker) name, never of another that
 * happens to hold a folder of that name; that source shows it only for the account the marker names.
 */
export function signinInfo(started: readonly StartedSource[], key: Pick<AgentKey, "name" | "provider" | "value">): SigninInfo | undefined {
  const owner = started.find(({ source }) => namesSource(source, key));
  return owner?.live.info(key.name, key.value);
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
