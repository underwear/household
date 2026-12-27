import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type ConnectorPendingView, type WorkspaceAccountsView, type PluginSettingsView, type PluginView } from "../api";
import { checkSettings, issueWords, settingFromText, type SettingField } from "../../src/core/plugin-settings";
import { outboundWords, processWords, pythonLine } from "../../src/core/plugin";
import { accountsLine, outcomeLines } from "../../src/core/secret-sources";
import { useDialog } from "./dialog";
import { Fold, SelectField, Switch, TextField } from "./fields";
import { Section } from "./layout";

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

/** What saving came to, in the owner's words: the names dropped (ones this version of the plugin doesn't have) said. */
export function savedWords(label: string, answer: Pick<PluginSettingsView, "dropped" | "applying">): string {
  const dropped = answer.dropped?.length ? `; dropped ${answer.dropped.join(", ")}: this version of the plugin doesn't have ${answer.dropped.length === 1 ? "it" : "them"}` : "";
  return `${label}: settings saved${dropped}${answer.applying ? " (still applying)" : ""}`;
}

/** What a setting takes, as its field's hint: its description, then its kind of value and its default. */
function settingHint(field: SettingField): string {
  const kind = `${field.hint.charAt(0).toUpperCase()}${field.hint.slice(1)}`;
  const fallback = field.default === undefined || field.default === "" ? "" : `; ${String(field.default)} if left empty`;
  return [field.description, `${kind}${field.type === "boolean" || field.options ? "" : fallback}.`].filter(Boolean).join(" ");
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
      {view.problem && <p className="error">household.yaml has a setting it does not take: {view.problem}. Fix it below; a setting this version of the plugin doesn't have is dropped when you save.</p>}
      <SettingsFields fields={view.fields} draft={draft} error={error} onChange={set} />
      {error && error.field === undefined && <p className="error" role="alert">{error.error}</p>}
      <div><button type="submit" className="btn small" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button></div>
    </form>
  );
}

