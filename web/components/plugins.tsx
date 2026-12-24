import { useCallback, useEffect, useState } from "react";
import { api, type PluginView } from "../api";
import { useDialog } from "./dialog";
import { Switch } from "./fields";
import { Section } from "./layout";

/** A plugin's state in the owner's words. */
function stateWords(plugin: PluginView): string {
  if (plugin.state === "active") return "On";
  if (plugin.state === "disabled") return plugin.enabled ? "Turning on" : "Off";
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
export function PluginRow({ plugin, onToggle, onFinish }: { plugin: PluginView; onToggle: (on: boolean) => void; onFinish?: () => void }) {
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
      {plugin.unstable && <p className="muted">Its contract is not frozen yet: it works with this minor version of Household only.</p>}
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

/**
 * Settings → Plugins (p3-design.md §8): every plugin, built in or local, with what it may do and whether it is on; a
 * switch turns one on or off (and tries a failed one again), after a confirmation. Adding a local plugin is done on
 * this computer with `house plugin add`: the page says so.
 */
export function PluginsSection({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const [plugins, setPlugins] = useState<PluginView[]>();
  const [unknownLocal, setUnknownLocal] = useState<string>();
  const [error, setError] = useState("");
  const dialog = useDialog();
  const load = useCallback(async () => {
    try {
      const view = await api.plugins();
      setPlugins(view.plugins);
      setUnknownLocal(view.unknownLocal);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const toggle = (plugin: PluginView, on: boolean) =>
    dialog.open({
      title: on ? `Turn ${plugin.label} on?` : `Turn ${plugin.label} off?`,
      body: on
        ? plugin.state === "failed" ? "Household tries it again. A plugin runs as Household itself." : "A plugin runs as Household itself: it may do what it lists here."
        : "Its code stops at once. What it keeps (its data, its settings) stays, for when it is on again.",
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
        {plugins?.map((plugin) => <PluginRow key={plugin.id} plugin={plugin} onToggle={(on) => toggle(plugin, on)} onFinish={() => finish(plugin)} />)}
      </ul>
      {unknownLocal && <p className="error">Local plugins are unknown now: {unknownLocal}</p>}
      <p className="muted">To add a local plugin, run <code>house plugin add &lt;folder&gt;</code> on this computer: its folder is copied once and shown before you confirm.</p>
      {dialog.element}
    </Section>
  );
}
