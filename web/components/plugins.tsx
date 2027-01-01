import { useCallback, useEffect, useRef, useState } from "react";
import { dayWords } from "../../src/core/when";
import { Bot, CalendarClock, ChevronDown, Inbox, KeyRound, MessageCircle, Plug, Puzzle, Search, Wrench, type LucideIcon } from "lucide-react";
import { api, ApiError, type ConnectorPendingView, type WorkspaceAccountsView, type PluginSettingsView, type PluginToggleView, type PluginView } from "../api";
import { checkSettings, issueWords, settingFromText, type SettingField } from "../../src/core/plugin-settings";
import { outboundWords, processWords, pythonLine, RESTART_WORDS } from "../../src/core/plugin";
import { accountsLine, outcomeLines } from "../../src/core/secret-sources";
import { pluginPath } from "../router";
import { PAGE_CLOCK, type PollClock } from "./chat-poll";
import { useDialog, type DialogSpec } from "./dialog";
import { Fold, SelectField, Switch, TextField } from "./fields";
import { Page, Section } from "./layout";
import { Link } from "./link";

/** A setting's value as its form field holds it: text for text, a choice and a whole number; on or off for a switch. */
export type SettingDraft = Record<string, string | boolean>;

/** The value `values` has of its own for `name` (never one every object inherits, like `constructor`). */
const own = (values: Record<string, unknown>, name: string) => (Object.hasOwn(values, name) ? values[name] : undefined);

/**
 * The form's fields filled from what household.yaml has written (`written`), never from defaults: a text, choice or
 * number field not written is empty, its default shown as its placeholder; a switch not written shows its default.
 */
export function settingsDraft(fields: readonly SettingField[], written: Record<string, unknown>): SettingDraft {
  return Object.fromEntries(fields.map((field) => {
    const value = own(written, field.name);
    if (field.type === "boolean") return [field.name, typeof value === "boolean" ? value : field.default === true];
    return [field.name, value === undefined || value === null ? "" : typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value)];
  }));
}

/**
 * The form as the API takes it, a change merged into what household.yaml has (so a change made meanwhile, by `house
 * plugin set` say, stays): only a field the owner changed is sent, switches too, so saving writes no default nobody
 * chose. A field emptied goes back to its default (null); a value that does not read as its type is left as typed, for
 * the check to refuse. Checked with the schema the daemon checks with (core/plugin-settings.ts), on the settings as
 * they will be. Resolves to the change, or the first thing wrong: the field it is about, in its own words.
 */
export function settingsFromDraft(fields: readonly SettingField[], draft: SettingDraft, start: { written: Record<string, unknown>; draft: SettingDraft }): { settings: Record<string, string | number | boolean | null> } | { field?: string; error: string } {
  const settings: Record<string, string | number | boolean | null> = {};
  for (const field of fields) {
    const value = own(draft, field.name) as string | boolean | undefined;
    if (value === own(start.draft, field.name)) continue;
    if (typeof value === "boolean") settings[field.name] = value;
    else if (value === undefined || value === "") settings[field.name] = null;
    else settings[field.name] = field.type === "string" ? value : settingFromText(field, value);
  }
  // As they will be: what is written (the settings it has), the change over it.
  const after = new Map(fields.filter((field) => Object.hasOwn(start.written, field.name)).map((field) => [field.name, start.written[field.name]]));
  for (const [name, value] of Object.entries(settings)) {
    if (value === null) after.delete(name);
    else after.set(name, value);
  }
  const checked = checkSettings(fields, Object.fromEntries(after));
  if ("issue" in checked) return { ...(checked.issue.field === undefined ? {} : { field: checked.issue.field }), error: issueWords(fields, checked.issue) };
  return { settings };
}

/**
 * What the form says of the settings household.yaml has when they are not ones the plugin takes: a setting it doesn't
 * have (dropped when saved), or one missing or wrong (fixed below).
 */
export function settingsProblemWords(problem: string): string {
  if (problem.startsWith("it has no setting")) return `household.yaml has a setting it does not take: ${problem}. Fix it below; a setting this version of the plugin doesn't have is dropped when you save.`;
  return `Its settings need a fix before it can run: ${problem}. Fix it below and save.`;
}

/** What saving came to, in the owner's words: the names dropped (ones this version of the plugin doesn't have) said. */
export function savedWords(label: string, answer: Pick<PluginSettingsView, "dropped" | "applying">): string {
  const dropped = answer.dropped?.length ? `; dropped ${answer.dropped.join(", ")}: this version of the plugin doesn't have ${answer.dropped.length === 1 ? "it" : "them"}` : "";
  return `${label}: settings saved${dropped}${answer.applying ? " (still applying)" : ""}`;
}

/** What a setting takes, as its field's hint: its description, then its kind of value and its default. */
function settingHint(field: SettingField): string {
  const kind = `${field.hint.charAt(0).toUpperCase()}${field.hint.slice(1)}`;
  const fallback = field.default === undefined || field.default === "" ? "" : `; ${String(field.default)} if left empty`;
  // Its description a sentence of its own, ended, so the kind of value never runs on from it.
  const description = field.description && !/[.!?…:]$/.test(field.description.trim()) ? `${field.description.trim()}.` : field.description;
  return [description, `${kind}${field.type === "boolean" || field.options ? "" : fallback}.`].filter(Boolean).join(" ");
}

