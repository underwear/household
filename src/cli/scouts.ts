import { HouseholdError } from "../core/errors";
import { richText } from "../core/rich-text";
import { momentWords } from "../core/when";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import type { PetLogView } from "../app/pet-logs";
import { api, follow, lineCount, textFrom } from "./commands";
import { noSuchForm, UsageError } from "./usage";
import { queuedLine } from "./status";
import { inline, note, say, sayJson, write } from "./print";
import { imageWords, secretHostsWords, type ScoutImage } from "../core/scouts";

/*
 * Features and scouts: what the admin's Scouts page does, through the daemon's own API (the control socket's `/api`),
 * plus what only the owner does from here: start a scout themself and watch its run (its logs, its agent's screen).
 * `--json` prints what the API answered, for scripts and agents.
 */

export const FEATURES_USAGE = `  house features <workspace> [scouts|preview|sideworkers|inboxes|httpChannels=on|off …] [--preview-listen <ip>] [--preview-host <host>]
                                 the workspace's features: show them, or turn some on or off (scouts on with no
                                 harness for them yet: an enabled bot's harness and key, which house scout settings
                                 changes; httpChannels: HTTP endpoints, beta). Bots are told which are on: a change
                                 restarts the running bots, each once it is next idle (within 10 minutes).
                                 --preview-listen and --preview-host: who can open preview links (the address
                                 Household listens on, the host its links name); a change closes the links open now`;

export const SCOUT_USAGE = `  house scout ls <workspace>         its scouts' harness and default size, runs under way, old scouts left
  house scout settings <workspace> [--cpus <n>] [--memory <GiB>] [--harness <a> --key <k> [--model …] [--reasoning-effort …] [--mode …]]
                                 the harness every scout runs on, and the default VM size; scouts share the
                                 workspace CPU/RAM budget
  house scout run <workspace> (--open | --all-ports | --host h1,h2) [--task <text>] [--secret a,b] [--value-file <name>=<file>]...
                  [--bot <bot>] [--place <place-id>] [--placement same|thread] [--cpus <n>] [--memory <GiB>] [--wait]
                                 start the standard scout yourself, with no Run card (task from stdin without --task):
                                 --open: public hosts on ports 443 and 80; --all-ports: every port; --host: only those
                                 (host, host:port, *.domain). --secret: workspace secrets you allowed for scouts
                                 (house secret scouts), filled in on their hosts; --value-file: data put inside its VM
                                 for this run. Its thread opens in <bot>'s channel (default: the first bot in one),
                                 the bot hears nothing of it; --wait: until it says it is done or ends, exit 1
                                 unless it succeeded
  house scout places <workspace> [--bot <bot>]  where your own run may open its thread beside that bot (--place),
                                 each with the placements it takes
  house scout runs <workspace>       runs, newest first
  house scout status <workspace> <run>  a run: status, outcome, network, secrets, tools, files, secret and network requests
  house scout logs <workspace> <run> [--source setup|on-start|docker|kernel] [-n <lines>] [-f]
                                 a log inside its VM while it runs
  house scout screen <workspace> <run>  its harness's terminal screen now (harnesses with one)
  house scout send <workspace> <run> <text>  a message to it, as if you wrote in its thread
  house scout cancel <workspace> <run>  stop it; its VM, if it has one, is removed
  house scout legacy [--dismiss]     the old scouts (inactive since v0.29) of every workspace, names and counts only;
                                 --dismiss: the one-time notice about them goes (the list stays)
  (the harness's own log: house logs --bot <run>)`;

export interface ScoutValues {
  place?: string; placement?: string;
  "preview-listen"?: string; "preview-host"?: string;
  json?: boolean;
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
  host?: string;
  open?: boolean;
  "all-ports"?: boolean;
  secret?: string;
  "value-file"?: string[];
  dismiss?: boolean;
  source?: string;
  lines?: string;
  follow?: boolean;
}

