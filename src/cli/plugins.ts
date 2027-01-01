import { resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import type { PendingView, PluginView } from "../app/plugin-host";
import { outboundWords, processWords, pythonLine } from "../core/plugin";
import type { ConnectorPendingView, PluginAddView, PluginFinishView, PluginPendingView, PluginSettingsView, PluginsView, PluginToggleView } from "../app/plugin-routes";
import { fieldZod, settingFromText, type SettingField } from "../core/plugin-settings";
import type { ConfigStore } from "../infra/config-store";
import type { EditPlan } from "../app/config-writes";
import type { Paths } from "../infra/paths";
import { api } from "./commands";
import { inline, say, sayJson, write } from "./print";
import { noSuchForm, UsageError } from "./usage";
import { hiddenLine } from "./terminal";
import { legacyBlocks } from "../app/plugin-inherited";
import { bundledManifest, bundledPlugins } from "../app/plugins";

/*
 * `house plugin …` (p3-design.md §8): through the daemon's own routes (`/api/plugins…`, over the control socket). Adding
 * a plugin and removing its code are the control socket's only. `disable` works with Household stopped too: it sets
 * `plugins.<id>.enabled: false` in household.yaml itself, for the plugin that keeps Household from starting.
 */

export const PLUGIN_USAGE = `  house plugin ls [--json]       the plugins: built in and local, on or off, why one is not working, what each may do
  house plugin add <folder> [--override] [--yes]
                                 add a local plugin: its folder is copied once, shown (what it may do, its digest),
                                 and installed off once you confirm; --override replaces a built-in one of its id.
                                 A local plugin turned on is replaced only by its own approved code where that is
                                 missing (after a restore): it then starts at the next reload
  house plugin enable <id>       turn a plugin on (one that failed, or that the crash-loop breaker keeps off: try again)
  house plugin disable <id>      turn a plugin off (with Household stopped too: household.yaml is edited)
  house plugin settings <id> [--json]
                                 a plugin's settings: each one's value, what it takes, its default
  house plugin set <id> <name>=<value>...
                                 change a plugin's settings (checked as the admin's form checks them)
  house plugin set <id> <name>... --reset
                                 put settings back to their defaults (also one the plugin no longer has)
  house plugin remove <id>       remove a local plugin's code (it must be off): its data stays
  house plugin pending <id> [--finish-without-archive] [--yes]
                                 the deleted bots' data a plugin still keeps, archived and cleared when it is next on;
                                 --finish-without-archive deletes it without the archive (when the archive keeps
                                 failing), after you confirm`;

const enc = encodeURIComponent;
const pluginPath = (id: string) => `/api/plugins/${enc(id)}`;

/** A plugin as `house plugin ls` shows it: one line, then what it may do. */
export function pluginLines(view: PluginView): string[] {
  const where = view.source === "bundled" ? "built in" : view.override ? "local, replaces the built-in one" : "local";
  const state = view.state === "active" ? "on" : view.state === "disabled" ? (view.enabled ? "off (turning on)" : "off") : view.state === "disabling" ? (view.reason ?? "turning off") : `${view.state}: ${view.reason ?? "see the log"}`;
  return [
    `${view.id}  ${inline(view.label)} ${view.version} (${where})  ${state}${view.breaker ? ` — \`house plugin enable ${view.id}\` tries it again` : ""}`,
    ...(view.grants.length ? [`  may: ${view.grants.map((grant) => grant.words).join("; ")}`] : []),
    ...(view.ports.length ? [`  listens on: ${view.ports.join(", ")}`] : []),
    ...(view.outbound ? [`  connects outward ${outboundWords(view.outbound)}`] : []),
    ...(view.processes ? [`  runs programs ${processWords(view.processes)}`] : []),
    ...(view.unstable ? ["  a messenger made for this minor version of Household only: its channels may offer bots tools, a part of the contract not frozen yet"] : []),
    ...(view.pending?.length ? [`  still keeps data of ${view.pending.length === 1 ? "a deleted bot" : `${view.pending.length} deleted bots`}: \`house plugin pending ${view.id}\``] : []),
  ];
}

/** Who chose to finish pending data without its archive, in the owner's words. */
const decidedBy = (by: string) => (by === "cli" ? "with house plugin pending" : by === "admin" ? "in the admin" : by);