/** The fields of a plugin's settings, drawn from what each declares; the one a refusal is about says so under it. */
export function SettingsFields({ fields, draft, error, onChange }: { fields: readonly SettingField[]; draft: SettingDraft; error?: { field?: string; error: string }; onChange: (name: string, value: string | boolean) => void }) {
  const errorOf = (field: SettingField) => (error?.field === field.name ? error.error : undefined);
  return (
    <>
      {fields.map((field) => {
        const value = own(draft, field.name);
        if (field.type === "boolean") {
          return (
            <div key={field.name} className="stack gap-1">
              <Switch label={field.label} on={value === true} onChange={(on) => onChange(field.name, on)} />
              {field.description && <p className="hint">{field.description}</p>}
              {errorOf(field) && <p className="error">{errorOf(field)}</p>}
            </div>
          );
        }
        if (field.options) {
          return <SelectField key={field.name} label={field.label} hint={settingHint(field)} error={errorOf(field)} value={String(value ?? "")} onChange={(next) => onChange(field.name, next)} options={[{ value: "", label: field.default === undefined ? "Not set" : `Default (${String(field.default)})` }, ...field.options.map((option) => ({ value: option, label: option }))]} />;
        }
        return <TextField key={field.name} label={field.label} hint={settingHint(field)} error={errorOf(field)} value={String(value ?? "")} onChange={(next) => onChange(field.name, next)} {...(field.type === "integer" ? { inputMode: "numeric" as const } : {})} {...(field.default === undefined ? {} : { placeholder: String(field.default) })} />;
      })}
    </>
  );
}

/**
 * One plugin's settings as a form drawn from what it declares: text, a choice, a whole number, a switch. A bad value
 * is refused under its field in the field's own words, before it is sent (and by the daemon, which checks again).
 * Saving writes household.yaml in place, its comments kept; the plugin is told on the reload that follows.
 */