interface ScoutAgent { agent: string; key: string; model?: string; reasoningEffort?: string; mode?: string }
interface Limits { maxScouts?: number; cpus: number; memoryMiB: number }
/** A setting as the daemon reads it out: with its revision in the config, which a save gives back. */
type Revised<T> = T & { revision?: string };
interface RunView {
  id: string; scout: string; title: string; blueprint?: string; capabilities?: string[]; number?: number; byOwner?: boolean; network?: string; secrets: string[]; secretHosts?: { name: string; hosts: string[]; unusable: string[]; dropped?: true }[]; values: { name: string; size: number }[];
  image?: ScoutImage; fromRoutine?: { id: string; name: string; revision: number }; parent: string; task: string; status: string; stage?: "preparing"; startFailure?: string; steps: number; startedAt?: string; endedAt?: string; outcome?: string; report?: string; reportFormat?: "html"; setupFailure?: string;
}
interface RunDetail extends RunView {
  createdAt: string; runtime?: string; tools: Record<string, number>; files: { id: string; type: string; size: number }[];
  secretRequests: { key: string; status: string }[]; networkRequests: { domain: string; status: string }[];
}
interface OldScoutsView {
  workspaces: { workspace: string; scouts: string[]; capabilities: string[]; counts: { scouts: number; capabilities: number; routineLists: number; drafts: number; skillsFolders: number } }[];
  vmKeys: { workspace: string; capability: string; secret: string }[];
  hiddenSecrets: { workspace: string; secret: string }[];
  notice: { lines: string[] } | null;
}

const enc = encodeURIComponent;
const house = (name: string) => `/api/houses/${enc(name)}`;
const ENDED = ["done", "failed", "cancelled"];
/** A run's status as people read it: "getting ready" for an approved run still getting ready (its record says waiting_approval), as the Scouts page and docs say. */
const shownStatus = (r: Pick<RunView, "status" | "stage">) => (r.stage === "preparing" ? "getting ready" : r.status);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A comma list; [] for "" (none), undefined when not given. */
function list(text: string | undefined): string[] | undefined {
  return text === undefined ? undefined : text.split(",").map((item) => item.trim()).filter(Boolean);
}

function number(flag: string, text: string): number {
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value)) throw new UsageError(`${flag} takes a number`);
  return value;
}

const gib = (mib: number) => `${Math.round((mib / 1024) * 1000) / 1000} GiB`;
const agentWords = (agent: ScoutAgent | null | undefined) =>
  agent ? [agent.agent, agent.model && `model ${agent.model}`, agent.reasoningEffort && `effort ${agent.reasoningEffort}`, agent.mode && `mode ${agent.mode}`, `key ${agent.key}`].filter(Boolean).join("  ") : "none chosen";