/** A removed workspace's connection a plugin still has to forget, as `house plugin pending` shows it. */
export function connectorPendingLine(row: ConnectorPendingView): string {
  return `  ${inline(row.house)}: ${inline(row.kind)} connection ${inline(row.connection)} (workspace removed ${new Date(row.since).toISOString().slice(0, 10)})`;
}

/** One deleted bot's data a plugin still keeps, as `house plugin pending` shows it. */
export function pendingLine(row: PendingView): string {
  const since = new Date(row.since).toISOString().slice(0, 16).replace("T", " ");
  const what = row.withoutArchive
    ? `deleted without its archive when the plugin is next on (you chose so ${decidedBy(row.withoutArchive.by)})`
    : row.archive ? `archived into ${inline(row.archive)}, then cleared` : "cleared (its files were deleted)";
  return `  ${inline(row.house)}/${inline(row.pet)}  since ${since} UTC: ${what}`;
}

/** A question answered at the terminal: yes only on `y`; no terminal, no. */
async function askYes(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  write(question);
  for await (const line of console) return /^y(es)?$/i.test(String(line).trim());
  return false;
}

/**
 * `<name>=<value>` pairs as a plugin's settings: each name one of its settings, each value read as its type and checked
 * with the same schema as the daemon's and the admin's form (core/plugin-settings.ts), refused in the setting's words.
 */
export function settingsOf(label: string, id: string, fields: readonly SettingField[], pairs: string[]): Record<string, string | number | boolean> {
  const settings: Record<string, string | number | boolean> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new UsageError(`${inline(pair)}: a setting is <name>=<value> (\`--reset\` puts named ones back to their defaults)`);
    const name = pair.slice(0, at);
    const field = fields.find((each) => each.name === name);
    if (!field) throw new HouseholdError(`plugin ${inline(label)} has no setting ${inline(JSON.stringify(name.slice(0, 40)))}: \`house plugin settings ${id}\` lists them`);
    const value = settingFromText(field, pair.slice(at + 1));
    const checked = fieldZod(field).safeParse(value);
    if (!checked.success) throw new HouseholdError(`plugin ${inline(label)}: ${inline(field.label)} ${checked.error.issues[0]!.message} (${field.hint})`);
    settings[name] = value;
  }
  return settings;
}

/** A setting's value as the CLI shows it: text quoted, a number or a switch as it is, "not set" for none. */
const valueWords = (value: unknown) => (value === undefined ? "not set" : typeof value === "string" ? JSON.stringify(value) : String(value));

/** The value `values` has of its own for `name` (never one every object inherits, like `constructor`). */
const own = (values: Record<string, unknown>, name: string) => (Object.hasOwn(values, name) ? values[name] : undefined);

/** Names given to `house plugin set … --reset`: each sent as null, back to its default (any name: a stale one too). */
export function resetsOf(pairs: string[]): Record<string, null> {
  const names: Record<string, null> = {};
  for (const name of pairs) {
    if (name.includes("=")) throw new UsageError(`${inline(name)}: with --reset, give only the names of the settings to put back to their defaults`);
    Object.defineProperty(names, name, { value: null, enumerable: true, writable: true, configurable: true });
  }
  return names;
}

/** A plugin's settings as `house plugin settings` shows them: each one's value, then what it takes and its default. */
export function settingsLines(view: Pick<PluginSettingsView, "plugin" | "fields" | "values" | "problem" | "written">): string[] {
  if (view.fields.length === 0) return [`plugin ${inline(view.plugin.label)} has no settings`];
  return [
    ...view.fields.flatMap((field) => [
      // As written where it is (a wrong one too, to fix), else its default.
      `${field.name} = ${inline(valueWords(own(view.written, field.name) ?? own(view.values, field.name)))}`,
      `  ${inline(field.label)}: ${inline(field.hint)}${field.default === undefined ? "" : `; ${inline(valueWords(field.default))} if not set`}${field.required ? "; required" : ""}`,
      ...(field.description ? [`  ${inline(field.description)}`] : []),
    ]),
    ...(view.problem ? [`household.yaml has one wrong: ${inline(view.problem)}; fix it with \`house plugin set ${view.plugin.id} <name>=<value>\`, or put it back with --reset`] : []),
  ];
}

