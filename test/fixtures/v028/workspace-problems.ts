/*
 * A frozen copy of v0.28's workspace checks that read scouts, capabilities and secrets (src/core/workspace-problems.ts
 * and the helpers of src/core/scouts.ts it calls, at main 24936908), on household.yaml as v0.28's own schema parses it
 * (`./config-schema.ts`). v0.28 pauses a workspace any of these flags: a test runs them on every config this release
 * writes, so going back to v0.28 is a plain binary swap that pauses nothing. Never edit it to follow a change here.
 */
import type { z } from "zod";
import { isWholeInternet, type AllowEntry } from "../../../src/core/network-policy";
import type { configSchemas } from "./config-schema";

type File = NonNullable<z.infer<ReturnType<typeof configSchemas>["householdFile"]>>;
type House = File["houses"][string];
type Capability = NonNullable<House["capabilities"]>[number];
type Scout = NonNullable<House["scouts"]>[number];

const blueprintCapabilities = (blueprint: Pick<Scout, "name" | "capabilities">, capabilities: readonly Capability[]): string[] =>
  [...blueprint.capabilities, ...capabilities.filter(capability => capability.owner === blueprint.name).map(capability => capability.name)];

function workspaceHost(workspace: Scout["workspace"]): AllowEntry | undefined {
  if (!workspace) return undefined;
  try { const url = new URL(workspace.repo); return url.protocol === "https:" ? { host: url.hostname.toLowerCase(), port: Number(url.port || 443) } : undefined; }
  catch { return undefined; }
}

function scoutNetwork(scout: Pick<Scout, "capabilities" | "workspace">, capabilities: readonly Capability[]) {
  const used = scout.capabilities.flatMap(name => capabilities.filter(capability => capability.name === name));
  const limiting = used.filter(capability => !capability.network.any);
  const repo = workspaceHost(scout.workspace);
  const allow = [...limiting.flatMap(capability => capability.network.allow), ...(repo ? [repo] : [])];
  const unique = [...new Map(allow.map(entry => [`${entry.host}:${entry.port}`, entry])).values()];
  return { open: limiting.length === 0 || unique.some(isWholeInternet), allow: limiting.length === 0 ? (repo ? [repo] : []) : unique };
}

function routineBlocker(network: { open: boolean; allow: AllowEntry[] }): string | undefined {
  if (network.open) return "Reaches the open internet";
  const wildcard = network.allow.find(entry => entry.host.startsWith("*"));
  return wildcard ? "routine needs exact hosts" : undefined;
}

function scoutProblems(scout: Pick<Scout, "capabilities">, capabilities: readonly Capability[], envOf: (secret: string) => string | undefined): string[] {
  const problems: string[] = [];
  for (const name of scout.capabilities) if (!capabilities.some(capability => capability.name === name)) problems.push(`unknown capability '${name}'`);
  const seen = new Map<string, string>();
  const keys = scout.capabilities.flatMap(name => (capabilities.find(capability => capability.name === name)?.keys ?? []).map(key => ({ ...key, capability: name })));
  for (const key of keys) {
    const env = key.via === "vm" ? key.env : envOf(key.secret);
    if (!env) continue;
    const first = seen.get(env);
    if (first && first !== key.capability) problems.push(`${env} is in both ${first} and ${key.capability}`);
    else if (first) problems.push(`${env} is used twice in ${key.capability}`);
    seen.set(env, key.capability);
  }
  return problems;
}

/** What v0.28 pauses a workspace over, of its scouts, capabilities and secrets: none, and it runs. */
export function v028ScoutProblems(file: File): string[] {
  const problems: string[] = [];
  for (const [name, house] of Object.entries(file.houses)) {
    const secrets = house.secrets;
    const capabilities = house.capabilities ?? [];
    for (const capability of capabilities) for (const key of capability.keys) {
      const secret = secrets[key.secret];
      if (!secret || !secret.onlyForCapabilities?.includes(capability.name)) problems.push(`capability '${name}/${capability.name}' key '${key.secret}' must be a secret restricted to this capability and workspace`);
    }
    for (const capability of capabilities) if (capability.owner && !house.scouts?.some(scout => scout.name === capability.owner)) problems.push(`capability '${name}/${capability.name}' belongs to unknown scout blueprint '${capability.owner}'`);
    for (const scout of house.scouts ?? []) {
      for (const listed of scout.capabilities) if (capabilities.find(capability => capability.name === listed)?.owner) problems.push(`scout '${name}/${scout.name}': '${listed}' is another blueprint's own capability`);
      for (const problem of scoutProblems({ capabilities: blueprintCapabilities(scout, capabilities) }, capabilities, secret => secrets[secret]?.env)) problems.push(`scout '${name}/${scout.name}': ${problem}`);
      for (const bot of scout.routine ?? []) if (!(bot in house.pets)) problems.push(`scout '${name}/${scout.name}' is routine for unknown bot '${bot}'`);
      const blocker = scout.routine?.length ? routineBlocker(scoutNetwork({ capabilities: blueprintCapabilities(scout, capabilities), workspace: scout.workspace }, capabilities)) : undefined;
      if (blocker) problems.push(`scout '${name}/${scout.name}' cannot be routine: ${blocker}`);
    }
    const list = Object.entries(secrets);
    for (let i = 0; i < list.length; i++) for (const [second, other] of list.slice(i + 1)) {
      const [first, one] = list[i]!;
      if (one.env !== other.env) continue;
      const shared = one.onlyForCapabilities === undefined && other.onlyForCapabilities === undefined || !!one.onlyForCapabilities?.some(capability => other.onlyForCapabilities?.includes(capability));
      if (shared) problems.push(`secrets '${first}' and '${second}' use the same environment variable '${one.env}' in workspace '${name}'`);
    }
  }
  return problems;
}