const firstLine = (text: string, max = 80) => {
  const line = text.split("\n")[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** Who started a run: you, or the bot that called it. */
const caller = (run: RunView) => (run.byOwner ? "by you" : `for ${run.parent}`);
/**
 * A scout's last message as text, nothing of it lost: one written in its channel's HTML read as the chat shows it
 * (entities decoded, tags gone, a link's address after its text); any other (plain, Markdown) exactly as written.
 * `say` escapes terminal controls in either.
 */
export const reportWords = (r: { report?: string; reportFormat?: "html" }): string => (r.reportFormat === "html" ? richText(r.report ?? "", { links: true }) : r.report ?? "");

/** A run's moment: its date, time and zone (`momentWords`); "-" for none. */
const time = (iso: string | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? momentWords(Date.parse(iso)) : "-");

/** The agent flags as the workspace's scout harness: undefined when none given, null for `--harness ""`. */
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

/** `--cpus` and `--memory` (GiB) over `current`: undefined when neither is given. */
function resourcesOf(values: ScoutValues, current: { cpus: number; memoryMiB: number }): { cpus: number; memoryMiB: number } | undefined {
  if (values.cpus === undefined && values.memory === undefined) return undefined;
  return { cpus: values.cpus === undefined ? current.cpus : number("--cpus", values.cpus), memoryMiB: values.memory === undefined ? current.memoryMiB : Math.round(number("--memory", values.memory) * 1024) };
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
  // Capabilities are gone (v0.29): said in words, never as an unknown command.
  if (command === "capability" || command === "capabilities") throw new UsageError("capabilities are gone since v0.29: there is one standard scout, with a browser and base tools. Its old ones are listed by house scout legacy");
  if (command === "scout" || command === "scouts") return scout(paths, args, values);
  return false;
}

async function features(paths: Paths, args: string[], values: ScoutValues): Promise<boolean> {
  const [name, ...changes] = args;
  if (!name) return false;
  const view = await api<{ features: Record<string, boolean>; preview: { bindAddress: string; publicHost: string }; pets?: { state: string }[]; parts?: { features?: string } }>(paths, "GET", house(name));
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
  const answer = await api<{ house?: { features?: Record<string, boolean>; preview?: { bindAddress: string; publicHost: string } }; applying?: true; previews?: { closed: number } }>(paths, "PUT", `${house(name)}/features`, { features: requested, preview, ...(view.parts?.features === undefined ? {} : { revision: view.parts.features }) });
  // What was saved, as the daemon answers it (a switch another edit changed meanwhile included); what became of open
  // previews only as the daemon reports it once applied, never worked out here from the config.
  const saved = answer?.house?.features ?? wanted;
  const links = answer?.house?.preview ?? preview;
  return out(values, saved, () => {
    if (changes.length) say(`workspace '${name}': ${Object.entries(saved).map(([feature, on]) => `${feature} ${on ? "on" : "off"}`).join(", ")}`);
    if (linksChanged) say(`workspace '${name}': preview links listen on ${links.bindAddress}, links use ${links.publicHost}`);
    if (answer?.applying) say("saved; Household is still applying its changes, and goes on by itself");
    else if (answer?.previews && answer.previews.closed > 0) say(`${answer.previews.closed} ${answer.previews.closed === 1 ? "preview" : "previews"} closed`);
    for (const feature of changed.filter((each) => waiting.has(each))) say(`${feature}: ${waiting.get(feature)}; the switch is saved and applies once it is on again`);
    const told = changed.filter((feature) => !waiting.has(feature));
    if (running > 0 && told.some((feature) => !plugins.has(feature))) say(`its running bots (${running}) restart to be told, each once it is next idle (within 10 minutes)`);
    else if (running > 0 && told.length) say(`a plugin's tools come and go at once; its running bots (${running}) restart, each once it is next idle, only if the plugin adds to their instructions`);
  });
}

/** Earlier releases' scout commands, refused with what to do instead. */
const OLD_VERBS: Record<string, string> = {
  show: "scouts have no names any more (v0.29): house scout ls shows its settings, house scout legacy the old ones",
  add: "scouts have no names any more (v0.29): there is one standard scout; start it with house scout run",
  set: "scouts have no names any more (v0.29): house scout settings sets its harness and size",
  rm: "scouts have no names any more (v0.29): the old ones are kept inert (house scout legacy)",
  own: "scouts have no setups of their own any more (v0.29)",
  instructions: "scouts have no instructions any more (v0.29): put what it should do in the task",
  drafts: "bots no longer draft scouts (v0.29): the old drafts are counted by house scout legacy",
  draft: "bots no longer draft scouts (v0.29): the old drafts are counted by house scout legacy",
};

async function scout(paths: Paths, args: string[], values: ScoutValues): Promise<boolean> {
  const [verb, h, name, ...rest] = args;
  if (!verb) return false;
  if (OLD_VERBS[verb]) throw new UsageError(OLD_VERBS[verb]!);
  if (verb === "legacy" && !h) {
    if (values.dismiss) { await api(paths, "POST", "/api/scouts-legacy/dismiss"); return out(values, { ok: true }, () => say("the notice about old scouts is dismissed; house scout legacy still lists them")); }
    const view = await api<OldScoutsView>(paths, "GET", "/api/scouts-legacy");
    return out(values, view, () => {
      if (view.workspaces.length === 0) { say("no old scouts: nothing from before v0.29 is left"); return; }
      say("old scouts (inactive since v0.29): kept as they were, unused; going back to v0.28 finds them as they were");
      for (const each of view.workspaces) {
        const { counts } = each;
        say(`${each.workspace}`);
        if (each.scouts.length) say(`  named scouts (${counts.scouts})  ${each.scouts.join(", ")}${counts.routineLists ? `  (${counts.routineLists} with a routine list)` : ""}`);
        if (each.capabilities.length) say(`  capabilities (${counts.capabilities})  ${each.capabilities.join(", ")}`);
        if (counts.drafts) say(`  drafts from bots  ${counts.drafts}`);
        if (counts.skillsFolders) say(`  capability skills folders  ${counts.skillsFolders}`);
      }
      if (view.vmKeys.length) say(`keys that put a value inside the VM, gone: ${view.vmKeys.map((key) => `${key.workspace}/${key.capability} → ${key.secret}`).join(", ")}`);
      if (view.hiddenSecrets.length) say(`secrets hidden from bots that scouts may not use (house secret scouts <workspace> <name> on): ${view.hiddenSecrets.map((each) => `${each.workspace}/${each.secret}`).join(", ")}`);
      if (view.notice) say("its notice shows until you dismiss it: house scout legacy --dismiss");
    });
  }
  if (!h) throw noSuchForm("scout", args, SCOUT_USAGE);
  const run = (id: string) => `${house(h)}/scout-runs/${enc(id)}`;

  if (verb === "ls" && !name) {
    const [runs, readLimits, readAgent, legacy] = await Promise.all([api<RunView[]>(paths, "GET", `${house(h)}/scout-runs`), api<Revised<Limits>>(paths, "GET", `${house(h)}/scout-limits`), api<Revised<ScoutAgent> | null>(paths, "GET", `${house(h)}/scout-agent`), api<OldScoutsView>(paths, "GET", "/api/scouts-legacy").catch(() => undefined)]);
    // Shown (--json too) as before revisions: those are for a save, never part of what it lists.
    const { revision: _limits, ...limits } = readLimits;
    const agent = readAgent ? (({ revision: _agent, ...rest }) => rest)(readAgent) as ScoutAgent : null;
    const old = legacy?.workspaces.find((each) => each.workspace === h);
    const view = { agent, limits, runs, ...(old ? { legacy: old } : {}) };
    return out(values, view, () => {
      say(`scout        the standard scout: a browser and base tools, no context; every bot's run waits for your Run`);
      say(`harness      ${agentWords(agent)}${agent ? "" : "  (bots can't start one: house scout settings --harness <a> --key <k>)"}`);
      say(`each run     ${limits.cpus} vCPU, ${gib(limits.memoryMiB)} by default, from the shared workspace budget`);
      const live = runs.filter((r) => !ENDED.includes(r.status));
      say(live.length ? `running      ${live.map((r) => `${r.id} (${r.title}, ${shownStatus(r)})`).join(", ")}` : "running      none");
      if (old) say(`old scouts   ${old.counts.scouts} named, ${old.counts.capabilities} capabilities, inactive since v0.29 (house scout legacy)`);
    });
  }
  if (verb === "settings" && !name) {
    const [{ revision: limitsRevision, ...limits }, read] = await Promise.all([api<Revised<Limits>>(paths, "GET", `${house(h)}/scout-limits`), api<Revised<ScoutAgent> | null>(paths, "GET", `${house(h)}/scout-agent`)]);
    // Each saved over what was read here, by its revision ("none": it had no harness): a change made since is refused.
    const { revision: agentRevision, ...agent } = read ?? {};
    const changed = { limits: false, agent: false };
    if (values.max !== undefined) throw new Error("--max was removed; configure houses.<name>.resources CPU/RAM budget in household.yaml");
    const resources = resourcesOf(values, limits);
    const nextAgent = agentOf(values, read ? agent as ScoutAgent : undefined);
    if (nextAgent === null) throw new UsageError("the workspace's scouts need a harness: --harness <a> --key <k>");
    let shownAgent = read ? agent as ScoutAgent : null;
    if (limitsRevision !== undefined && (resources || nextAgent)) {
      // A Household that gives revisions: both in one save, each over what was read, so a change made since to either
      // refuses both and nothing is saved.
      const saved = await api<{ limits: Revised<Limits>; agent: Revised<ScoutAgent> | null }>(paths, "PUT", `${house(h)}/scout-settings`, {
        ...(resources ? { limits: resources, limitsRevision } : {}),
        ...(nextAgent ? { agent: nextAgent, agentRevision: read ? agentRevision : "none" } : {}),
      });
      const { revision: _limits, ...savedLimits } = saved.limits;
      Object.assign(limits, savedLimits);
      if (saved.agent) { const { revision: _agent, ...savedAgent } = saved.agent; shownAgent = savedAgent; }
      changed.limits = !!resources;
      changed.agent = !!nextAgent;
    } else {
      // An older Household (no revisions, no combined save): each as before.
      if (resources) { Object.assign(limits, await api<Limits>(paths, "PUT", `${house(h)}/scout-limits`, resources)); changed.limits = true; }
      if (nextAgent) { shownAgent = await api<ScoutAgent>(paths, "PUT", `${house(h)}/scout-agent`, nextAgent); changed.agent = true; }
    }
    return out(values, { limits, agent: shownAgent }, () => {
      say("capacity    shared workspace CPU/RAM budget (no count limit)");
      say(`each        ${limits.cpus} vCPU, ${gib(limits.memoryMiB)} by default (a bot may choose a size for a run)`);
      say(`harness     ${agentWords(shownAgent)}`);
      if (changed.limits || changed.agent) say("saved; runs under way keep what they started with");
    });
  }
  if (verb === "places" && !name) {
    const places = await api<{ id: string; title: string; channelName?: string; available: boolean; placement: string[] }[]>(paths, "GET", `${house(h)}/scout-places${values.pet ? `?pet=${enc(values.pet)}` : ""}`);
    return out(values, places, () => {
      if (!places.length) { say("no place to open a scout's thread from: it opens where the bot is by default"); return; }
      for (const place of places) say(`${inline(place.id)}  ${inline(place.title)}${place.channelName ? ` (${inline(place.channelName)})` : ""}  --placement ${place.placement.join("|")}${place.available ? "" : "  (not open now)"}`);
    });
  }
  if (verb === "runs" && !name) {
    const runs = (await api<RunView[]>(paths, "GET", `${house(h)}/scout-runs`)).reverse();
    return out(values, runs, () => {
      if (runs.length === 0) say("no runs");
      for (const r of runs) say(`${r.id}  ${r.title.padEnd(16)} ${shownStatus(r).padEnd(16)} ${(r.outcome ?? "").padEnd(8)} ${time(r.startedAt)}  ${caller(r)}  ${firstLine(r.task, 60)}`);
    });
  }
  if (verb === "run" && !name) {
    const modes = [values.open && "open", values["all-ports"] && "all-ports", values.host !== undefined && "host"].filter(Boolean);
    if (modes.length !== 1) throw new UsageError("say where it may go: --open (ports 443 and 80), --all-ports, or --host h1,h2");
    const network = values.open ? "open" : values["all-ports"] ? "all-ports" : list(values.host)!;
    if (Array.isArray(network) && network.length === 0) throw new UsageError("--host: name at least one host, or --open");
    const valueFiles: Record<string, string> = {};
    for (const given of values["value-file"] ?? []) {
      const at = given.indexOf("=");
      if (at < 1) throw new UsageError("--value-file <name>=<file>: the value's name, then the file it is read from");
      if (Object.hasOwn(valueFiles, given.slice(0, at))) throw new UsageError(`--value-file: the name ${inline(given.slice(0, at))} is given twice`);
      valueFiles[given.slice(0, at)] = (await textFrom(given.slice(at + 1))).replace(/\n$/, "");
    }
    const task = values.task ?? (await textFrom(undefined));
    if (!task.trim()) throw new UsageError("a run needs a task: --task, or on stdin");
    const limits = values.cpus !== undefined || values.memory !== undefined ? resourcesOf(values, await api<Limits>(paths, "GET", `${house(h)}/scout-limits`)) : undefined;
    const body = { task, network, ...(values.secret !== undefined ? { secrets: list(values.secret) } : {}), ...(Object.keys(valueFiles).length ? { values: valueFiles } : {}),
      ...(values.pet ? { pet: values.pet } : {}), ...(values.place ? { place: values.place } : {}), ...(values.placement ? { placement: values.placement } : {}), ...(limits ? { cpus: limits.cpus, memoryMiB: limits.memoryMiB } : {}) };
    const started = await api<{ id: string; status: string; secrets?: { name: string; hosts: string[]; unusable: string[] }[] }>(paths, "POST", `${house(h)}/scout-runs`, body);
    if (!values.json) {
      say(`scout started: run ${started.id}`);
      for (const secret of started.secrets ?? []) say(`  secret ${secretHostsWords(secret)}`);
      say(`  its state: house scout status ${h} ${started.id}    its thread opens in the chat once it is ready`);
    }
    if (!values.wait) return out(values, started, () => {});
    const ended = await waitFor(paths, run(started.id), values.json ? undefined : say);
    process.exitCode = (ended.outcome ? ended.outcome === "success" : ended.status === "done") ? 0 : 1;
    return out(values, ended, () => {
      if (ended.report) say(`its last message:\n${reportWords(ended)}`);
    });
  }
  if (!name) throw noSuchForm("scout", args, SCOUT_USAGE);

  // A run's commands: <name> is a run id.
  if (verb === "status" && rest.length === 0) {
    const r = await api<RunDetail>(paths, "GET", run(name));
    return out(values, r, () => {
      say(`run          ${r.id}  ${r.title}  ${r.byOwner ? "started by you" : `called by ${r.parent}`}`);
      say(`status       ${shownStatus(r)}${r.outcome ? `  outcome ${r.outcome}` : ""}`);
      if (r.startFailure) say(`not started  ${r.startFailure}`);
      say(`times        created ${time(r.createdAt)}  started ${time(r.startedAt)}  ended ${time(r.endedAt)}`);
      if (r.fromRoutine) say(`routine      ${inline(r.fromRoutine.name)} (revision ${r.fromRoutine.revision})`);
      if (r.network) say(`network      ${r.network}`);
      if (r.capabilities?.length) say(`capabilities ${r.capabilities.join(", ")}  (a run from before v0.29)`);
      // Asked for and usable apart: each with the hosts it is filled in on (a run from before v0.29: its names).
      if (r.secretHosts?.length) say(`secrets      ${r.secretHosts.map(secretHostsWords).join("; ")}`);
      else if (r.secrets.length) say(`secrets      ${r.secrets.join(", ")}`);
      if (r.values.length) say(`data         ${r.values.map((value) => `${value.name} (${value.size} characters)`).join(", ")}`);
      if (r.image || r.runtime) say(`runs on      ${[r.runtime, r.image && imageWords(r.image)].filter(Boolean).join("  ")}`);
      say(`steps        ${r.steps}  ${Object.entries(r.tools).map(([tool, count]) => `${tool} ${count}`).join(", ")}`);
      if (r.files.length) say(`files        ${r.files.map((f) => `${f.id} (${f.type}, ${f.size} B)`).join(", ")}`);
      if (r.secretRequests.length) say(`asked for    ${r.secretRequests.map((q) => `${q.key} ${q.status}`).join(", ")}`);
      if (r.networkRequests.length) say(`network asks ${r.networkRequests.map((q) => `${q.domain} ${q.status}`).join(", ")}`);
      say(`task         ${r.task}`);
      if (r.setupFailure) say(`# setup failed\n${r.setupFailure}`);
      if (r.report) say(`# its last message\n${reportWords(r)}`);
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
    return out(values, { ok: true }, () => say(`run ${name} stopped; its VM, if it had one, is removed`));
  }
  throw noSuchForm("scout", args, SCOUT_USAGE);
}

/** Polls a run until it says it is done (an outcome) or ends; says each change of its status. */
async function waitFor(paths: Paths, path: string, say: ((text: string) => void) | undefined): Promise<RunDetail> {
  let last = "";
  for (;;) {
    const r = await api<RunDetail>(paths, "GET", path);
    const now = `${shownStatus(r)}${r.outcome ? ` (says it is done: ${r.outcome})` : ""}${r.startFailure ? `: ${r.startFailure}` : ""}`;
    if (now !== last) say?.(`${momentWords(Date.now())}  ${now}`);
    last = now;
    if (ENDED.includes(r.status) || r.outcome) return r;
    await sleep(3000);
  }
}