/** A plugin's settings behind a fold on its row: loaded when the row is shown. */
function PluginSettings({ plugin, notify }: { plugin: PluginView; notify: (text: string, warning?: boolean) => void }) {
  const [view, setView] = useState<PluginSettingsView>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.pluginSettings(plugin.id).then((answer) => { if (live) { setView(answer); setError(""); } }, (e: unknown) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [plugin.id]);
  return (
    <Fold summary="Settings" open={!!view?.problem}>
      {error && <p className="error">{error}</p>}
      {view && <PluginSettingsForm key={JSON.stringify(view.written)} view={view} onSaved={setView} notify={notify} />}
    </Fold>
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
      <ul className="muted">{rows.map((row) => <li key={`${row.kind}/${row.house}/${row.connection}`}>{row.house}: {row.kind} connection {row.connection} (workspace removed {new Date(row.since).toLocaleDateString()})</li>)}</ul>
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

/** How often the Plugins page reads its rows again while a plugin is turning off. */
const TURNING_OFF_REFRESH_MS = 3000;

/** A plugin's state in the owner's words. */
function stateWords(plugin: PluginView): string {
  if (plugin.state === "active") return "On";
  if (plugin.state === "disabled") return plugin.enabled ? "Turning on" : "Off";
  if (plugin.state === "disabling" && plugin.reason?.startsWith("turning on once")) return `Turning on once its previous run has finished${plugin.reason.slice("turning on once its previous run has finished".length)}`;
  if (plugin.state === "disabling") return `Turning off${plugin.reason?.startsWith("turning off: ") ? `: ${plugin.reason.slice("turning off: ".length)}` : ""}`;
  if (plugin.state === "degraded") return `Not working fully: ${plugin.reason ?? "see the log"}`;
  return `Failed: ${plugin.reason ?? "see the log"}`;
}

/** One deleted bot's data a plugin still keeps, in the owner's words. */
function pendingWords(row: NonNullable<PluginView["pending"]>[number]): string {
  const what = row.withoutArchive ? "to be deleted without its archive, as you chose" : row.archive ? "to be archived, then cleared" : "to be cleared (its files were deleted)";
  return `${row.house}/${row.pet} (since ${new Date(row.since).toLocaleDateString()}): ${what}`;
}

/**
 * One plugin: what it is, where from, its state in words, what it may do; its switch. Deleted bots' data it still keeps
 * is listed, with the way out when its archive keeps failing.
 */
export function PluginRow({ plugin, onToggle, onFinish, notify }: { plugin: PluginView; onToggle: (on: boolean) => void; onFinish?: () => void; notify?: (text: string, warning?: boolean) => void }) {
  const pending = plugin.pending ?? [];
  const undecided = pending.some((row) => !row.withoutArchive);
  return (
    <li className="stack gap-1">
      <div className="cluster gap-3 between">
        <div>
          <strong>{plugin.label}</strong> <span className="muted">{plugin.id} {plugin.version} · {plugin.source === "bundled" ? "built in" : plugin.override ? "local, replaces the built-in one" : "local"}</span>
        </div>
        <div className="cluster gap-2">
          {/* A failed plugin household.yaml still has on: tried again, or turned off by the switch. */}
          {plugin.state === "failed" && plugin.enabled && <button type="button" className="btn small" onClick={() => onToggle(true)}>Try again</button>}
          <Switch label={`${plugin.label} on`} hideLabel on={plugin.enabled} onChange={onToggle} />
        </div>
      </div>
      <p className="muted">{plugin.description}</p>
      <p>{stateWords(plugin)}</p>
      {plugin.grants.length > 0 && <p className="muted">It may: {plugin.grants.map((grant) => grant.words).join("; ")}.</p>}
      {plugin.ports.length > 0 && <p className="muted">Listens on port{plugin.ports.length === 1 ? "" : "s"} {plugin.ports.join(", ")}.</p>}
      {plugin.outbound && <p className="muted">Connects outward {outboundWords(plugin.outbound)}.</p>}
      {plugin.processes && <p className="muted">Runs programs {processWords(plugin.processes)}.</p>}
      {plugin.unstable && <p className="muted">A messenger made for this minor version of Household only: its channels may offer bots tools, a part of the contract not frozen yet.</p>}
      {plugin.hasSettings && notify && <PluginSettings plugin={plugin} notify={notify} />}
      {plugin.provides.some((name) => name.startsWith("connector ")) && <PluginConnectorForgets plugin={plugin} />}
      {pending.length > 0 && (
        <div className="stack gap-1">
          <p>It still keeps data of {pending.length === 1 ? "a deleted bot" : `${pending.length} deleted bots`}, {plugin.state === "active" || plugin.state === "degraded" ? "archived and cleared at each reload until it works" : "archived and cleared when it is next on"}:</p>
          <ul className="muted">{pending.map((row) => <li key={`${row.house}/${row.pet}/${row.since}`}>{pendingWords(row)}</li>)}</ul>
          {plugin.pendingUnclearable && plugin.state !== "active" && plugin.state !== "degraded" && onFinish && <div><p className="muted">It gives no way to clear a bot's data: forgetting these deletions leaves what it kept in its tables.</p><button type="button" className="btn small danger" onClick={onFinish}>Forget these deletions</button></div>}
          {plugin.pendingUnclearable && (plugin.state === "active" || plugin.state === "degraded") && <p className="muted">It gives no way to clear a bot's data: turn it off to forget these deletions (what it kept stays in its tables).</p>}
          {!plugin.pendingUnclearable && undecided && plugin.pendingFailing && onFinish && <div><button type="button" className="btn small danger" onClick={onFinish}>Delete without archive</button></div>}
        </div>
      )}
    </li>
  );
}

/** The python3 Household runs plugins' programs with, as `house status` says it (`pythonLine`), when the daemon says. */
export function PythonLine({ python }: { python: string | undefined }) {
  return python ? <p className="muted" data-python>{python}</p> : null;
}

/**
 * Settings → Plugins (p3-design.md §8): every plugin, built in or local, with what it may do and whether it is on; a
 * switch turns one on or off (and tries a failed one again), after a confirmation. Adding a local plugin is done on
 * this computer with `house plugin add`: the page says so.
 */
export function PluginsSection({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const [plugins, setPlugins] = useState<PluginView[]>();
  const [unknownLocal, setUnknownLocal] = useState<string>();
  const [python, setPython] = useState<string>();
  const [error, setError] = useState("");
  const dialog = useDialog();
  const load = useCallback(async () => {
    try {
      const view = await api.plugins();
      setPlugins(view.plugins);
      setUnknownLocal(view.unknownLocal);
      setPython(pythonLine(view.python));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // A plugin turning off, or failed while a sign-in renewal finishes under its lease (its finish outside the reload, up
  // to 3 minutes), is shown as it goes: the rows are read again every few seconds until none is finishing.
  const turningOff = (plugins ?? []).some((plugin) => plugin.state === "disabling" || plugin.finishing);
  useEffect(() => {
    if (!turningOff) return undefined;
    const timer = setInterval(() => { void load(); }, TURNING_OFF_REFRESH_MS);
    return () => clearInterval(timer);
  }, [turningOff, load]);
  const toggle = (plugin: PluginView, on: boolean) =>
    dialog.open({
      title: on ? `Turn ${plugin.label} on?` : `Turn ${plugin.label} off?`,
      body: on
        ? plugin.state === "failed" ? "Household tries it again. A plugin runs as Household itself." : "A plugin runs as Household itself: it may do what it lists here."
        : "Its code stops at once, but what it had under way finishes first (a sign-in renewal: up to 3 minutes). What it keeps (its data, its settings) stays, for when it is on again.",
      confirmLabel: on ? (plugin.state === "failed" ? "Try again" : "Turn on") : "Turn off",
      danger: !on,
      onConfirm: async () => {
        const answer = await api.togglePlugin(plugin.id, on);
        notify(`${plugin.label}: ${answer.done}${answer.applying ? " (still applying)" : ""}`, answer.plugin.state === "failed");
        await load();
      },
    });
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
        await load();
      },
    } : {
      title: `Delete ${plugin.label}'s data of deleted bots without archiving it?`,
      body: `Household could not finish it. What the plugin kept of ${bots} is deleted for good, without a copy in their archives.`,
      confirmLabel: "Delete without archive",
      danger: true,
      onConfirm: async () => {
        const answer = await api.finishPluginPending(plugin.id, chosen.map((row) => row.id));
        notify(answer.pending.length === 0 ? `${plugin.label}: the deleted bots' data is cleared` : `${plugin.label}: it is cleared without the archive when the plugin is next on`);
        await load();
      },
    });
  };
  return (
    <Section title="Plugins" hint="Built-in and local plugins. A plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself.">
      {error && <p className="error" role="alert">{error}</p>}
      {plugins?.length === 0 && <p className="muted">No plugins yet.</p>}
      <ul className="stack gap-3 plugin-list">
        {plugins?.map((plugin) => <PluginRow key={plugin.id} plugin={plugin} onToggle={(on) => toggle(plugin, on)} onFinish={() => finish(plugin)} notify={notify} />)}
      </ul>
      {unknownLocal && <p className="error">Local plugins are unknown now: {unknownLocal}</p>}
      <PythonLine python={python} />
      <SourceOrphans notify={notify} confirm={dialog.open} />
      <p className="muted">To add a local plugin, run <code>house plugin add &lt;folder&gt;</code> on this computer: its folder is copied once and shown before you confirm.</p>
      {dialog.element}
    </Section>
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
