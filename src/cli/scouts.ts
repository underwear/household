import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import type { PetLogView } from "../app/pet-logs";
import { api, follow, lineCount, textFrom } from "./commands";
import { noSuchForm, UsageError } from "./usage";
import { queuedLine } from "./status";
import { inline, note, say, sayJson, write } from "./print";

/*
 * Features, capabilities and scouts: what the admin's Scouts pages do, through the daemon's own API (the control
 * socket's `/api`), plus what only the owner does from here: start a scout themself and watch its run (its logs,
 * its agent's screen). `--json` prints what the API answered, for scripts and agents.
 */

export const FEATURES_USAGE = `  house features <workspace> [scouts|preview|sideworkers|inboxes|httpChannels=on|off …] [--preview-listen <ip>] [--preview-host <host>]
                                 the workspace's features: show them, or turn some on or off (scouts on for the first
                                 time: the capabilities browser, media, dev and the General scout made of them;
                                 httpChannels: HTTP endpoints, beta). Bots are told which are on: a change restarts
                                 the running bots, each once it is next idle (within 10 minutes). --preview-listen and
                                 --preview-host: who can open preview links (the address Household listens on, the host
                                 its links name); a change closes the links open now`;

export const CAPABILITY_USAGE = `  house capability ls <workspace>    shared capabilities (kind, network, which scouts use them, last test) and bots' drafts
  house capability templates <workspace>  the built-in capabilities a new one can start from
  house capability show <workspace> <name>  one: its install script, network, keys, last test and revisions
  house capability add <workspace> <name> [--description <text>] [--install <file>|-] [--network any|h1,h2] [--install-hosts h1,h2]
  house capability set <workspace> <name> [--description <text>] [--install <file>|-] [--network any|h1,h2] [--install-hosts h1,h2]
                                 install: bash, as root, at the start of every run of a scout that has it; network:
                                 any (a tool) or only these hosts (access: its scouts reach only its hosts);
                                 install-hosts: where its install downloads from, open only while install scripts
                                 run ("" for none)
  house capability rm <workspace> <name>
  house capability test <workspace> <name>  run its install in a fresh VM now; its log's tail, exit 1 when it failed
  house capability restore <workspace> <name> <rev>   a revision back, as a new one
  house capability duplicate <workspace> <name> <new-name>
  house capability key add <workspace> <name> <secret> --via gateway|vm --host h1,h2 --env VAR [--header <name>] [--value <value>]
                                 a key only its scouts get (value from stdin without --value): gateway puts it in the
                                 header to those hosts, the VM sees a placeholder; vm puts the value itself in VAR
  house capability key rm <workspace> <name> <secret>
  house capability skills <workspace> <name>  its skill files, copied into every scout that has it
  house capability skills cat|put|rm <workspace> <name> <path> [<file>]
                                 cat shows a skill file with its controls as codes; cat --json gives its exact content
  house capability drafts <workspace>  what bots proposed (capability_draft), waiting for review
  house capability draft show|apply|discard <workspace> <id>`;

export const SCOUT_USAGE = `  house scout ls <workspace>         its scouts (capabilities, network, problems), settings and runs under way
  house scout show <workspace> <name>  one: what it is, its access, what it runs on and its recent runs
  house scout add <workspace> <name> --description <text> [--title <t>] [--emoji <e>] [--capabilities a,b] [--instructions <file>|-]
                  [--repo <https url> [--branch <b>]] [--harness <a> --key <k> [--model …] [--reasoning-effort …] [--mode …]] [--cpus <n>] [--memory <GiB>]
                  [--routine bot1,bot2]
  house scout set <workspace> <name> [the same flags]  ("" removes title, emoji, repo, harness, cpus, memory or routine)
                                 description: when a bot should call it; capabilities: shared ones, installed in order
                                 routine: bots that run it without asking (no Run card, their messages without Pass);
                                 only for a scout on exact hosts; what it sends back still waits for your Pass
  house scout rm <workspace> <name>
  house scout drafts <workspace>     scouts bots proposed (scout_draft), waiting for your review
  house scout draft show|apply|discard <workspace> <id> [--reviewed <fingerprint>] [--routine bot1,bot2] [--keep-keys|--drop-keys] [--force]
                                 show: what it would be against what it is, its network, every key it would carry,
                                 and its fingerprint; apply with --routine, --keep-keys, --drop-keys or --force needs
                                 --reviewed <that fingerprint> (refused if what you saw moved since); a plain apply
                                 prints what it applies;
                                 apply: the scout and its own setup as drafted, run without asking only by the bots of
                                 --routine (none given: every run asks, even if it did not before); a change that puts
                                 keys in its VM at stake (new hosts, a changed install, a capability bringing one)
                                 needs --keep-keys, or --drop-keys to take its own setup's off (the secrets stay); one
                                 whose scout changed since it was drafted needs --force;
                                 add missing keys after: house capability key add <workspace> <scout> …;
                                 discard: its bot is told
  house scout own <workspace> <name> give it a setup of its own (a capability named after it): edit it with house capability set
  house scout instructions <workspace> <name>  /  house scout instructions set <workspace> <name> [<file>]
  house scout settings <workspace> [--cpus <n>] [--memory <GiB>] [--harness <a> --key <k> [--model …] [--reasoning-effort …] [--mode …]]
                                 default harness and VM size; scouts share the workspace CPU/RAM budget
  house scout run <workspace> <name> [--task <text>] [--bot <bot>] [--place <place-id>] [--placement same|thread] [--wait]
                                 start it yourself, with no Run card (task from stdin without --task); its thread opens
                                 in <bot>'s channel (default: the first bot in one), the bot hears nothing of it;
                                 --wait: until it says it is done or ends, exit 1 unless it succeeded
  house scout runs <workspace> [<name>]  runs, newest first
  house scout status <workspace> <run>  a run: status, outcome, setup failure, tools, files, secret and network requests
  house scout logs <workspace> <run> [--source setup|on-start|docker|kernel] [-n <lines>] [-f]
                                 a log inside its VM while it runs (setup: its capabilities' install scripts)
  house scout screen <workspace> <run>  its harness's terminal screen now (harnesses with one)
  house scout send <workspace> <run> <text>  a message to it, as if you wrote in its thread
  house scout cancel <workspace> <run>  stop it; its VM is deleted
  (the harness's own log: house logs --bot <run>)`;