export function PluginSettingsForm({ view, onSaved, notify }: { view: Pick<PluginSettingsView, "plugin" | "fields" | "values" | "problem" | "written">; onSaved: (view: PluginSettingsView) => void; notify: (text: string, warning?: boolean) => void }) {
  const [start] = useState(() => ({ written: view.written, draft: settingsDraft(view.fields, view.written) }));
  const [draft, setDraft] = useState<SettingDraft>(start.draft);
  const [error, setError] = useState<{ field?: string; error: string }>();
  const [saving, setSaving] = useState(false);
  const set = (name: string, value: string | boolean) => { setDraft((before) => ({ ...before, [name]: value })); setError(undefined); };
  const save = async () => {
    const read = settingsFromDraft(view.fields, draft, start);
    if ("error" in read) { setError(read); return; }
    setSaving(true);
    try {
      const answer = await api.setPluginSettings(view.plugin.id, read.settings);
      notify(savedWords(view.plugin.label, answer));
      onSaved(answer);
    } catch (e) {
      const field = e instanceof ApiError ? (e.data as { field?: unknown } | undefined)?.field : undefined;
      setError({ ...(typeof field === "string" ? { field } : {}), error: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="stack gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {view.problem && <p className="error">{settingsProblemWords(view.problem)}</p>}
      <SettingsFields fields={view.fields} draft={draft} error={error} onChange={set} />
      {error && error.field === undefined && <p className="error" role="alert">{error.error}</p>}
      <div><button type="submit" className="btn small" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button></div>
    </form>
  );
}

/**
 * The connections of removed workspaces a plugin's connector kinds still have to forget (`connector_pending`), as
 * `house plugin pending` lists them: forgotten through the plugin once it runs.
 */
export function ConnectorForgets({ rows, on }: { rows: readonly ConnectorPendingView[]; on: boolean }) {
  if (rows.length === 0) return null;
  return (
    <div className="stack gap-1">
      <p>It still has to forget {rows.length === 1 ? "a connection" : `${rows.length} connections`} of removed workspaces, {on ? "tried again at each reload" : "forgotten when it is next on"}:</p>
      <ul className="muted">{rows.map((row) => <li key={`${row.kind}/${row.house}/${row.connection}`}>{row.house}: {row.kind} connection {row.connection} (workspace removed {dayWords(row.since)})</li>)}</ul>
    </div>
  );
}

/** A connector plugin's connections still to forget, read from what it still has to finish (`GET /api/plugins/:id/pending`). */
function PluginConnectorForgets({ plugin }: { plugin: PluginView }) {
  const [rows, setRows] = useState<ConnectorPendingView[]>([]);
  useEffect(() => {
    let live = true;
    api.pluginPending(plugin.id).then((answer) => { if (live) setRows(answer.connectors ?? []); }, () => { if (live) setRows([]); });
    return () => { live = false; };
  }, [plugin.id, plugin.state]);
  return <ConnectorForgets rows={rows} on={plugin.state === "active" || plugin.state === "degraded"} />;
}

/** A plugin's settings on its page: loaded when the page is shown. */
function PluginSettings({ plugin, notify, reload }: { plugin: PluginView; notify: (text: string, warning?: boolean) => void; /** Reads the plugins again: a save may have brought a failed one up. */ reload?: () => Promise<void> }) {
  const [view, setView] = useState<PluginSettingsView>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.pluginSettings(plugin.id).then((answer) => { if (live) { setView(answer); setError(""); } }, (e: unknown) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [plugin.id]);
  return (
    <Section title="Settings" width="narrow">
      {error && <p className="error">{error}</p>}
      {view && <PluginSettingsForm key={JSON.stringify(view.written)} view={view} onSaved={(saved) => { setView(saved); if (reload) afterSave(reload); }} notify={notify} />}
    </Section>
  );
}

/** How long after a settings save the plugins are read once more: the reload it asked for may take a moment. */
export const AFTER_SAVE_MS = 2000;

/**
 * After a settings save: the plugins read again now and once more a moment later (its reload may still be under way),
 * so a plugin the save brought up no longer shows Failed and Try again.
 */
export function afterSave(reload: () => Promise<void>, later: (run: () => void, ms: number) => unknown = (run, ms) => setTimeout(run, ms)): void {
  void reload().catch(() => {});
  later(() => void reload().catch(() => {}), AFTER_SAVE_MS);
}

/** How often the Plugins pages read the plugins again while one is turning off or finishing, and otherwise. */
export const TURNING_OFF_REFRESH_MS = 3000;
export const PLUGINS_EVERY_MS = 10_000;
/** How long one read of the plugins may take before it is given up (and a read waiting behind it goes ahead). */
export const READ_TIMEOUT_MS = 8000;
/** The waits after one failed read, then after two or more in a row: never the fast pace while reads fail. */
export const FAILED_BACKOFF_MS = [10_000, 30_000] as const;

/** A plugin on its way somewhere (turning off, or finishing what it had under way): read again soon. */
export const inTransit = (plugin: PluginView) => plugin.state === "disabling" || plugin.finishing === true;

/** What can be listened to for a page's focus and visibility: the window and the document, real in the page, fake in a test. */
interface Listenable {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/**
 * Keeps the plugins shown current, since the CLI or another tab may turn one on or off meanwhile: `read` now, then
 * every PLUGINS_EVERY_MS while the tab is visible (every TURNING_OFF_REFRESH_MS while `fast` says one is in transit;
 * FAILED_BACKOFF_MS after failed reads), and at once when the window gets the focus or the tab is shown again. One
 * read at a time, each given up after READ_TIMEOUT_MS (its signal aborted), so a stalled one never holds back the one
 * asked for after it; `now` reads (after the one under way) and resolves when it has; `stop` ends it, the read under
 * way aborted and its listeners removed.
 */
export function followPlugins(read: (signal: AbortSignal) => Promise<void>, fast: () => boolean, env: { clock: PollClock; window: Listenable; document: Listenable & { visibilityState: string } }): { now(): Promise<void>; stop(): void } {
  const { clock } = env;
  let timer: unknown, reading: Promise<void> | undefined, next: Promise<void> | undefined, aborting: AbortController | undefined, stopped = false, failures = 0;
  const visible = () => env.document.visibilityState === "visible";
  const clear = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const wait = () => (failures > 0 ? FAILED_BACKOFF_MS[Math.min(failures, FAILED_BACKOFF_MS.length) - 1]! : fast() ? TURNING_OFF_REFRESH_MS : PLUGINS_EVERY_MS);
  const schedule = () => {
    clear();
    if (!stopped) timer = clock.setTimeout(() => { timer = undefined; if (visible()) void run(); else schedule(); }, wait());
  };
  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (reading) return (next ??= reading.then(() => { next = undefined; return run(); }));
    clear();
    const controller = new AbortController();
    aborting = controller;
    const deadline = clock.setTimeout(() => controller.abort(new Error(`reading the plugins took more than ${READ_TIMEOUT_MS / 1000} s`)), READ_TIMEOUT_MS);
    // Given up when aborted even if `read` does not heed its signal.
    const abandoned = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    reading = Promise.race([read(controller.signal), abandoned])
      .then(() => { failures = 0; }, () => { failures++; })
      .finally(() => { clock.clearTimeout(deadline); aborting = undefined; reading = undefined; if (!next) schedule(); });
    return reading;
  };
  const back = () => { if (visible()) void run(); };
  env.window.addEventListener("focus", back);
  env.document.addEventListener("visibilitychange", back);
  void run();
  return {
    now: run,
    stop: () => { stopped = true; clear(); aborting?.abort(new Error("the page was left")); env.window.removeEventListener("focus", back); env.document.removeEventListener("visibilitychange", back); },
  };
}

/** The page's own window and document, for `followPlugins`. */
const PAGE_ENV = () => ({ clock: PAGE_CLOCK, window, document });

/** What a plugin mainly is, as the list groups it: by what it provides, then by what it may do. */
export type PluginKind = "harness" | "sign-in" | "messenger" | "connector" | "inbox" | "tools" | "other";

/** Each kind in the owner's words (one of it, and the filter's), and its mark when the plugin has none of its own. */
export const KIND_WORDS: Readonly<Record<PluginKind, { one: string; many: string; icon: LucideIcon }>> = {
  harness: { one: "Harness", many: "Harnesses", icon: Bot },
  "sign-in": { one: "Sign-in", many: "Sign-ins", icon: KeyRound },
  messenger: { one: "Messenger", many: "Messengers", icon: MessageCircle },
  connector: { one: "Connector", many: "Connectors", icon: Plug },
  inbox: { one: "Inbox", many: "Inboxes", icon: Inbox },
  tools: { one: "Bot tools", many: "Bot tools", icon: Wrench },
  other: { one: "Other", many: "Other", icon: Puzzle },
};
const KIND_ORDER = Object.keys(KIND_WORDS) as PluginKind[];

export function pluginKind(plugin: Pick<PluginView, "grants" | "provides">): PluginKind {
  const grants = new Set(plugin.grants.map((grant) => grant.grant));
  const provides = (what: string) => plugin.provides.some((name) => name.startsWith(`${what} `));
  if (grants.has("harness") || provides("harness")) return "harness";
  if (grants.has("credential-source")) return "sign-in";
  if (grants.has("messenger") || provides("kind") || provides("platform")) return "messenger";
  if (grants.has("connector") || provides("connector")) return "connector";
  if (grants.has("inbox-delivery") || grants.has("inbox-source")) return "inbox";
  if (grants.has("bot-tools") || grants.has("bot-turns") || grants.has("bot-context") || grants.has("guest-skills")) return "tools";
  return "other";
}

/** A plugin's mark: its kind's, a bot's schedule its own. */
function PluginIcon({ plugin }: { plugin: PluginView }) {
  const Icon = plugin.grants.some((grant) => grant.grant === "bot-turns") ? CalendarClock : KIND_WORDS[pluginKind(plugin)].icon;
  return <span className="plugin-icon" aria-hidden><Icon size={16} strokeWidth={1.75} /></span>;
}

/** Where a plugin comes from, in a word. */
export const sourceWords = (plugin: Pick<PluginView, "source" | "override">) => (plugin.source === "bundled" ? "Built in" : plugin.override ? "Local, replaces the built-in one" : "Local");

/** A plugin's state when it says more than its switch: a short label, its dot's tone, and the whole of why. */
export interface PluginStatus {
  label: string;
  tone: "busy" | "wait" | "danger";
  /** Why, in full (the reason the daemon gives). */
  detail?: string;
  /** On its way somewhere: shown with its why on the card too. */
  transient?: true;
}

export function pluginStatus(plugin: PluginView): PluginStatus | undefined {
  const reason = plugin.reason;
  if (plugin.state === "disabling") {
    const why = reason?.startsWith("turning off: ") ? reason.slice("turning off: ".length) : undefined;
    return { label: "Turning off", tone: "busy", transient: true, ...(why ? { detail: why } : {}) };
  }
  if (plugin.state === "disabled") return plugin.enabled ? { label: plugin.startsIn ? `Turning on in ${plugin.startsIn} s` : "Turning on", tone: "busy", transient: true } : undefined;
  if (plugin.state === "degraded") return { label: "Degraded", tone: "busy", detail: reason ?? "see the log" };
  if (plugin.state === "failed") return reason === RESTART_WORDS ? { label: "Needs restart", tone: "wait", detail: reason } : { label: "Failed", tone: "danger", detail: reason ?? "see the log" };
  return undefined;
}

/** A status as a dot and its label; on the card a transient one carries its why too, cut to the room there is. */
function StatusLine({ status, card }: { status: PluginStatus; card?: boolean }) {
  const text = card && status.transient && status.detail ? `${status.label}: ${status.detail}` : status.label;
  return (
    <span className="plugin-status" title={status.detail}>
      <span className={`dot ${status.tone}`} />
      <span className="ellipsis">{text}</span>
    </span>
  );
}

const sentence = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

/**
 * What a plugin can do, in short plain lines for its owner (from what its manifest declares, the words `house plugin
 * ls` uses said simpler): where it reaches, what it gives bots. Variable names, images and paths are left to its
 * technical details.
 */
export function capabilityLines(plugin: Pick<PluginView, "grants" | "grantNames">): string[] {
  const names = plugin.grantNames ?? {};
  const lines: string[] = [];
  for (const { grant, words } of plugin.grants) {
    if (grant === "harness" && names.harnesses?.length) {
      for (const harness of names.harnesses) {
        const only = harness.accountConnectors?.hosts ?? [];
        const always = harness.wire.filter((host) => !only.includes(host));
        lines.push(`Runs bots in VMs, as the ${harness.name} harness`);
        if (always.length) lines.push(`Can reach: ${always.join(", ")}`);
        if (only.length) lines.push(`Can reach ${only.join(", ")} only for bots whose owner turns on the account's connectors (never a scout)`);
      }
    } else if (grant === "credential-source" && names.sourceHosts?.length) {
      lines.push(`Provides sign-in values for bots' requests to: ${names.sourceHosts.join(", ")}`);
      for (const vm of names.utilities ?? []) lines.push(`Signs in from throwaway VMs that reach: ${vm.hosts.join(", ")}`);
    } else if (grant === "outbound" && names.outbound?.length) {
      lines.push(`Can reach: ${names.outbound.join(", ")}`);
    } else if (grant === "connector" && names.connectors?.length) {
      lines.push(`Connects accounts bots can use: ${names.connectors.join(", ")}`);
      if (names.browserHosts?.length) lines.push(`Sends you to sign in on: ${names.browserHosts.join(", ")}`);
      if (names.pasteRedirects?.length) lines.push(`Takes a pasted address from: ${names.pasteRedirects.join(", ")}`);
    } else if (grant === "process" && names.processes?.length) {
      lines.push("Runs programs as you, with your files");
    } else {
      // Without names to say it more simply: the daemon's own words, as `house plugin ls` says them.
      lines.push(sentence(words));
    }
  }
  return [...new Set(lines)];
}

/** A plugin's technical details: what an owner rarely needs, as `house plugin ls` says it, by name. */
export function technicalRows(plugin: PluginView): { label: string; value: string; mono?: true }[] {
  const names = plugin.grantNames ?? {};
  return [
    { label: "Id", value: plugin.id, mono: true },
    { label: "Version", value: plugin.version || "unknown" },
    { label: "Source", value: sourceWords(plugin) },
    ...(plugin.provides.length ? [{ label: "Provides", value: plugin.provides.join(", "), mono: true as const }] : []),
    ...(names.harnesses ?? []).flatMap((harness) => [
      { label: `${harness.name}: image`, value: harness.image, mono: true as const },
      ...(harness.envNames?.length ? [{ label: `${harness.name}: variables it sets`, value: harness.envNames.join(", "), mono: true as const }] : []),
      ...(harness.files?.length ? [{ label: `${harness.name}: files it keeps`, value: harness.files.join(", ") }] : []),
      ...(harness.accountConnectors ? [{ label: `${harness.name}: connectors setting`, value: harness.accountConnectors.setting, mono: true as const }] : []),
    ]),
    ...(names.utilities ?? []).map((vm) => ({ label: "Sign-in VM image", value: vm.image, mono: true as const })),
    ...(names.processes?.length ? [{ label: "Programs", value: names.processes.join(", "), mono: true as const }] : []),
    ...(plugin.ports.length ? [{ label: plugin.ports.length === 1 ? "Listens on port" : "Listens on ports", value: plugin.ports.join(", ") }] : []),
    ...(plugin.outbound ? [{ label: "Connects outward", value: sentence(outboundWords(plugin.outbound)) }] : []),
    ...(plugin.processes ? [{ label: "Runs programs", value: sentence(processWords(plugin.processes)) }] : []),
    ...(plugin.grants.length ? [{ label: "It may (as house plugin ls says)", value: `${plugin.grants.map((grant) => grant.words).join("; ")}.` }] : []),
  ];
}

/** One deleted bot's data a plugin still keeps, in the owner's words. */
function pendingWords(row: NonNullable<PluginView["pending"]>[number]): string {
  const what = row.withoutArchive ? "to be deleted without its archive, as you chose" : row.archive ? "to be archived, then cleared" : "to be cleared (its files were deleted)";
  return `${row.house}/${row.pet} (since ${dayWords(row.since)}): ${what}`;
}

/** A plugin as a confirmation, a switch or a button names it: its label and its id, which no other plugin has. */
export const pluginName = (plugin: Pick<PluginView, "label" | "id">) => `${plugin.label} (${plugin.id})`;

/**
 * Whether a plugin's card shows its id: a local one always (anyone can label one alike), any whose label another
 * plugin in the list has too.
 */
export const showsId = (plugin: PluginView, plugins: readonly PluginView[]) => plugin.source === "local" || plugins.some((other) => other.id !== plugin.id && other.label.trim().toLowerCase() === plugin.label.trim().toLowerCase());

/**
 * A plugin's switch, named for the plugin by its label and id whatever its state (`aria-checked` says on or off), and
 * Try again beside it for a failed one household.yaml still has on (the switch turns it off). `state`: its state in a
 * word beside it, not part of its name.
 */
function PluginSwitch({ plugin, onToggle, state }: { plugin: PluginView; onToggle: (on: boolean) => void; state?: boolean }) {
  return (
    <span className="cluster gap-3 plugin-switch">
      {plugin.state === "failed" && plugin.enabled && <button type="button" className="btn small" aria-label={`Try ${pluginName(plugin)} again`} onClick={() => onToggle(true)}>Try again</button>}
      {state && <span className="switch-state" aria-hidden>{plugin.enabled ? "On" : "Off"}</span>}
      <Switch label={pluginName(plugin)} hideLabel on={plugin.enabled} onChange={onToggle} />
    </span>
  );
}

/** A plugin in the list: its mark and name (a link to its page), what it is in a line or two, where from, its state, its switch. */
export function PluginCard({ plugin, onToggle, showId = plugin.source === "local" }: { plugin: PluginView; onToggle: (on: boolean) => void; /** Its id beside its name (`showsId`). */ showId?: boolean }) {
  const status = pluginStatus(plugin);
  return (
    <li className="plugin-card" data-plugin={plugin.id}>
      <div className="plugin-card-head">
        <PluginIcon plugin={plugin} />
        <Link href={pluginPath(plugin.id)} className="plugin-card-name ellipsis">{plugin.label}</Link>
        {showId && <span className="id plugin-card-id">{plugin.id}</span>}
      </div>
      <p className="plugin-card-description clamp-two" title={plugin.description}>{plugin.description}</p>
      <div className="plugin-card-foot">
        <span className="tag">{plugin.source === "bundled" ? "Built in" : "Local"}</span>
        {status && <StatusLine status={status} card />}
        <PluginSwitch plugin={plugin} onToggle={onToggle} />
      </div>
    </li>
  );
}

/** The plugins whose name or description has every word of `query`, of kind `kind` when one is chosen. */
export function filterPlugins(plugins: readonly PluginView[], query: string, kind: PluginKind | ""): PluginView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return plugins.filter((plugin) => (kind === "" || pluginKind(plugin) === kind) && words.every((word) => `${plugin.label} ${plugin.description}`.toLowerCase().includes(word)));
}

/**
 * The confirmation a plugin's switch opens: turning on (or trying a failed one again) or off, in the owner's words;
 * confirmed, it is turned, what was done said, and the plugins read again (one turning off then shows so as it goes).
 */
export function toggleDialog(plugin: PluginView, on: boolean, act: { toggle: (id: string, on: boolean) => Promise<PluginToggleView>; notify: (text: string, warning?: boolean) => void; reload: () => Promise<void> }): DialogSpec {
  const name = pluginName(plugin);
  const can = capabilityLines(plugin);
  const shown = can.slice(0, CONFIRM_LINES);
  return {
    title: on ? `Turn ${name} on?` : `Turn ${name} off?`,
    body: on
      ? `${plugin.state === "failed" ? "Household tries it again. " : ""}A plugin runs as Household itself. ${can.length ? `${name} can:` : `${name} asks for nothing beyond running inside Household.`}`
      : `${name}'s code stops at once, but what it had under way finishes first${offWords(plugin)}. What it keeps (its data, its settings) stays, for when it is on again.`,
    ...(on && can.length ? {
      children: (
        <ul className="plugin-can dialog-list">
          {shown.map((line) => <li key={line}>{line}</li>)}
          {can.length > shown.length && <li className="muted">and {can.length - shown.length} more on <Link className="text-link" href={pluginPath(plugin.id)}>its page</Link></li>}
        </ul>
      ),
    } : {}),
    confirmLabel: on ? (plugin.state === "failed" ? "Try again" : "Turn on") : "Turn off",
    danger: !on,
    onConfirm: async () => {
      const answer = await act.toggle(plugin.id, on);
      act.notify(`${plugin.label}: ${answer.done}${answer.applying ? " (still applying)" : ""}`, answer.plugin.state === "failed");
      // Read again, but never waited for: the change is made, and a read that stalls must not hold the dialog open.
      void act.reload().catch(() => {});
    },
  };
}

/** What turning a plugin off means beyond its code stopping, by what it is: a messenger's channels, a sign-in's renewals. */
function offWords(plugin: PluginView): string {
  const kind = pluginKind(plugin);
  if (kind === "messenger") return ". Meanwhile its channels get nothing through: the bots in them neither hear nor answer there";
  if (kind === "sign-in") return " (a sign-in renewal: up to 3 minutes). Meanwhile its sign-ins are not renewed";
  return "";
}

/** How many of a plugin's capabilities the switch's confirmation lists; the rest are on its page. */
const CONFIRM_LINES = 5;

/**
 * The plugins as a page keeps them: read, kept current (`followPlugins`), and turned on or off after a confirmation,
 * the deleted bots' data of one finished on the owner's word. Shared by the list and a plugin's page.
 */
function usePlugins(notify: (text: string, warning?: boolean) => void) {
  const [plugins, setPlugins] = useState<PluginView[]>();
  const [unknownLocal, setUnknownLocal] = useState<string>();
  const [python, setPython] = useState<string>();
  const [error, setError] = useState("");
  const dialog = useDialog();
  const fast = useRef(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const view = await api.plugins(signal);
      // A plugin turning off, or failed while a sign-in renewal finishes under its lease (its finish outside the reload,
      // up to 3 minutes), is shown as it goes: read again every few seconds until none is.
      fast.current = view.plugins.some(inTransit);
      setPlugins(view.plugins);
      setUnknownLocal(view.unknownLocal);
      setPython(pythonLine(view.python));
      setError("");
    } catch (e) {
      setError(signal?.aborted ? `The plugins can't be read now: ${(signal.reason as Error).message}` : (e as Error).message);
      throw e; // the follower backs off
    }
  }, []);
  const follower = useRef<{ now(): Promise<void> }>(undefined);
  useEffect(() => {
    const following = followPlugins(load, () => fast.current, PAGE_ENV());
    follower.current = following;
    return () => { following.stop(); follower.current = undefined; };
  }, [load]);
  // Left the page: nothing more is read.
  const reload = () => follower.current?.now() ?? Promise.resolve();
  const toggle = (plugin: PluginView, on: boolean) => dialog.open(toggleDialog(plugin, on, { toggle: api.togglePlugin, notify, reload }));
  /** The owner's way out when the archive keeps failing: their data deleted without it, after a confirmation. */
  const finish = (plugin: PluginView) => {
    // Only the rows shown, not decided yet: one added after this page was loaded stays as it is.
    const unclearable = plugin.pendingUnclearable === true;
    const chosen = (plugin.pending ?? []).filter((row) => unclearable || !row.withoutArchive);
    const bots = chosen.map((row) => `${row.house}/${row.pet}`).join(", ");
    return dialog.open(unclearable ? {
      title: `Forget ${plugin.label}'s pending deletions?`,
      body: `${plugin.label} gives no way to clear a bot's data. Household forgets the pending deletions of ${bots}, but what the plugin kept of them is NOT deleted: it stays in its tables, and a new bot of the same name may see it once the plugin is on again.`,
      confirmLabel: "Forget them",
      danger: true,
      onConfirm: async () => {
        await api.finishPluginPending(plugin.id, chosen.map((row) => row.id));
        notify(`${plugin.label}: the pending deletions are forgotten; its data of those bots stays`);
        void reload();
      },
    } : {
      title: `Delete ${plugin.label}'s data of deleted bots without archiving it?`,
      body: `Household could not finish it. What the plugin kept of ${bots} is deleted for good, without a copy in their archives.`,
      confirmLabel: "Delete without archive",
      danger: true,
      onConfirm: async () => {
        const answer = await api.finishPluginPending(plugin.id, chosen.map((row) => row.id));
        notify(answer.pending.length === 0 ? `${plugin.label}: the deleted bots' data is cleared` : `${plugin.label}: it is cleared without the archive when the plugin is next on`);
        void reload();
      },
    });
  };
  return { plugins, unknownLocal, python, error, toggle, finish, dialog, reload };
}

