import { useEffect, useState } from "react";
import { api, type ParkedList, type ParkedView } from "../api";
import { Cell, List, ListRow, Page, Section } from "./layout";
import { useDialog } from "./dialog";

/**
 * Household's Backup page: how backups are made (`house export`), and the data a restore set aside, unused (parked):
 * each with what it is, where it came from, and Restore (where Household now reads it) or Remove (for good).
 */
export function BackupPage({ notify }: { notify: (text: string, warning?: boolean) => void }) {
  const [list, setList] = useState<ParkedList>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const dialog = useDialog();
  const load = async () => {
    try { setList(await api.parked()); setError(undefined); } catch (failure) { setError((failure as Error).message); }
  };
  useEffect(() => { void load(); }, []);
  const act = async (view: ParkedView, what: "restore" | "remove") => {
    setBusy(view.id);
    try {
      if (what === "restore") {
        const { written } = await api.restoreParked(view.id);
        notify(`${view.label} restored: ${written.length} file(s) back in place`);
      } else {
        await api.removeParked(view.id);
        notify(`${view.label} removed`);
      }
      await load();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <Page title="Backup">
      <Section title="Make a backup" hint="One file with every workspace and bot, made on this computer.">
        <p>Run <code>house export</code> in a terminal. To restore it, stop Household and run <code>house import &lt;file&gt;</code>.</p>
      </Section>
      <Section title="Parked data" hint="What a restore could not use here. It is kept, out of every bot's reach, until you decide.">
        {error && <p className="error" role="alert">{error}</p>}
        {list && (
          <List columns="minmax(0, 1fr) minmax(0, 1fr) auto" empty="Nothing parked.">
            {list.entries.map((view) => (
              <ListRow key={view.id} actions={
                <>
                  <button type="button" className="btn small" disabled={busy !== undefined || !view.restorable} title={view.restorable ? undefined : view.why} onClick={() => act(view, "restore")}>
                    {busy === view.id ? "Working…" : "Restore"}
                  </button>
                  <button type="button" className="btn small" disabled={busy !== undefined} onClick={() => dialog.open({
                    title: `Remove ${view.label}?`,
                    body: "Its files are deleted for good: no backup made from now on has them.",
                    confirmLabel: "Remove",
                    busyLabel: "Removing…",
                    danger: true,
                    safe: true,
                    onConfirm: () => act(view, "remove"),
                  })}>Remove</button>
                </>
              }>
                <Cell>
                  <span className="cell-lines">
                    <span className="strong ellipsis">{view.label}{view.data ? ` (${view.data.id} v${view.data.version})` : ""}</span>
                    <span className="hint mono ellipsis">{view.id}</span>
                  </span>
                </Cell>
                <Cell label="Why" wrap>
                  <span className="hint">From the backup made {view.archive.created}. {view.restorable ? "Household can use it now." : `It cannot be restored here: ${view.why}.`}</span>
                </Cell>
              </ListRow>
            ))}
          </List>
        )}
        {list?.unreadable.map((line) => <p key={line} className="error">Cannot be read: {line}</p>)}
      </Section>
      {dialog.element}
    </Page>
  );
}