export interface ScoutValues {
  place?: string; placement?: string;
  "preview-listen"?: string; "preview-host"?: string;
  json?: boolean;
  description?: string;
  install?: string;
  network?: string;
  "install-hosts"?: string;
  capabilities?: string;
  routine?: string;
  "keep-keys"?: boolean;
  reviewed?: string;
  "drop-keys"?: boolean;
  force?: boolean;
  instructions?: string;
  repo?: string;
  branch?: string;
  title?: string;
  emoji?: string;
  agent?: string;
  key?: string;
  model?: string;
  "reasoning-effort"?: string;
  mode?: string;
  cpus?: string;
  memory?: string;
  max?: string;
  task?: string;
  pet?: string;
  wait?: boolean;
  via?: string;
  env?: string;
  header?: string;
  host?: string;
  value?: string;
  source?: string;
  lines?: string;
  follow?: boolean;
}

interface CapabilityView {
  name: string; description: string; install: string; network: { any: boolean; allow: string[] }; installHosts?: string[]; owner?: string; ownerTitle?: string;
  keys: unknown[]; kind: string; usedBy: string[]; keyVariables: { secret: string; via: string; env: string }[];
  lastTest: { at: number; ok: boolean; seconds: number; output: string } | null; testing: boolean; revisions: number;
}
interface RevisionView { rev: number; at: number; author: unknown; summary: string; from?: { capability: string; rev: number } }
interface DraftView { id: string; capability: string; pet: string; at: number; definition: { description: string; install: string; network: { any: boolean; allow: string[] } }; needsKeys: string[] }
interface ScoutAgent { agent: string; key: string; model?: string; reasoningEffort?: string; mode?: string }
interface ScoutDraftView {
  id: string; scout: string; pet: string; petTitle: string; at: number; reason: string; change: boolean; wantsRoutine: boolean; stale: boolean; changedSince: string[];
  definition: { name: string; title?: string; emoji?: string; description: string; instructions: string; capabilities: string[]; routine?: string[] };
  own: { install: string; network: { any: boolean; allow: string[] } } | null; currentOwn: { install: string; network: { any: boolean; allow: string[] } } | null;
  current: { title?: string; description: string; instructions: string; capabilities: string[]; routine?: string[] } | null;
  keys: { env: string | null; secret: string; source: string; via: "gateway" | "vm"; keptWith?: string[] }[]; ownChanges: string[];
  vmKeyNote?: string | null;
  /** The fingerprint of what the owner decides on: sent back with apply. */
  reviewed: string;
  keyGate: { keys: { env: string | null; secret: string; source: string }[]; reasons: string[]; choices: ("keep" | "drop")[] } | null;
  needsKeys: string[]; network: { open: boolean; allow: string[] }; currentNetwork: { open: boolean; allow: string[] } | null; routineBlocker: string | null; problems: string[];
}
interface ScoutView {
  name: string; title?: string; emoji?: string; description: string; instructions: string; capabilities: string[];
  workspace?: { repo: string; branch?: string }; agent?: ScoutAgent; resources?: { cpus?: number; memoryMiB?: number };
  own: CapabilityView | null; network: { open: boolean; allow: string[]; limitedBy: string[] }; keysInVm: { capability: string; env: string }[]; problems: string[];
  routine?: string[]; routineBlocker?: string | null;
}
interface Limits { maxScouts?: number; cpus: number; memoryMiB: number }
interface RunView {
  id: string; scout: string; blueprint?: string; number?: number; byOwner?: boolean; routine?: boolean; capabilities: string[]; parent: string; task: string;
  status: string; steps: number; startedAt?: string; endedAt?: string; outcome?: string; report?: string; setupFailure?: string;
}
interface RunDetail extends RunView {
  createdAt: string; runtime?: string; tools: Record<string, number>; files: { id: string; type: string; size: number }[];
  secretRequests: { key: string; status: string }[]; networkRequests: { domain: string; status: string }[];
}

const enc = encodeURIComponent;
const house = (name: string) => `/api/houses/${enc(name)}`;
const ENDED = ["done", "failed", "cancelled"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A comma list; [] for "" (none), undefined when not given. */
function list(text: string | undefined): string[] | undefined {
  return text === undefined ? undefined : text.split(",").map((item) => item.trim()).filter(Boolean);
}

/** `--network any` or `--network h1,h2`. */
function network(text: string | undefined): { any: boolean; allow: string[] } | undefined {
  if (text === undefined) return undefined;
  if (text.trim() === "any") return { any: true, allow: [] };
  const allow = list(text)!;
  if (allow.length === 0) throw new UsageError("--network: any, or the hosts it may reach (h1,h2)");
  return { any: false, allow };
}

function number(flag: string, text: string): number {
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value)) throw new UsageError(`${flag} takes a number`);
  return value;
}

const gib = (mib: number) => `${Math.round((mib / 1024) * 1000) / 1000} GiB`;
const agentWords = (agent: ScoutAgent | null | undefined) =>
  agent ? [agent.agent, agent.model && `model ${agent.model}`, agent.reasoningEffort && `effort ${agent.reasoningEffort}`, agent.mode && `mode ${agent.mode}`, `key ${agent.key}`].filter(Boolean).join("  ") : "none chosen";
