import { useState, type ReactNode } from "react";
import { NotApplied, type WorkspaceView, type WriteView } from "../api";
import { pausedWords } from "../../src/core/resource-state";
import type { DialogSpec } from "./dialog";
import { Cell, List, ListRow, Section, type SectionWidth } from "./layout";

/** What a section of Workspace settings gets: the workspace, a confirmation dialog, and how to save. */
export interface SectionProps {
  house: WorkspaceView;
  ask: (spec: DialogSpec) => void;
  /** Runs a write, then refetches the workspaces (whatever happened) and says `done`, or the warning. */
  save: (write: Promise<WriteView>, done: string) => Promise<void>;
}

/**
 * Runs a write; resolves to the daemon's warning when it saved the change but could not apply it, or is still
 * applying it (a done write, not a failed one), undefined when all went well. Any other failure throws (nothing was saved).
 */
export async function written(write: Promise<unknown>): Promise<string | undefined> {
  try {
    const answer = await write;
    const view = (answer && typeof answer === "object" ? answer : {}) as WriteView;
    const said = writeText(view);
    // Saved into a workspace its config still pauses (a problem this write did not add): said after it, with why.
    if (!view.paused) return said;
    return `${said ?? "Saved."} This workspace ${pausedWords(view.paused)}`;
  } catch (error) {
    if (error instanceof NotApplied) return error.message;
    throw error;
  }
}

/**
 * The plugins that keep bots' data and can't run now, as a removal says them: those off (finished when each is next on),
 * then the local ones whose code was removed (finished when each is added back). An older daemon gave labels only.
 */
function laterText(view: WriteView): string {
  const plugins: { id?: string; label: string; removed?: true }[] = view.laterPlugins ?? (view.later ?? []).map((label) => ({ label }));
  const said = (group: { label: string }[], removed: boolean) => {
    if (group.length === 0) return "";
    const one = group.length === 1;
    const now = removed ? `${one ? "was" : "were"} removed` : `${one ? "is" : "are"} off`;
    // A removed one is added back on this computer only, with the CLI (the admin doesn't list it any more).
    const when = removed ? "added back on this computer (house plugin add)" : "next on (Settings → Plugins)";
    return ` ${group.map(({ label }) => `Plugin ${label}`).join(", ")} ${now}: what ${one ? "it keeps" : "they keep"} of the deleted bot is archived and cleared when ${one ? "it is" : "each is"} ${when}.`;
  };
  return said(plugins.filter((plugin) => !plugin.removed), false) + said(plugins.filter((plugin) => plugin.removed), true);
}

/** What a done write says beside its pause, if anything: still applying, queued, or what became of what it removed. */
function writeText(view: WriteView): string | undefined {
  // Its credential source accounts removed first (done, whatever follows): exactly which, said whatever else is said.
  const accounts = view.accounts?.removed.length ? `Credential source accounts removed: ${view.accounts.removed.map((one) => `${one.source} ${one.account}`).join(", ")}. ` : "";
  // Saved; the reload is still going (a bot starting holds it): not a failure, but not done yet either.
  if (view.applying) return `${accounts}Saved. Household is still applying it (a bot is starting): give it a minute.`;
  // Behind a reload under way: the removal runs after it.
  if (view.queued) return `${accounts}Waiting for the reload under way: the removal runs right after it. Kept VMs, on the Workspaces page, shows how it goes.`;
  // Removed: what became of each VM and disk, said as it is when not both are gone.
  const partial = (view.outcomes ?? []).filter((outcome) => outcome.vm !== "deleted" || outcome.disk !== "deleted" || outcome.files === "pending");
  const later = laterText(view);
  if (partial.length) return `${accounts}Removed from the config. ${partial.map(outcomeText).join(" ")}${later}`;
  if (later) return `${accounts}Removed.${later}`;
  if (view.deleting?.length) return `${accounts}Removed. The VM of ${view.deleting.join(", ")} could not be deleted yet: Household tries again on each reload, and its log says why.`;
  if (view.warning) return `${accounts}${view.warning}`;
  return accounts ? accounts.trim() : undefined;
}

/**
 * One deletion's outcome in a sentence: what became of its VM and of its disk. It says what `outcomeLine`
 * (app/deletions.ts) says for the CLI, in the admin's words: the web may import only types from the server.
 */