/** What `house channel add` gives for a channel of a plugin's kind. */
export interface PluginChannelValues { kind: string; chat: string; pets?: string[]; default?: string; name?: string; note?: string; setting?: string[] }

/** The kind's secret fields' values, in the order asked: hidden at a terminal, else one per line from stdin. */
async function secretsAsked(fields: { key: string; label: string }[]): Promise<Record<string, string>> {
  if (fields.length === 0) return {};
  if (process.stdin.isTTY) {
    const out: Record<string, string> = {};
    for (const field of fields) out[field.key] = await hiddenLine(`${field.label} (hidden): `);
    return out;
  }
  const lines = (await Bun.stdin.text()).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < fields.length) throw new UsageError(`pipe in ${fields.map((field) => field.label).join(", then ")}, one per line`);
  return Object.fromEntries(fields.map((field, index) => [field.key, lines[index]!]));
}

/**
 * `house channel add` for a kind a plugin brings: only the running Household knows it, so the channel goes through its
 * API (its plugin's checks run there; a plugin that is off or failed is said so). Its fields come as
 * `--setting <field>=<value>`, but never a secret one (the shell's history and the process list keep a command line):
 * those are asked for hidden, or piped in one per line, as a core kind's token is. Resolves to what is said.
 */
export async function addPluginChannel(paths: Paths, house: string, values: PluginChannelValues, deps: { api: <T>(method: "GET" | "POST", path: string, body?: unknown) => Promise<T>; secrets: (fields: { key: string; label: string }[]) => Promise<Record<string, string>> } = { api: (method, path, body) => api(paths, method, path, body), secrets: secretsAsked }): Promise<string> {
  const me = await deps.api<{ channelKinds: { kind: string; label: string; callerOwner?: string; chat: { key: string; label: string; secret?: true }; fields: { key: string; label: string; secret?: true }[] }[] }>("GET", "/api/me");
  const spec = me.channelKinds.find((each) => each.kind === values.kind);
  // Not known now (its plugin off or failed, or no such kind): which of its fields are secret is not known either, so
  // nothing given is taken; said before any of it is read.
  if (!spec) throw new HouseholdError(`channel kind ${inline(values.kind)} is not one Household knows now: if a plugin brings it, turn the plugin on first (\`house plugin ls\`), then add the channel; give no field on the command line before that`);
  // One whose callers may be owners (an HTTP endpoint: whoever holds its token) is added with that choice made, by
  // its own commands; said before any secret is asked.
  if (spec.callerOwner !== undefined) throw new UsageError(`a channel of kind ${inline(values.kind)} (${spec.label}) has its own commands, which ask whom its callers speak as: house endpoint add`);
  const secret = [...(spec?.fields ?? []), ...(spec?.chat.secret ? [spec.chat] : [])].filter((field) => field.secret);
  const fields: Record<string, string> = {};
  for (const pair of values.setting ?? []) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new UsageError("a channel field is --setting <field>=<value>");
    const key = pair.slice(0, at);
    const field = secret.find((each) => each.key === key);
    if (field) throw new UsageError(`${inline(field.label)} is a secret: it never goes on the command line, where the shell's history and the process list keep it: leave it out, and paste it when asked (hidden) or pipe it in`);
    fields[key] = pair.slice(at + 1);
  }
  const given = await deps.secrets(secret.map(({ key, label }) => ({ key, label })));
  await deps.api("POST", `/api/houses/${encodeURIComponent(house)}/channels`, {
    ...fields, ...given, kind: values.kind, chat: values.chat.trim(), ...(values.pets ? { pets: values.pets } : {}), ...(values.default ? { default: values.default } : {}),
    ...(values.name ? { name: values.name } : {}), ...(values.note?.trim() ? { note: values.note.trim() } : {}),
  });
  return `workspace '${house}' is in chat ${values.chat} (bots: ${values.pets?.join(", ") || "none yet"})`;
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runPlugins(paths: Paths, config: Pick<ConfigStore, "setPlugin">, command: string | undefined, args: string[], values: { json?: boolean; yes?: boolean; override?: boolean; "finish-without-archive"?: boolean; reset?: boolean }, confirm: (question: string) => Promise<boolean> = askYes, request: <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) => Promise<T> = (method, path, body) => api(paths, method, path, body),
  /** How a change of the config goes (the daemon's lock first, then the running Household or here: app/config-writes.ts). */
  edit?: <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>): Promise<boolean> {
  if (command !== "plugin") return false;
  const [verb, id, ...rest] = args;
  if (verb !== "set" && values.reset) throw new UsageError("--reset is for house plugin set");
  if (verb === "ls" && id === undefined) {
    const view = await api<PluginsView>(paths, "GET", "/api/plugins");
    if (values.json) { sayJson(view); return true; }
    if (view.plugins.length === 0) say("no plugins: `house plugin add <folder>` adds a local one");
    for (const plugin of view.plugins) for (const line of pluginLines(plugin)) say(line);
    if (view.unknownLocal) say(`local plugins: ${view.unknownLocal}`);
    const python = pythonLine(view.python);
    if (python) say(python);
    return true;
  }
  if (verb === "add" && id && rest.length === 0) {
    const folder = resolve(id);
    const added = await request<PluginAddView>("POST", "/api/plugins", { folder, ...(values.override ? { override: true } : {}) });
    if (!("preview" in added)) throw new HouseholdError("the daemon did not show the plugin");
    const { preview } = added;
    // A replacement shown by an older Household (no variables compared): it would install it on its own older terms.
    if (preview.replaces && !Array.isArray((preview.replaces as { newEnvNames?: unknown }).newEnvNames)) {
      throw new HouseholdError("the running Household is older than this `house` command and replaces plugins on older terms: restart Household on this version (`house service restart`), or use the `house` command of its version");
    }
    say(`${inline(preview.manifest.label)} (${preview.manifest.id} ${preview.manifest.version}): ${inline(preview.manifest.description)}`);
    say(`made for Household ${inline(preview.manifest.engines)}`);
    say(preview.grants.length ? "it may:" : "it asks for nothing beyond running in Household");
    for (const grant of preview.grants) say(`  ${grant.words} (${grant.grant})`);
    if (preview.replaces) {
      say(`it replaces the local plugin of its id: ${preview.replaces.version} → ${preview.manifest.version}; ${preview.replaces.digest === preview.digest ? "the same code" : "new code"}`);
      const added = preview.grants.map((grant) => grant.grant).filter((grant) => !preview.replaces!.grants.includes(grant));
      if (added.length) say(`  new grants: ${added.join(", ")}`);
      if (preview.replaces.newHosts.length) say(`  new hosts: ${preview.replaces.newHosts.join(", ")}`);
      if (preview.replaces.newEnvNames.length) say(`  new variables it sets in bots: ${preview.replaces.newEnvNames.join(", ")}`);
    }
    if (preview.inherits) {
      // Its own approved code back: it goes on with what it had; other code takes it over.
      say(preview.restores ? "it goes on with:" : "it takes over:");
      if (preview.inherits.settings.length) say(`  its settings in household.yaml: ${preview.inherits.settings.map(inline).join(", ")}`);
      if (preview.inherits.data) say(`  what Household keeps for it (${inline(preview.inherits.data)}): it reads it and may change it`);
      for (const each of preview.inherits.ownerPlatforms) say(`  ${each.owners} owner${each.owners === 1 ? "" : "s"} on ${inline(each.platform)}: who they are is its to say`);
    }
    if (preview.restores) say("its approved code is put back where it is missing; it is turned on, so it starts at the next reload");
    for (const warning of preview.warnings) say(`warning: ${warning}`);
    say(`digest: ${preview.digest}`);
    if (!values.yes && !(await confirm(preview.restores ? "Put it back (it starts at the next reload)? [y/N] " : "Add it (it starts off)? [y/N] "))) throw new HouseholdError("not added (add --yes to add without being asked)");
    const answer = await request<PluginAddView>("POST", "/api/plugins", { nonce: preview.nonce, confirm: preview.digest, ...(preview.restores ? { restore: true } : {}) });
    if (!("installed" in answer)) throw new HouseholdError("the daemon did not install the plugin");
    const { installed, plugin } = answer;
    if (!installed.restored) {
      say(`plugin ${installed.id} ${installed.version} added, off: \`house plugin enable ${installed.id}\` turns it on`);
      return true;
    }
    // Its approved code back while it is turned on: it starts at the next reload, or now by the owner's own enable.
    const running = plugin?.state === "active" || plugin?.state === "degraded";
    say(running
      ? `plugin ${installed.id} ${installed.version} added: its approved code is back, and it is on`
      : `plugin ${installed.id} ${installed.version} added: its approved code is back; it is turned on, so it starts at the next reload: \`house plugin enable ${installed.id}\` starts it now`);
    return true;
  }
  if (verb === "disable" && id && rest.length === 0) {
    if (!edit) throw new Error("house plugin disable changes the config: it needs how (edit)");
    const { via, value } = await edit({
      // The running Household's own route (it turns the plugin off, or says why not).
      daemon: async (send) => (await send({ method: "POST", path: `${pluginPath(id)}/disable`, expects: "plugin-off", of: id })) as unknown as PluginToggleView,
      // Household is stopped (maybe this plugin keeps it from starting): the config itself, under the daemon's lock. Not
      // for a bundled plugin an older Household's local copy of its id keeps from starting, as the daemon refuses it.
      here: async (store) => {
        const blocked = legacyBlocks(paths.database, bundledPlugins(), bundledManifest).get(id);
        if (blocked) throw new HouseholdError(blocked);
        await store.setPlugin(id, { enabled: false });
        return undefined;
      },
    });
    if (via === "here" || !value) {
      say(`Household is not running: household.yaml now says plugins.${id}.enabled: false, so the plugin stays off when Household starts`);
      return true;
    }
    // Turning off (what it had under way finishing, a renewal among it, or its reload queued): said as it is, once (M2).
    if (value.done.startsWith("turning off")) {
      say(`plugin ${inline(value.plugin.label)}: ${inline(value.done)}; \`house plugin ls\` shows when it is off`);
      return true;
    }
    const now = value.plugin.state === "active" ? "on" : value.plugin.state === "disabled" ? "off" : `${value.plugin.state}: ${value.plugin.reason ?? "see the log"}`;
    say(`plugin ${inline(value.plugin.label)}: ${value.done}; now ${now}${value.applying ? " (still applying: house status shows when it is done)" : ""}`);
    return true;
  }
  if (verb === "enable" && id && rest.length === 0) {
    const answer = await api<PluginToggleView>(paths, "POST", `${pluginPath(id)}/${verb}`);
    const now = answer.plugin.state === "active" ? "on" : answer.plugin.state === "disabled" ? "off" : answer.plugin.state === "disabling" ? (answer.plugin.reason ?? "turning off") : `${answer.plugin.state}: ${answer.plugin.reason ?? "see the log"}`;
    say(`plugin ${inline(answer.plugin.label)}: ${answer.done}; now ${now}${answer.applying ? " (still applying: house status shows when it is done)" : ""}`);
    return true;
  }
  if (verb === "settings" && id && rest.length === 0) {
    const view = await request<PluginSettingsView>("GET", `${pluginPath(id)}/settings`);
    if (values.json) { sayJson(view); return true; }
    for (const line of settingsLines(view)) say(line);
    return true;
  }
  if (verb === "set" && id && rest.length > 0) {
    // Checked here first, with the schema the daemon checks with again: a wrong value is refused before anything is sent.
    const view = await request<PluginSettingsView>("GET", `${pluginPath(id)}/settings`);
    if (view.fields.length === 0 && !values.reset) throw new HouseholdError(`plugin ${inline(view.plugin.label)} has no settings`);
    const settings = values.reset ? resetsOf(rest) : settingsOf(view.plugin.label, id, view.fields, rest);
    const answer = await request<PluginSettingsView>("PUT", `${pluginPath(id)}/settings`, { settings, merge: true });
    const now = answer.fields.map((field) => `${field.name}=${inline(valueWords(own(answer.values, field.name)))}`).join(", ");
    say(`plugin ${inline(answer.plugin.label)}: ${now ? `settings now ${now}` : "no settings left"}${answer.applying ? " (still applying: house status shows when it is done)" : ""}`);
    for (const name of answer.dropped ?? []) say(`dropped ${inline(JSON.stringify(name))}: this version of the plugin doesn't have it (a newer one may have written it)`);
    return true;
  }
  if (verb === "pending" && id && rest.length === 0) {
    const view = await request<PluginPendingView>("GET", `${pluginPath(id)}/pending`);
    if (values.json && !values["finish-without-archive"]) { sayJson(view); return true; }
    const label = inline(view.plugin.label);
    // Its connector kinds' connections of removed workspaces, forgotten through it once it runs (p4-design.md §3.2).
    const forgets = view.connectors ?? [];
    if (forgets.length) {
      say(`plugin ${label} still has to forget ${forgets.length === 1 ? "a connection" : `${forgets.length} connections`} of removed workspaces: ${view.plugin.state === "active" || view.plugin.state === "degraded" ? "tried again at each reload" : "forgotten when it is next on"}`);
      for (const row of forgets) say(connectorPendingLine(row));
    }
    if (view.pending.length === 0) {
      if (!forgets.length) say(`plugin ${label}: no deleted bot's data waiting`);
      // Only accounts to forget: nothing is deleted without an archive; they need the plugin itself.
      else if (values["finish-without-archive"]) say(`nothing done: no deleted bot's data waits; the connections above are forgotten through plugin ${label} itself once it runs (house plugin enable ${id})`);
      return true;
    }
    say(`plugin ${label} still keeps data of ${view.pending.length === 1 ? "a deleted bot" : `${view.pending.length} deleted bots`}: ${view.plugin.state === "active" || view.plugin.state === "degraded" ? "tried again at each reload" : "finished when it is next on"}`);
    for (const row of view.pending) say(pendingLine(row));
    if (!values["finish-without-archive"]) {
      if (view.plugin.pendingUnclearable) say(`it gives no way to clear a bot's data: turned off, \`house plugin pending ${id} --finish-without-archive\` forgets these deletions, and what it kept stays in its tables`);
      else if (view.plugin.pendingFailing) say(`finishing it keeps failing: if its archive is what fails, \`house plugin pending ${id} --finish-without-archive\` deletes that data without it`);
      return true;
    }
    // Only the rows shown here, not decided yet: one added after this list was read stays as it is.
    const unclearable = view.plugin.pendingUnclearable === true;
    if (unclearable && (view.plugin.state === "active" || view.plugin.state === "degraded")) throw new HouseholdError(`plugin ${label} gives no way to clear a bot's data: turn it off first (\`house plugin disable ${id}\`); finishing then forgets these deletions`);
    const chosen = view.pending.filter((row) => unclearable || !row.withoutArchive);
    if (chosen.length === 0) { say(`plugin ${label}: each of them is already to be deleted without its archive`); return true; }
    const bots = chosen.map((row) => `${inline(row.house)}/${inline(row.pet)}`).join(", ");
    const question = unclearable
      ? `${label} gives no way to clear a bot's data. Forget the pending deletions of ${bots}? What it kept of them is NOT deleted: it stays in its tables, and a new bot of the same name may see it once the plugin is on again. [y/N] `
      : `Delete what ${label} kept of ${bots} without archiving it? It is gone for good. [y/N] `;
    if (!values.yes && !(await confirm(question))) throw new HouseholdError("nothing changed (add --yes to finish it without being asked)");
    const done = await request<PluginFinishView>("POST", `${pluginPath(id)}/pending/finish`, { withoutArchive: true, rows: chosen.map((row) => row.id) });
    if (values.json) { sayJson(done); return true; }
    const left = done.pending.filter((row) => chosen.some((each) => each.id === row.id)).length;
    if (done.forgotten) { say(`plugin ${inline(done.plugin.label)}: the pending deletions of ${bots} are forgotten; what it kept of them stays in its tables`); return true; }
    say(`plugin ${inline(done.plugin.label)}: recorded for ${bots}; ${left === 0 ? "their data is cleared, without the archive" : `cleared without the archive when the plugin is next on`}${done.applying ? " (still applying: house status shows when it is done)" : ""}`);
    return true;
  }
  if (verb === "remove" && id && rest.length === 0) {
    await api(paths, "DELETE", pluginPath(id));
    say(`plugin ${id}: its code removed; its data stays`);
    return true;
  }
  throw noSuchForm("plugin", args, PLUGIN_USAGE);
}