const networkWords = (net: { any?: boolean; open?: boolean; allow: string[] }) => (net.any ?? net.open ? "any host" : `only ${net.allow.join(", ")}`);
const firstLine = (text: string, max = 80) => {
  const line = text.split("\n")[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** Who started a run: you, or the bot that called it (without asking, on a routine run). */
const caller = (run: RunView) => (run.byOwner ? "by you" : `for ${run.parent}${run.routine ? " (routine)" : ""}`);
const runName = (run: RunView) => `${run.blueprint ?? run.scout}${run.number ? ` #${run.number}` : ""}`;
const time = (iso: string | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") : "-");

/** The agent flags as a scout's or the house's agent: undefined when none given, null for `--agent ""`. */
function agentOf(values: ScoutValues, current: ScoutAgent | undefined): ScoutAgent | null | undefined {
  const given = ["agent", "key", "model", "reasoning-effort", "mode"].some((flag) => values[flag as keyof ScoutValues] !== undefined);
  if (!given) return undefined;
  if (values.agent === "") return null;
  const merged: Record<string, string | undefined> = { ...current, ...(values.agent ? { agent: values.agent } : {}), ...(values.key ? { key: values.key } : {}) };
  for (const [flag, field] of [["model", "model"], ["reasoning-effort", "reasoningEffort"], ["mode", "mode"]] as const) {
    const value = values[flag];
    if (value === undefined) continue;
    if (value === "") delete merged[field];
    else merged[field] = value;
  }
  if (!merged.agent || !merged.key) throw new UsageError("a harness needs --harness and --key (the key it runs on)");
  return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as unknown as ScoutAgent;
}

/** `--cpus` and `--memory` (GiB) as a scout's resources: undefined when neither is given; "" leaves one to the house. */
function resourcesOf(values: ScoutValues, current: { cpus?: number; memoryMiB?: number } | undefined): { cpus?: number; memoryMiB?: number } | null | undefined {
  if (values.cpus === undefined && values.memory === undefined) return undefined;
  const merged = { ...current };
  if (values.cpus !== undefined) {
    if (values.cpus === "") delete merged.cpus;
    else merged.cpus = number("--cpus", values.cpus);
  }
  if (values.memory !== undefined) {
    if (values.memory === "") delete merged.memoryMiB;
    else merged.memoryMiB = Math.round(number("--memory", values.memory) * 1024);
  }
  return Object.keys(merged).length ? merged : null;
}

/** Prints `data` as JSON with --json, else the human form. */
function out(values: ScoutValues, data: unknown, human: () => void): true {
  if (values.json) sayJson(data);
  else human();
  return true;
}

/** Runs one of these commands; false when `command` is none of them, or is one of them alone (its usage is shown). */
export async function runScouts(paths: Paths, command: string | undefined, args: string[], values: ScoutValues): Promise<boolean> {
  if (command === "features") return features(paths, args, values);
  if (command === "capability" || command === "capabilities") return capability(paths, args, values);
  if (command === "scout" || command === "scouts") return scout(paths, args, values);
  return false;
}

async function features(paths: Paths, args: string[], values: ScoutValues): Promise<boolean> {
  const [name, ...changes] = args;
  if (!name) return false;
  const view = await api<{ features: Record<string, boolean>; preview: { bindAddress: string; publicHost: string }; pets?: { state: string }[] }>(paths, "GET", house(name));
  const linksChanged = values["preview-listen"] !== undefined || values["preview-host"] !== undefined;
  type Listed = { name: string; plugin?: string; off?: string; kept?: true };
  const featureList = async () => { const listed = await api<unknown>(paths, "GET", "/api/features"); return Array.isArray(listed) ? listed as Listed[] : []; };
  if (changes.length === 0 && !linksChanged) {
    if (values.json) return out(values, view.features, () => {});
    // A switch Household keeps reading while the plugin that brings it is off says so (the features list's `off`).
    const offs = new Map((await featureList()).filter((feature) => feature.off).map((feature) => [feature.name, feature.off!]));
    return out(values, view.features, () => {
      for (const [feature, on] of Object.entries(view.features)) say(`${feature.padEnd(12)} ${on ? "on" : "off"}${offs.has(feature) ? `  (${offs.get(feature)})` : ""}`);
      say(`preview links: listen on ${view.preview.bindAddress}, links use ${view.preview.publicHost}`);
    });
  }
  const wanted = { ...view.features };
  // Only the switches asked for are sent (the route keeps the others as written): a switch left at its default stays
  // unset, and an address-only edit sends none (no scouts' first setup, say, from a switch merely read back).
  const requested: Record<string, boolean> = {};
  for (const change of changes) {
    const [feature, state] = change.split("=");
    if (!feature || !(feature in wanted) || (state !== "on" && state !== "off")) throw new UsageError(`a feature change is <feature>=on|off, the features: ${Object.keys(wanted).join(", ")}`);
    wanted[feature] = requested[feature] = state === "on";
  }
  // Who can open preview links: the address Household listens on and the host its links name (checked by the daemon).
  const preview = { bindAddress: values["preview-listen"] ?? view.preview.bindAddress, publicHost: values["preview-host"] ?? view.preview.publicHost };
  // Household's own features change their instructions: the running bots restart, never mid-turn. A plugin's switch that
  // gates its tools restarts them only when the plugin adds to their instructions; its tools come and go at once. One
  // Household keeps reading (preview) gates no tools: it is told as Household's own are, while its plugin is on; with
  // its plugin off, it changes nothing for the bots until the plugin is on again.
  const running = (view.pets ?? []).filter((pet) => pet.state === "running" || pet.state === "restarting").length;
  const changed = Object.keys(wanted).filter((feature) => wanted[feature] !== view.features[feature]);
  const listed = changed.length ? await featureList() : [];
  const plugins = new Set(listed.filter((feature) => feature.plugin && !feature.kept).map((feature) => feature.name));
  const waiting = new Map(listed.filter((feature) => feature.kept && feature.off).map((feature) => [feature.name, feature.off!]));
  const answer = await api<{ house?: { preview?: { bindAddress: string; publicHost: string } }; applying?: true }>(paths, "PUT", `${house(name)}/features`, { features: requested, preview });
  // What was saved, as the daemon normalized it, against what was there: links open now close only when it differs,
  // and only once Household has applied it.
  const saved = answer?.house?.preview ?? preview;
  const linksMoved = saved.bindAddress !== view.preview.bindAddress || saved.publicHost !== view.preview.publicHost;
  return out(values, wanted, () => {
    if (changes.length) say(`workspace '${name}': ${Object.entries(wanted).map(([feature, on]) => `${feature} ${on ? "on" : "off"}`).join(", ")}`);
    if (linksChanged && !linksMoved) say(`workspace '${name}': preview links unchanged (listen on ${saved.bindAddress}, links use ${saved.publicHost}); links open now stay open`);
    else if (linksChanged && answer?.applying) say(`workspace '${name}': preview links listen on ${saved.bindAddress}, links use ${saved.publicHost}; saved, and applied once Household finishes applying its changes: links open now close then`);
    else if (linksChanged) say(`workspace '${name}': preview links listen on ${saved.bindAddress}, links use ${saved.publicHost}; links open now are closed`);
    for (const feature of changed.filter((each) => waiting.has(each))) say(`${feature}: ${waiting.get(feature)}; the switch is saved and applies once it is on again`);
    const told = changed.filter((feature) => !waiting.has(feature));
    if (running > 0 && told.some((feature) => !plugins.has(feature))) say(`its running bots (${running}) restart to be told, each once it is next idle (within 10 minutes)`);
    else if (running > 0 && told.length) say(`a plugin's tools come and go at once; its running bots (${running}) restart, each once it is next idle, only if the plugin adds to their instructions`);
  });
}

async function capability(paths: Paths, args: string[], values: ScoutValues): Promise<boolean> {
  const [verb, h, name, ...rest] = args;
  if (!verb) return false;
  if (!h) throw noSuchForm("capability", args, CAPABILITY_USAGE);
  const at = (capability: string) => `${house(h)}/capabilities/${enc(capability)}`;

  if (verb === "ls" && !name) {
    const view = await api<{ capabilities: CapabilityView[]; drafts: DraftView[] }>(paths, "GET", `${house(h)}/capabilities`);
    return out(values, view, () => {
      if (view.capabilities.length === 0) say("no capabilities");
      for (const c of view.capabilities) {
        const test = c.testing ? "testing…" : c.lastTest ? `test ${c.lastTest.ok ? "ok" : "FAILED"} ${time(new Date(c.lastTest.at).toISOString())}` : "never tested";
        say(`${c.name}  ${c.kind}  network: ${networkWords(c.network)}  keys: ${c.keyVariables.map((key) => key.secret).join(", ") || "-"}  used by: ${c.usedBy.join(", ") || "-"}  ${test}`);
      }
      if (view.drafts.length) say(`\n${view.drafts.length} draft(s) from bots wait for review: house capability drafts ${h}`);
    });
  }
  if (verb === "templates" && !name) {
    const templates = await api<{ name: string; label?: string; description: string; network: { any: boolean; allow: string[] } }[]>(paths, "GET", `${house(h)}/capability-templates`);
    return out(values, templates, () => templates.forEach((t) => say(`${t.name}  network: ${networkWords(t.network)}  ${firstLine(t.description, 100)}`)));
  }
  if (verb === "drafts" && !name) {
    const drafts = await api<DraftView[]>(paths, "GET", `${house(h)}/capability-drafts`);
    return out(values, drafts, () => {
      if (drafts.length === 0) say("no drafts");
      for (const d of drafts) say(`${d.id}  ${d.capability}  by ${d.pet}  ${time(new Date(d.at).toISOString())}  network: ${networkWords(d.definition.network)}${d.needsKeys.length ? `  needs keys: ${d.needsKeys.join(", ")}` : ""}`);
    });
  }
  // house capability draft show|apply|discard <house> <id>: reads as verb "draft", h the action.
  if (verb === "draft" && name && rest.length === 1) {
    const [action, houseName, id] = [h, name, rest[0]!];
    if (action === "show") {
      const draft = (await api<DraftView[]>(paths, "GET", `${house(houseName)}/capability-drafts`)).find((d) => d.id === id);
      if (!draft) throw new HouseholdError(`no draft '${id}' in workspace '${houseName}'`);
      return out(values, draft, () => {
        say(`draft ${draft.id}: capability ${draft.capability}, by ${draft.pet}`);
        say(`description  ${draft.definition.description || "-"}`);
        say(`network      ${networkWords(draft.definition.network)}`);
        if (draft.needsKeys.length) say(`needs keys   ${draft.needsKeys.join(", ")}`);
        say(`# install\n${draft.definition.install || "(none)"}`);
      });
    }
    if (action === "apply") {
      const result = await api(paths, "POST", `${house(houseName)}/capability-drafts/${enc(id)}/apply`);
      return out(values, result, () => say(`draft ${id} applied`));
    }
    if (action === "discard") {
      await api(paths, "DELETE", `${house(houseName)}/capability-drafts/${enc(id)}`);
      return out(values, { ok: true }, () => say(`draft ${id} discarded`));
    }
  }
  // house capability key add|rm <house> <name> <secret>
  if (verb === "key" && (h === "add" || h === "rm") && name && rest.length === 2) {
    const [houseName, capabilityName, secret] = [name, rest[0]!, rest[1]!];
    const path = `${house(houseName)}/capabilities/${enc(capabilityName)}/keys`;
    if (h === "rm") {
      await api(paths, "DELETE", `${path}/${enc(secret)}`);
      return out(values, { ok: true }, () => say(`key ${secret} removed from capability '${capabilityName}' (its secret is deleted)`));
    }
    if (values.via !== "gateway" && values.via !== "vm") throw new UsageError("--via gateway|vm");
    if (!values.host || !values.env) throw new UsageError("a key needs --host and --env");
    if (values.value !== undefined && !values.value.trim()) throw new UsageError("--value is empty: give the key's value, or leave --value out to give it on stdin");
    const value = (values.value ?? (await textFrom(undefined))).trim();
    if (!value) throw new HouseholdError("no value given (--value, or on stdin); nothing saved");
    await api(paths, "POST", path, { secret, value, hosts: list(values.host), via: values.via, env: values.env, ...(values.header ? { header: values.header } : {}) });
    return out(values, { ok: true }, () => say(`key ${secret} added to capability '${capabilityName}' (${values.via === "vm" ? `its value in $${values.env} inside the VM` : `the gateway puts it in for ${values.host}`})`));
  }
  // house capability skills cat|put|rm <house> <name> <path> [<file>]
  if (verb === "skills" && (h === "cat" || h === "put" || h === "rm") && name && rest.length >= 2 && rest.length <= 3) {
    const [action, houseName, capabilityName, path, file] = [h, name, rest[0]!, rest[1]!, rest[2]];
    const at = `${house(houseName)}/capabilities/${enc(capabilityName)}/skills/file`;
    const current = await api<{ content: string; revision: string }>(paths, "GET", `${at}?path=${enc(path)}`).catch((error) => {
      if (action === "put" && /not found|no such/i.test((error as Error).message)) return undefined;
      throw error;
    });
    if (action === "cat") {
      if (values.json) return out(values, current, () => {});
      write(current!.content);
      return true;
    }
    if (action === "put") await api(paths, "PUT", at, { path, content: await textFrom(file), revision: current?.revision ?? null });
    else await api(paths, "DELETE", at, { path, revision: current!.revision });
    return out(values, { ok: true }, () => say(`skill file ${path} of capability '${capabilityName}' ${action === "put" ? "saved" : "deleted"}`));
  }
  if (!name) throw noSuchForm("capability", args, CAPABILITY_USAGE);

  if (verb === "show" && rest.length === 0) {
    const view = await api<{ capability: CapabilityView; history: RevisionView[]; drafts: DraftView[] }>(paths, "GET", at(name));
    const c = view.capability;
    return out(values, view, () => {
      say(`capability   ${c.name}${c.owner ? `  (own setup of scout ${c.ownerTitle ?? c.owner})` : ""}`);
      say(`description  ${c.description || "-"}`);
      say(`kind         ${c.kind}`);
      say(`network      ${networkWords(c.network)}`);
      say(`installs from ${c.installHosts?.join(", ") || "-"}`);
      say(`keys         ${c.keyVariables.map((key) => `${key.secret} (${key.via}${key.env ? `, $${key.env}` : ""})`).join(", ") || "-"}`);
      say(`used by      ${c.usedBy.join(", ") || "-"}`);
      say(`last test    ${c.testing ? "running now" : c.lastTest ? `${c.lastTest.ok ? "ok" : "FAILED"} in ${c.lastTest.seconds} s, ${time(new Date(c.lastTest.at).toISOString())}` : "never"}`);
      if (view.drafts.length) say(`drafts       ${view.drafts.map((d) => `${d.id} by ${d.pet}`).join(", ")}`);
      say(`revisions    ${view.history.slice(0, 5).map((r) => `r${r.rev} ${r.summary}`).join("; ")}`);
      say(`# install\n${c.install || "(none)"}`);
      if (c.lastTest && !c.lastTest.ok) say(`# last test's log (tail)\n${c.lastTest.output.split("\n").slice(-30).join("\n")}`);
    });
  }
  if ((verb === "add" || verb === "set") && rest.length === 0) {
    const install = values.install === undefined ? undefined : await textFrom(values.install);
    if (verb === "add") {
      const body = { name, ...(values.description !== undefined ? { description: values.description } : {}), ...(install !== undefined ? { install } : {}), ...(values.network !== undefined ? { network: network(values.network) } : {}), ...(values["install-hosts"] !== undefined ? { installHosts: list(values["install-hosts"]) } : {}) };
      const saved = await api(paths, "POST", `${house(h)}/capabilities`, body);
      return out(values, saved, () => say(`capability '${name}' added to workspace '${h}'; try its install: house capability test ${h} ${name}`));
    }
    const { capability: c } = await api<{ capability: CapabilityView }>(paths, "GET", at(name));
    const body = {
      name, description: values.description ?? c.description, install: install ?? c.install, network: network(values.network) ?? c.network, keys: c.keys,
      ...((list(values["install-hosts"]) ?? c.installHosts) ? { installHosts: list(values["install-hosts"]) ?? c.installHosts } : {}),
      ...(c.owner ? { owner: c.owner } : {}),
    };
    const saved = await api(paths, "PUT", at(name), body);
    return out(values, saved, () => say(`capability '${name}' saved (a new revision)${install !== undefined ? `; try it: house capability test ${h} ${name}` : ""}`));
  }
  if (verb === "rm" && rest.length === 0) {
    await api(paths, "DELETE", at(name));
    return out(values, { ok: true }, () => say(`capability '${name}' removed`));
  }
  if (verb === "test" && rest.length === 0) {
    if (!values.json) note("installing in a fresh VM (minutes for a big install)…");
    const result = await api<{ at: number; ok: boolean; seconds: number; output: string }>(paths, "POST", `${at(name)}/test`);
    process.exitCode = result.ok ? 0 : 1;
    return out(values, result, () => {
      say(`${result.ok ? "ok" : "FAILED"} in ${result.seconds} s`);
      if (result.output) say(result.output.endsWith("\n") ? result.output.slice(0, -1) : result.output);
    });
  }
  if (verb === "restore" && rest.length === 1) {
    const rev = Number(rest[0]!.replace(/^r/, ""));
    if (!Number.isInteger(rev) || rev < 1) throw new UsageError("restore takes a revision number");
    const saved = await api(paths, "POST", `${at(name)}/restore`, { rev });
    return out(values, saved, () => say(`capability '${name}' restored to r${rev} (as a new revision)`));
  }
  if (verb === "duplicate" && rest.length === 1) {
    const saved = await api(paths, "POST", `${at(name)}/duplicate`, { as: rest[0] });
    return out(values, saved, () => say(`capability '${name}' copied as '${rest[0]}'`));
  }
  if (verb === "skills" && rest.length === 0) {
    const entries = await api<{ path: string; kind: string; size: number }[]>(paths, "GET", `${at(name)}/skills`);
    return out(values, entries, () => {
      if (entries.length === 0) say("no skills");
      for (const entry of entries) say(entry.kind === "directory" ? `${entry.path}/` : `${entry.path}  ${entry.size} B`);
    });
  }
  throw noSuchForm("capability", args, CAPABILITY_USAGE);
}

async function scout(paths: Paths, args: string[], values: ScoutValues): Promise<boolean> {
  const [verb, h, name, ...rest] = args;
  if (!verb) return false;
  if (!h) throw noSuchForm("scout", args, SCOUT_USAGE);
  const at = (scoutName: string) => `${house(h)}/scouts/${enc(scoutName)}`;
  const run = (id: string) => `${house(h)}/scout-runs/${enc(id)}`;

  if (verb === "ls" && !name) {
    const view = await api<{ scouts: ScoutView[]; runs: RunView[]; limits: Limits; agent: ScoutAgent | null; drafts?: { id: string }[] }>(paths, "GET", `${house(h)}/scouts`);
    return out(values, view, () => {
      if (view.scouts.length === 0) say("no scouts (turn them on: house features <workspace> scouts=on)");
      for (const s of view.scouts) {
        say(`${s.name}${s.title ? `  "${s.emoji ?? "🧭"} ${s.title}"` : ""}  capabilities: ${s.capabilities.join(", ") || "-"}${s.own ? " + own setup" : ""}  network: ${networkWords(s.network)}${s.routine?.length ? `  routine for: ${s.routine.join(", ")}` : ""}${s.problems.length ? `  ! ${s.problems.join("; ")}` : ""}`);
        say(`  ${firstLine(s.description, 110)}`);
      }
      if (view.drafts?.length) say(`\n${view.drafts.length} draft(s) from bots wait for review: house scout drafts ${h}`);
      say(`\nsettings: shared workspace budget; default ${view.limits.cpus} vCPU, ${gib(view.limits.memoryMiB)} each; harness: ${agentWords(view.agent)}`);
      const live = view.runs.filter((r) => !ENDED.includes(r.status));
      if (live.length) say(`running: ${live.map((r) => `${r.id} (${runName(r)}, ${r.status})`).join(", ")}`);
    });
  }
  if (verb === "settings" && !name) {
    const [limits, agent] = await Promise.all([api<Limits>(paths, "GET", `${house(h)}/scout-limits`), api<ScoutAgent | null>(paths, "GET", `${house(h)}/scout-agent`)]);
    const changed = { limits: false, agent: false };
    if (values.max !== undefined) throw new Error("--max was removed; configure houses.<name>.resources CPU/RAM budget in household.yaml");
    if (values.cpus !== undefined || values.memory !== undefined) {
      const next = { ...limits, ...resourcesOf(values, limits) };
      Object.assign(limits, await api<Limits>(paths, "PUT", `${house(h)}/scout-limits`, next));
      changed.limits = true;
    }
    const nextAgent = agentOf(values, agent ?? undefined);
    if (nextAgent === null) throw new UsageError("the workspace's scouts need a harness: --harness <a> --key <k>");
    let shownAgent = agent;
    if (nextAgent) {
      shownAgent = await api<ScoutAgent>(paths, "PUT", `${house(h)}/scout-agent`, nextAgent);
      changed.agent = true;
    }
    return out(values, { limits, agent: shownAgent }, () => {
      say("capacity    shared workspace CPU/RAM budget (no count limit)");
      say(`each        ${limits.cpus} vCPU, ${gib(limits.memoryMiB)} (unless a scout sets its own)`);
      say(`harness       ${agentWords(shownAgent)}`);
      if (changed.limits || changed.agent) say("saved; runs under way keep what they started with");
    });
  }
  if (verb === "runs" && rest.length === 0) {
    const runs = (await api<RunView[]>(paths, "GET", `${house(h)}/scout-runs`)).filter((r) => !name || (r.blueprint ?? r.scout) === name).reverse();
    return out(values, runs, () => {
      if (runs.length === 0) say("no runs");
      for (const r of runs) say(`${r.id}  ${runName(r).padEnd(14)} ${r.status.padEnd(16)} ${(r.outcome ?? "").padEnd(8)} ${time(r.startedAt)}  ${caller(r)}  ${firstLine(r.task, 60)}`);
    });
  }
  if (verb === "drafts" && !name) {
    const drafts = await api<ScoutDraftView[]>(paths, "GET", `${house(h)}/scout-drafts`);
    return out(values, drafts, () => {
      if (drafts.length === 0) say("no drafts");
      for (const d of drafts) say(`${d.id}  ${d.scout}${d.change ? " (change)" : " (new)"}  by ${d.pet}  ${time(new Date(d.at).toISOString())}  network: ${networkWords(d.network)}${d.needsKeys.length ? `  needs keys: ${d.needsKeys.join(", ")}` : ""}${d.wantsRoutine ? "  asks for routine" : ""}`);
    });
  }
  // house scout draft show|apply|discard <house> <id>: reads as verb "draft", h the action.
  if (verb === "draft" && name && rest.length === 1) {
    const [action, houseName, id] = [h, name, rest[0]!];
    const path = `${house(houseName)}/scout-drafts/${enc(id)}`;
    if (action === "show") {
      const d = await api<ScoutDraftView>(paths, "GET", path);
      return out(values, d, () => {
        const scout = d.definition, was = d.current;
        // A change shows what it changes: the old value under the new one ("-" then "+"), whole for a script.
        const field = (label: string, before: string | undefined, after: string) => {
          if (before === undefined || before === after) say(`${label.padEnd(12)} ${after}`);
          else say(`${label.padEnd(12)} - ${before}\n${"".padEnd(12)} + ${after}`);
        };
        const block = (label: string, before: string | undefined, after: string) => {
          if (before === undefined) return say(`# ${label}\n${after || "(none)"}`);
          if (before === after) return say(`# ${label} (unchanged)\n${after || "(none)"}`);
          const marked = (sign: string, text: string) => (text ? text.replace(/\n$/, "").split("\n") : ["(none)"]).map((line) => `${sign} ${line}`);
          say(`# ${label} (changed)\n${[...marked("-", before), ...marked("+", after)].join("\n")}`);
        };
        say(`draft ${d.id}: ${d.change ? "a change to" : "new"} scout ${scout.name}, by ${d.pet}, ${time(new Date(d.at).toISOString())}`);
        say(`fingerprint  ${d.reviewed}  (decide on this: house scout draft apply ${houseName} ${d.id} --reviewed ${d.reviewed} …)`);
        say(`why          ${d.reason}`);
        if (d.stale) say(`stale        changed since it was drafted: ${d.changedSince.join(", ")} (applying it undoes that: apply --force)`);
        say(`title        ${scout.emoji ? `${scout.emoji} ` : ""}${scout.title ?? "-"}${was && was.title !== scout.title ? `  (now ${was.title ?? "-"})` : ""}`);
        field("description", was?.description, scout.description);
        const ticked = (names: string[], own: boolean) => [...names, ...(own ? ["own setup"] : [])].join(", ") || "-";
        field("capabilities", was ? ticked(was.capabilities, !!d.currentOwn) : undefined, ticked(scout.capabilities, !!(d.own || d.currentOwn)));
        field("network", d.currentNetwork ? networkWords(d.currentNetwork) : undefined, networkWords(d.network));
        say(`keys         ${d.keys.map((key) => `${key.env ?? key.secret} (${key.source}, ${key.via === "vm" ? "value in its VM" : "gateway placeholder"}${key.keptWith?.length ? `; kept, with a changed ${key.keptWith.join(" and ")}` : ""})`).join("\n             ") || "none"}`);
        if (d.vmKeyNote) say(`             ${d.vmKeyNote}`);
        const gate = d.keyGate;
        if (gate) say(`at stake     ${gate.keys.map((key) => key.env ?? key.secret).join(", ")}: ${gate.reasons.join("; ")}\n             apply needs ${gate.choices.includes("drop") ? "--keep-keys or --drop-keys (drop takes its own setup's off)" : "--keep-keys (a shared capability's key: to leave it out, untick that capability instead)"}`);
        if (d.needsKeys.length) say(`needs keys   ${d.needsKeys.join(", ")}`);
        say(`routine      ${d.wantsRoutine ? `asked${d.routineBlocker ? `, not possible: ${d.routineBlocker}` : ": give it with apply --routine"}` : "not asked"}${was?.routine?.length ? `  (now routine for ${was.routine.join(", ")}; applying without --routine ends that)` : ""}`);
        if (d.problems.length) say(`problems     ${d.problems.join("; ")}`);
        block("instructions", was?.instructions, scout.instructions);
        if (d.own) {
          field("own network", d.currentOwn ? networkWords(d.currentOwn.network) : undefined, networkWords(d.own.network));
          block("own install script", d.currentOwn?.install, d.own.install);
        } else if (d.currentOwn) say("own setup    unchanged");
      });
    }
    if (action === "apply") {
      const routine = list(values.routine);
      if (values["keep-keys"] && values["drop-keys"]) throw new UsageError("--keep-keys or --drop-keys, not both");
      const keys = values["keep-keys"] ? "keep" : values["drop-keys"] ? "drop" : undefined;
      // A choice is made on what `draft show` showed: its fingerprint comes along (--reviewed), and the daemon refuses the
      // apply when what it rests on moved since. Without choices, what is applied is what is read and printed here.
      const show = `house scout draft show ${houseName} ${id}`;
      if ((routine?.length || keys || values.force) && !values.reviewed) throw new UsageError("--routine, --keep-keys, --drop-keys and --force are decisions on what you reviewed: run `house scout draft show <workspace> <id>` first, then pass its fingerprint with --reviewed <fingerprint>");
      let reviewed = values.reviewed;
      if (!reviewed) {
        const d = await api<ScoutDraftView>(paths, "GET", path);
        reviewed = d.reviewed;
        if (!values.json) for (const line of decisionBasis(d)) say(line);
      }
      const body = { ...(routine?.length ? { routine } : {}), ...(keys ? { keys } : {}), ...(values.force ? { force: true } : {}), reviewed };
      const result = await api<{ scout: string; routine: string[]; keys: { choice: string | null; kept: string[]; dropped: string[]; sharedStay?: string[] } }>(paths, "POST", `${path}/apply`, body).catch((error: Error) => {
        if (/changed since you reviewed it/.test(error.message)) throw new HouseholdError(`reviewed against something else: run ${show} again, and decide on what it shows`);
        throw error;
      });
      return out(values, result, () => {
        say(`draft ${id} applied: scout '${result.scout}' ${result.routine.length ? `runs without asking for ${result.routine.join(", ")}` : "asks before every run"}`);
        const { kept, dropped, sharedStay } = result.keys;
        say(`keys         ${kept.length ? `carries ${kept.join(", ")}` : "none"}${dropped.length ? `; taken off its own setup: ${dropped.join(", ")} (the workspace's secrets stay)` : ""}`);
        if (sharedStay?.length) say(`             still carried, from shared capabilities: ${sharedStay.join(", ")}`);
      });
    }
    if (action === "discard") {
      await api(paths, "DELETE", path);
      return out(values, { ok: true }, () => say(`draft ${id} discarded; its bot is told`));
    }
  }
  // house instructions set <house> <name> [<file>]: reads as verb "instructions", h "set".
  if (verb === "instructions" && h === "set" && name && rest.length <= 2) {
    const [houseName, scoutName, file] = [name, rest[0], rest[1]];
    if (!scoutName) throw noSuchForm("scout", args, SCOUT_USAGE);
    const path = `${house(houseName)}/scouts/${enc(scoutName)}/instructions`;
    const { revision } = await api<{ revision: string }>(paths, "GET", path);
    await api(paths, "PUT", path, { content: await textFrom(file), revision });
    return out(values, { ok: true }, () => say(`instructions of scout '${scoutName}' saved; runs under way keep the ones they started with`));
  }
  if (!name) throw noSuchForm("scout", args, SCOUT_USAGE);

  if (verb === "show" && rest.length === 0) {
    const view = await api<{ scout: ScoutView; runs: RunView[]; defaults: { agent: ScoutAgent | null; limits: Limits } }>(paths, "GET", at(name));
    const s = view.scout;
    return out(values, view, () => {
      say(`scout        ${s.name}${s.title ? `  "${s.emoji ?? "🧭"} ${s.title}"` : ""}`);
      say(`description  ${s.description}`);
      say(`capabilities ${s.capabilities.join(", ") || "-"}${s.own ? `  + own setup (house capability show ${h} ${s.own.name})` : ""}`);
      say(`network      ${networkWords(s.network)}${s.network.limitedBy.length ? `  (limited by ${s.network.limitedBy.join(", ")})` : ""}`);
      if (s.keysInVm.length) say(`keys in VM   ${s.keysInVm.map((k) => `$${k.env} (${k.capability})`).join(", ")}`);
      say(`routine      ${s.routine?.length ? `${s.routine.join(", ")} run it without asking` : "none: every run waits for your Run"}${s.routineBlocker ? `  (cannot be routine: ${s.routineBlocker})` : ""}`);
      if (s.workspace) say(`workspace    ${s.workspace.repo}${s.workspace.branch ? ` @ ${s.workspace.branch}` : ""}`);
      say(`harness        ${s.agent ? agentWords(s.agent) : `the workspace's: ${agentWords(view.defaults.agent)}`}`);
      const cpus = s.resources?.cpus ?? view.defaults.limits.cpus, memory = s.resources?.memoryMiB ?? view.defaults.limits.memoryMiB;
      say(`allocation   ${cpus} vCPU, ${gib(memory)}${s.resources ? "" : " (the workspace's)"}`);
      say(`instructions ${s.instructions.trim() ? `${s.instructions.length} characters (house scout instructions ${h} ${s.name})` : "none"}`);
      if (s.problems.length) say(`problems     ${s.problems.join("; ")}`);
      const runs = view.runs.slice(-5).reverse();
      if (runs.length) say(`runs         ${runs.map((r) => `${r.id} ${r.status}${r.outcome ? `/${r.outcome}` : ""}${r.routine ? " (routine)" : ""}`).join(", ")}`);
    });
  }
  if ((verb === "add" || verb === "set") && rest.length === 0) {
    const instructions = values.instructions === undefined ? undefined : await textFrom(values.instructions);
    const current = verb === "set" ? (await api<{ scout: ScoutView }>(paths, "GET", at(name))).scout : undefined;
    const workspace = values.repo === undefined ? (values.branch !== undefined && current?.workspace ? { ...current.workspace, ...(values.branch ? { branch: values.branch } : {}) } : undefined)
      : values.repo === "" ? null : { repo: values.repo, ...(values.branch ? { branch: values.branch } : {}) };
    const fields: Record<string, unknown> = {
      ...(values.title !== undefined ? { title: values.title || null } : {}),
      ...(values.emoji !== undefined ? { emoji: values.emoji || null } : {}),
      ...(values.description !== undefined ? { description: values.description } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(values.capabilities !== undefined ? { capabilities: list(values.capabilities) } : {}),
      ...(values.routine !== undefined ? { routine: list(values.routine)!.length ? list(values.routine) : null } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
    };
    const agent = agentOf(values, current?.agent), resources = resourcesOf(values, current?.resources);
    if (agent !== undefined) fields.agent = agent;
    if (resources !== undefined) fields.resources = resources;
    if (verb === "add") {
      if (!values.description) throw new UsageError("a scout needs --description: when a bot should call it");
      const body = Object.fromEntries(Object.entries({ name, ...fields }).filter(([, value]) => value !== null));
      const saved = await api(paths, "POST", `${house(h)}/scouts`, body);
      return out(values, saved, () => say(`scout '${name}' added to workspace '${h}'; bots see it with their next message`));
    }
    if (Object.keys(fields).length === 0) throw new UsageError("nothing to change");
    const saved = await api(paths, "PATCH", at(name), fields);
    return out(values, saved, () => say(`scout '${name}' changed; runs under way keep what they started with`));
  }
  if (verb === "rm" && rest.length === 0) {
    await api(paths, "DELETE", at(name));
    return out(values, { ok: true }, () => say(`scout '${name}' removed (its own setup with it)`));
  }
  if (verb === "own" && rest.length === 0) {
    const saved = await api<{ name: string }>(paths, "POST", `${at(name)}/own`);
    return out(values, saved, () => say(`scout '${name}' has a setup of its own: capability '${saved.name}' (house capability set ${h} ${saved.name} --install <file> --network …)`));
  }
  if (verb === "instructions" && rest.length === 0) {
    const document = await api<{ content: string; revision: string }>(paths, "GET", `${at(name)}/instructions`);
    if (values.json) return out(values, document, () => {});
    write(document.content.endsWith("\n") || !document.content ? document.content : `${document.content}\n`);
    return true;
  }
  if (verb === "run" && rest.length === 0) {
    const task = values.task ?? (await textFrom(undefined));
    if (!task.trim()) throw new UsageError("a run needs a task: --task, or on stdin");
    const started = await api<{ id: string; status: string }>(paths, "POST", `${at(name)}/runs`, { task, ...(values.pet ? { pet: values.pet } : {}), ...(values.place ? { place: values.place } : {}), ...(values.placement ? { placement: values.placement } : {}) });
    if (!values.json) {
      say(`scout '${name}' started: run ${started.id}`);
      say(`  follow its setup: house scout logs ${h} ${started.id} -f    its state: house scout status ${h} ${started.id}`);
    }
    if (!values.wait) return out(values, started, () => {});
    const ended = await waitFor(paths, run(started.id), values.json ? undefined : say);
    process.exitCode = (ended.outcome ? ended.outcome === "success" : ended.status === "done") ? 0 : 1;
    return out(values, ended, () => {
      if (ended.setupFailure) say(ended.setupFailure);
      if (ended.report) say(`its last message:\n${ended.report}`);
    });
  }

  // A run's commands: <name> is a run id.
  if (verb === "status" && rest.length === 0) {
    const r = await api<RunDetail>(paths, "GET", run(name));
    return out(values, r, () => {
      say(`run          ${r.id}  ${runName(r)}  ${r.byOwner ? "started by you" : `called by ${r.parent}${r.routine ? ", routine: no Run card, its messages without Pass" : ""}`}`);
      say(`status       ${r.status}${r.outcome ? `  outcome ${r.outcome}` : ""}`);
      say(`times        created ${time(r.createdAt)}  started ${time(r.startedAt)}  ended ${time(r.endedAt)}`);
      say(`capabilities ${r.capabilities.join(", ") || "-"}${r.runtime ? `  runs on ${r.runtime}` : ""}`);
      say(`steps        ${r.steps}  ${Object.entries(r.tools).map(([tool, count]) => `${tool} ${count}`).join(", ")}`);
      if (r.files.length) say(`files        ${r.files.map((f) => `${f.id} (${f.type}, ${f.size} B)`).join(", ")}`);
      if (r.secretRequests.length) say(`secrets      ${r.secretRequests.map((q) => `${q.key} ${q.status}`).join(", ")}`);
      if (r.networkRequests.length) say(`network asks ${r.networkRequests.map((q) => `${q.domain} ${q.status}`).join(", ")}`);
      say(`task         ${r.task}`);
      if (r.setupFailure) say(`# setup failed\n${r.setupFailure}`);
      if (r.report) say(`# its last message\n${r.report}`);
    });
  }
  if (verb === "logs" && rest.length === 0) {
    const source = values.source === "on-start" ? "onStart" : (values.source ?? "setup");
    const read = async (query: string) => {
      const view = await api<PetLogView>(paths, "GET", `${run(name)}/logs?source=${enc(source)}&${query}`);
      if (view.restarted) note("… the log started over");
      write(view.text);
      return view;
    };
    const lines = lineCount(values.lines, 100); // a wrong -n is said before anything is asked
    let first: PetLogView;
    try {
      first = await read(`lines=${lines}`);
    } catch (error) {
      // Its VM is gone: what the daemon kept of a failed setup is all there is.
      const r = await api<RunDetail>(paths, "GET", run(name)).catch(() => undefined);
      if (r?.setupFailure) {
        note(`${inline((error as Error).message)}; what was kept of its setup:`);
        say(r.setupFailure);
        return true;
      }
      throw error;
    }
    if (!values.follow) {
      if (first.missing) note(`no ${values.source ?? "setup"} log yet`);
      else if (first.text && !first.text.endsWith("\n")) write("\n");
      return true;
    }
    await follow(first.cursor, async (after) => (await read(`after=${enc(after)}`)).cursor, 2000);
  }
  if (verb === "screen" && rest.length === 0) {
    const screen = await api<{ text: string }>(paths, "GET", `${run(name)}/screen`);
    return out(values, screen, () => write(`${screen.text}\n`));
  }
  if (verb === "send" && rest.length >= 1) {
    const r = await api<RunDetail>(paths, "GET", run(name));
    if (ENDED.includes(r.status)) throw new HouseholdError(`run ${name} has ended (${r.status})`);
    const result = await callControl<{ activity: string; queued?: number; waiting?: true }>(paths.socket, "/send", { house: h, pet: name, text: rest.join(" ") });
    if (!result) throw new HouseholdError("daemon not running; start it with `house start`");
    return out(values, result, () => say(queuedLine(name, result, "scout")));
  }
  if (verb === "cancel" && rest.length === 0) {
    await api(paths, "DELETE", run(name));
    return out(values, { ok: true }, () => say(`run ${name} stopped; its VM is deleted`));
  }
  throw noSuchForm("scout", args, SCOUT_USAGE);
}

/** What a plain `draft apply` applies, printed before it does: the network (new hosts marked), every key, what changed since. */
function decisionBasis(d: ScoutDraftView): string[] {
  const now = d.currentNetwork;
  const fresh = !now || now.open ? [] : d.network.open ? ["the open internet"] : d.network.allow.filter((host) => !now.allow.includes(host));
  return [
    `applying draft ${d.id}: ${d.change ? "a change to" : "new"} scout ${d.scout}, by ${d.pet}`,
    `network      ${networkWords(d.network)}${fresh.length ? `  (new: ${fresh.join(", ")})` : ""}`,
    `keys         ${d.keys.map((key) => `${key.env ?? key.secret} (${key.source}, ${key.via === "vm" ? "value in its VM" : "gateway placeholder"})`).join(", ") || "none"}`,
    `changed      ${d.changedSince.length ? `since it was drafted: ${d.changedSince.join(", ")}` : "nothing since it was drafted"}`,
  ];
}

/** Polls a run until it says it is done (an outcome) or ends; says each change of its status. */
async function waitFor(paths: Paths, path: string, say: ((text: string) => void) | undefined): Promise<RunDetail> {
  let last = "";
  for (;;) {
    const r = await api<RunDetail>(paths, "GET", path);
    const now = `${r.status}${r.outcome ? ` (says it is done: ${r.outcome})` : ""}`;
    if (now !== last) say?.(`${new Date().toISOString().slice(11, 19)}  ${now}`);
    last = now;
    if (ENDED.includes(r.status) || r.outcome) return r;
    await sleep(3000);
  }
}