function outcomeText({ pet, vm, disk, note, files }: NonNullable<WriteView["outcomes"]>[number]): string {
  const why = note ? ` (${note})` : "";
  if (vm === "needs-owner") return `${pet}: its VM's deletion waits for your confirmation under Kept VMs${why}.`;
  if (vm === "skipped") return `${pet}: its VM was not deleted${why}; nothing of it was removed.`;
  if (vm === "pending" || vm === "failed") return `${pet}: its VM is not deleted yet${why}; Household tries again on each reload.`;
  const pending = files === "pending" ? ` Its files are not removed yet${disk !== "kept" ? why : ""}; Household tries again on each reload.` : "";
  return `${pet}: ${vm === "deleted" ? "its VM was deleted" : "its VM was gone already"}, its Docker disk ${disk === "deleted" ? "deleted" : disk === "absent" ? "was gone already" : disk === "pending" ? "not yet" : `kept${why}`}.${pending}`;
}

/** Edit and Remove, at a row's end. */
/** Edit and Remove; without `onEdit`, Remove only (an entry shown as it is, read-only). */
export function RowActions({ onEdit, onRemove }: { onEdit?: () => void; onRemove: () => void }) {
  return (
    <>
      {onEdit && (
        <button className="text-btn plain" onClick={onEdit}>
          Edit
        </button>
      )}
      <button className="text-btn" onClick={onRemove}>
        Remove
      </button>
    </>
  );
}

export interface ListSectionProps {
  title: string;
  hint?: ReactNode;
  /** What adds an entry: an inline AddForm, or a button in the section's head (`actions`) that opens a dialog. */
  form?: ReactNode;
  actions?: ReactNode;
  /** What an empty list says. */
  empty: string;
  /**
   * The entries, by key; one with a `tag` shows it instead of Remove (it cannot be removed here); a `warning` (in
   * the danger tone) shows before its actions; a `note` (the owner's own words) and a `problem` show under it. One
   * `readOnly` has Remove and no Edit (shown as it is).
   */
  items: { key: string; lead?: ReactNode; label: ReactNode; sub?: ReactNode; mono?: boolean; tag?: string; warning?: string; note?: string | null; problem?: string | null; readOnly?: true }[];
  onRemove: (key: string) => void;
  removeLabel?: string;
  /** Edit on each entry (its note, …), when there is anything to edit. */
  onEdit?: (key: string) => void;
  width?: SectionWidth;
}

/** A list of plain entries (hosts, owners): a form to add one, Remove on each. */
export function ListSection({ title, hint, form, actions, empty, items, onRemove, onEdit, removeLabel = "Remove", width }: ListSectionProps) {
  return (
    <Section title={title} hint={hint} actions={actions} width={width}>
      {form}
      <List empty={empty}>
        {items.map(({ key, lead, label, sub, mono, tag, warning, note, problem, readOnly }) => (
          <ListRow
            key={key}
            actions={
              <>
                {warning && <span className="tag danger">{warning}</span>}
                {tag ? (
                  <span className="tag">{tag}</span>
                ) : onEdit ? (
                  <RowActions {...(readOnly ? {} : { onEdit: () => onEdit(key) })} onRemove={() => onRemove(key)} />
                ) : (
                  <button className="text-btn" onClick={() => onRemove(key)}>
                    {removeLabel}
                  </button>
                )}
              </>
            }
          >
            <Cell mono={mono}>
              {lead}
              <span className="cell-lines">
                <span className={mono ? "ellipsis" : "strong ellipsis"}>{label}</span>
                {sub && <span className="id ellipsis">{sub}</span>}
                {note && <span className="hint">{note}</span>}
                {problem && <span className="error">{problem}</span>}
              </span>
            </Cell>
          </ListRow>
        ))}
      </List>
    </Section>
  );
}

export interface AddFormProps {
  /** Its fields (labels hidden: the button says what they are for). */
  children: ReactNode;
  addLabel: string;
  /** Whether there is something to add. */
  ready: boolean;
  /** Adds the entry; a failure shows under the form. */
  onAdd: () => void | Promise<void>;
}

/** Fields side by side and the button that adds what they say (they wrap on a phone); the failure under them. */
export function AddForm({ children, addLabel, ready, onAdd }: AddFormProps) {
  const [problem, setProblem] = useState<string>();
  return (
    <form
      className="inline-form"
      onSubmit={(event) => {
        event.preventDefault();
        setProblem(undefined);
        Promise.resolve()
          .then(onAdd)
          .catch((error) => setProblem((error as Error).message));
      }}
    >
      {children}
      <button className="btn primary" type="submit" disabled={!ready}>
        {addLabel}
      </button>
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}
