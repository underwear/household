import { dirname, join } from "node:path";
import type { CodeSignin, CredentialKeys, CredentialSource, CredentialSourceDeps, DeviceSignin, Keeper, LiveCredentialSource, SigninInfo } from "../core/credential-source";
import type { AgentSubject } from "../core/egress";
import type { Endpoint } from "../core/network-policy";
import type { ConfigStore } from "../infra/config-store";
import { removeKeyFolder } from "../infra/key-folders";
import type { SubjectSpec } from "./gateway";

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
 * source's sign-in hosts alone (tunnelled, never intercepted); never a workspace's, nor a scout's.
 */
export function utilitySubject(pet: string, hosts: readonly Endpoint[]): SubjectSpec & { subject: AgentSubject } {
  return { subject: { kind: "agent", house: UTILITY_SUBJECT, pet, role: "utility" }, policy: { kind: "allowlist", allow: [...hosts] }, intercept: [] };
}

/** The config's keys as a source reads and saves its own. */
export function configKeys(config: Pick<ConfigStore, "load" | "addKey" | "updateKey">): CredentialKeys {
  return {
    find: async (name) => (await config.load()).keys.find((key) => key.name === name),
    add: async (name, fields) => { await config.addKey(name, fields); },
    update: async (name, fields) => { await config.updateKey(name, fields); },
  };
}

/** A source started, with its declaration. */
export interface StartedSource { source: CredentialSource; live: LiveCredentialSource }

/** The sources started, in the registry's order, each in its own folder beside `configFile`. */
export function startCredentialSources(sources: Iterable<CredentialSource>, configFile: string, deps: (source: CredentialSource) => Omit<CredentialSourceDeps, "root">): StartedSource[] {
  return [...sources].map((source) => ({ source, live: source.start({ root: credentialRoot(configFile, source), ...deps(source) }) }));
}

/** By harness, the keeper of its sign-ins' tokens: a harness without one keeps its sign-in keys without a token. */
export const keepersOf = (started: readonly StartedSource[]): Map<string, Keeper> =>
  new Map(started.map(({ source, live }) => [source.harness, live.refresh]));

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

/** The first source that signs in by a link out and a code typed back, and that sign-in. */
export function codeSignin(started: readonly StartedSource[]): { source: CredentialSource; flow: CodeSignin } | undefined {
  for (const { source, live } of started) if (live.mint?.kind === "code") return { source, flow: live.mint.flow };
  return undefined;
}

/** The first source that signs in by a device code, and that sign-in. */
export function deviceSignin(started: readonly StartedSource[]): { source: CredentialSource; flow: DeviceSignin } | undefined {
  for (const { source, live } of started) if (live.mint?.kind === "device") return { source, flow: live.mint.flow };
  return undefined;
}

/**
 * Key `key`'s folder deleted in every source's folder beside `configFile` (`<folder>/<key>/`), without starting any
 * source: a key removed while no daemon runs, so no renewal of it can be under way (whoever calls holds the instance
 * lock). Read from the sources' declared folders; the name checked before it becomes a path, no link followed.
 */
export async function removeSigninFolders(sources: Iterable<Pick<CredentialSource, "folder">>, configFile: string, key: string): Promise<void> {
  for (const source of sources) await removeKeyFolder(credentialRoot(configFile, source), key);
}