/** The python3 Household runs plugins' programs with, as `house status` says it (`pythonLine`), when the daemon says. */
export function PythonLine({ python }: { python: string | undefined }) {
  return python ? <p className="hint" data-python>{python}</p> : null;
}

/** The list's search and kind filter, then its cards; a filter that leaves none says so. */
export function PluginGrid({ plugins, onToggle, query = "", kind = "", onQuery, onKind }: { plugins: readonly PluginView[]; onToggle: (plugin: PluginView, on: boolean) => void; query?: string; kind?: PluginKind | ""; onQuery?: (query: string) => void; onKind?: (kind: PluginKind | "") => void }) {
  const kinds = KIND_ORDER.filter((each) => plugins.some((plugin) => pluginKind(plugin) === each));
  // A kind chosen that no plugin is any more (one turned into another, or removed): back to all, never a hidden filter.
  const chosen = kind !== "" && kinds.length > 1 && kinds.includes(kind) ? kind : "";
  useEffect(() => { if (chosen !== kind) onKind?.(""); }, [chosen, kind, onKind]);
  const shown = filterPlugins(plugins, query, chosen);
  return (
    <>
      <div className="plugin-tools">
        <label className="plugin-search">
          <Search size={16} strokeWidth={1.75} aria-hidden />
          <input type="search" aria-label="Search plugins" placeholder="Search plugins…" maxLength={200} value={query} onChange={(event) => onQuery?.(event.target.value)} />
        </label>
        {kinds.length > 1 && (
          <span className="select plugin-kind">
            <select className="control" aria-label="Kind" value={chosen} onChange={(event) => onKind?.(event.target.value as PluginKind | "")}>
              <option value="">All kinds</option>
              {kinds.map((each) => <option key={each} value={each}>{KIND_WORDS[each].many}</option>)}
            </select>
            <ChevronDown className="chevron" size={16} strokeWidth={1.75} aria-hidden />
          </span>
        )}
      </div>
      {plugins.length > 0 && shown.length === 0 && <p className="muted">No plugin matches.</p>}
      <ul className="plugin-cards">
        {shown.map((plugin) => <PluginCard key={plugin.id} plugin={plugin} showId={showsId(plugin, plugins)} onToggle={(on) => onToggle(plugin, on)} />)}
      </ul>
    </>
  );
}

/**
 * Settings → Plugins (p3-design.md §8): every plugin, built in or local, as a card: what it is, where from, its state
 * when it says more than its switch; a switch turns one on or off (and tries a failed one again), after a
 * confirmation; a card opens the plugin's page. Adding a local plugin is done on this computer with `house plugin add`:
 * the page says so.
 */
export function PluginsSection({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const { plugins, unknownLocal, python, error, toggle, dialog } = usePlugins(notify);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<PluginKind | "">("");
  return (
    <Section title="Plugins" hint="What Household can do beyond its core: harnesses, sign-ins, messengers, connectors and bot tools. Turn one on or off, or open it for its settings and what it can do. A plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself.">
      {error && <p className="error" role="alert">{error}</p>}
      {plugins?.length === 0 && <p className="muted">No plugins yet.</p>}
      {plugins && plugins.length > 0 && <PluginGrid plugins={plugins} onToggle={toggle} query={query} kind={kind} onQuery={setQuery} onKind={setKind} />}
      {unknownLocal && <p className="error">Local plugins are unknown now: {unknownLocal}</p>}
      <PythonLine python={python} />
      <SourceOrphans notify={notify} confirm={dialog.open} />
      <p className="hint">To add a local plugin, run <code>house plugin add &lt;folder&gt;</code> on this computer: its folder is copied once and shown before you confirm.</p>
      {dialog.element}
    </Section>
  );
}

/**
 * A plugin's page, what it shows: its state and problems, its settings, what it can do in plain lines, the deleted
 * bots' data it still keeps (with the way out when its archive keeps failing), and its technical details, folded.
 */
export function PluginDetail({ plugin, onToggle, onFinish, notify, reload }: { plugin: PluginView; onToggle: (on: boolean) => void; onFinish?: () => void; notify?: (text: string, warning?: boolean) => void; /** Reads the plugins again (after a settings save). */ reload?: () => Promise<void> }) {
  const status = pluginStatus(plugin);
  const pending = plugin.pending ?? [];
  const undecided = pending.some((row) => !row.withoutArchive);
  const on = plugin.state === "active" || plugin.state === "degraded";
  const capabilities = capabilityLines(plugin);
  return (
    <>
      <Section width="narrow">
        <div className="plugin-head">
          <PluginIcon plugin={plugin} />
          <div className="stack gap-1 plugin-head-text">
            <p className="plugin-meta">
              <span className="tag">{sourceWords(plugin)}</span>
              <span>{KIND_WORDS[pluginKind(plugin)].one}</span>
              {plugin.version && <span>Version {plugin.version}</span>}
              <span className="id">{plugin.id}</span>
            </p>
          </div>
          <PluginSwitch plugin={plugin} onToggle={onToggle} state />
        </div>
        {plugin.description && <p className="lead">{plugin.description}</p>}
        {status && (
          <div className="plugin-state">
            <StatusLine status={status} />
            {status.detail && <p className={status.tone === "danger" ? "error" : "hint"}>{sentence(status.detail)}</p>}
            {plugin.breaker && <p className="hint">Household stopped trying it after it failed repeatedly: Try again starts it once more.</p>}
          </div>
        )}
        {plugin.warning && <p className="caution">{plugin.warning}</p>}
        {plugin.unstable && <p className="hint">A messenger made for this minor version of Household only: its channels may offer bots tools, a part of the contract not frozen yet.</p>}
      </Section>
      {plugin.hasSettings && notify && <PluginSettings plugin={plugin} notify={notify} reload={reload} />}
      <Section title="What it can do" width="narrow">
        {capabilities.length ? <ul className="plugin-can">{capabilities.map((line) => <li key={line}>{line}</li>)}</ul> : <p className="muted">Nothing beyond running inside Household.</p>}
        {plugin.provides.some((name) => name.startsWith("connector ")) && <PluginConnectorForgets plugin={plugin} />}
        {pending.length > 0 && (
          <div className="stack gap-1">
            <p>It still keeps data of {pending.length === 1 ? "a deleted bot" : `${pending.length} deleted bots`}, {on ? "archived and cleared at each reload until it works" : "archived and cleared when it is next on"}:</p>
            <ul className="muted">{pending.map((row) => <li key={`${row.house}/${row.pet}/${row.since}`}>{pendingWords(row)}</li>)}</ul>
            {plugin.pendingUnclearable && !on && onFinish && <div><p className="muted">It gives no way to clear a bot's data: forgetting these deletions leaves what it kept in its tables.</p><button type="button" className="btn small danger" onClick={onFinish}>Forget these deletions</button></div>}
            {plugin.pendingUnclearable && on && <p className="muted">It gives no way to clear a bot's data: turn it off to forget these deletions (what it kept stays in its tables).</p>}
            {!plugin.pendingUnclearable && undecided && plugin.pendingFailing && onFinish && <div><button type="button" className="btn small danger" onClick={onFinish}>Delete without archive</button></div>}
          </div>
        )}
      </Section>
      <Section width="narrow">
        <Fold summary="Technical details">
          <dl className="plugin-tech">
            {technicalRows(plugin).map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd className={row.mono ? "mono" : undefined}>{row.value}</dd>
              </div>
            ))}
          </dl>
        </Fold>
      </Section>
    </>
  );
}

/**
 * A plugin's page whose plugin is not in the list: not installed, unless the local plugins can't be read now, which is
 * said instead (one may be installed and not shown).
 */
export function MissingPlugin({ unknownLocal }: { unknownLocal?: string | undefined }) {
  if (unknownLocal) return <p className="error">Local plugins are unknown now: {unknownLocal}. This one may be installed and not shown until they can be read.</p>;
  return <p className="muted">No plugin of this id is installed.</p>;
}

/** Settings → Plugins → one plugin (`/settings/plugins/:id`): its page, kept current as the list is. */
export function PluginPage({ id, notify }: { id: string; notify: (text: string, warning?: boolean) => void }) {
  const { plugins, unknownLocal, error, toggle, finish, dialog, reload } = usePlugins(notify);
  const plugin = plugins?.find((each) => each.id === id);
  const back = { href: "/settings", label: "Settings" };
  return (
    <Page title={plugin?.label ?? (plugins && !unknownLocal ? `No plugin ${id}` : id)} back={back}>
      {error && <p className="error" role="alert">{error}</p>}
      {plugins && !plugin && <MissingPlugin unknownLocal={unknownLocal} />}
      {plugin && <PluginDetail plugin={plugin} onToggle={(on) => toggle(plugin, on)} onFinish={() => finish(plugin)} notify={notify} reload={reload} />}
      {dialog.element}
    </Page>
  );
}

/**
 * The accounts of credential sources (a GitHub App's) in workspace names that are not in household.yaml (deleted
 * keeping them, or removed by hand): Household never deletes them on a config read, so they are listed here, each
 * name's to delete on the owner's word, exactly those listed. A workspace of that name can't be created meanwhile.
 */
export function SourceOrphans({ notify, confirm }: { notify: (text: string, warning?: boolean) => void; confirm: ReturnType<typeof useDialog>["open"] }) {
  const [orphans, setOrphans] = useState<WorkspaceAccountsView[]>([]);
  const [failed, setFailed] = useState<string>();
  const load = useCallback(() => api.sourceOrphans().then((list) => { setOrphans(list); setFailed(undefined); }, (error: Error) => setFailed(error.message)), []);
  useEffect(() => void load(), [load]);
  // Unavailable is said, never shown as none (a name with orphans can't be created meanwhile).
  if (failed) return <p className="hint danger" role="alert">Orphaned credential source accounts can't be listed now: {failed}</p>;
  if (!orphans.length) return null;
  const prune = (orphan: WorkspaceAccountsView) => confirm({
    title: `Delete the accounts of workspace ${orphan.house}?`,
    body: `Workspace ${orphan.house} is not in household.yaml. What its plugins keep for these accounts (a private key, say) is deleted at once: ${accountsLine(orphan)}.${orphan.unknown.length ? " Those that can't be listed now are left." : ""}`,
    confirmLabel: "Delete",
    danger: true,
    onConfirm: async () => {
      const outcome = await api.pruneSourceOrphans(orphan);
      // What is left, a record with no accounts too (it still keeps the name from being created): said.
      const left = Boolean(outcome.left && (outcome.left.sources.length || outcome.left.unknown.length));
      notify(`${outcomeLines(outcome).join("; ")}.`, left);
      await load();
    },
  });
  return (
    <div className="stack gap-2">
      <p className="hint danger">Accounts of workspaces that are not in household.yaml (deleted keeping them, or removed by hand):</p>
      <ul className="stack gap-2">
        {orphans.map((orphan) => (
          <li key={orphan.house}>
            <span className="strong">{orphan.house}</span>{" "}
            <span className="muted">{accountsLine(orphan)}</span>{" "}
            <button type="button" className="text-btn plain text-link danger" onClick={() => prune(orphan)}>Delete</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
