import { useCallback, useEffect, useState } from "react";
import { routineNetworkWords, slotWords } from "../../src/core/routines";
import type { WorkspaceView } from "../api";
import { routineApi, type RoutineDraftView, type RoutineForm, type RoutineRendered, type RoutineSlot, type RoutineView } from "../scout-api";
import { Dialog, useDialog } from "./dialog";
import { CheckList, ChoiceList, FormGroup, SelectField, Switch, TextAreaField, TextField } from "./fields";
import { Cell, List, ListRow, Section } from "./layout";

type Notify = (text: string, warning?: boolean) => void;

/*
 * Routines (Scouts → Routines): the owner's saved scout briefs. A bot uses one by name with slot values, and every run
 * of it still shows its full Run card; the owner starts one here without a card, as their own start. Bots' proposals
 * wait below for Save. One `/api` with `house routine`.
 */

/** The workspace's routines and the drafts waiting, read together. */
export function useRoutines(house: string) {
  const [routines, setRoutines] = useState<RoutineView[]>();
  const [drafts, setDrafts] = useState<RoutineDraftView[]>([]);
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try { const [list, waiting] = await Promise.all([routineApi.list(house), routineApi.drafts(house)]); setRoutines(list); setDrafts(waiting); setError(undefined); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Routines can't be read now"); }
  }, [house]);
  useEffect(() => { void load(); }, [load]);
  return { routines, drafts, error, load };
}

const botNames = (bots: RoutineView["bots"], pets: WorkspaceView["pets"]) =>
  bots.map((bot) => `${pets.find((pet) => pet.name === bot.name)?.title ?? bot.name}${bot.current ? "" : " (replaced since)"}`).join(", ") || "No bot";

/** Routines, and bots' drafts of them: list, edit, start, save. */
export function RoutinesSection({ house, notify, editing, setEditing }: { house: WorkspaceView; notify: Notify; editing?: { form: Partial<RoutineForm>; notes: string[] }; setEditing: (value?: { form: Partial<RoutineForm>; notes: string[] }) => void }) {
  const { routines, drafts, error, load } = useRoutines(house.name);
  const dialog = useDialog();
  const [edit, setEdit] = useState<RoutineView>();
  const [start, setStart] = useState<RoutineView>();
  const remove = (routine: RoutineView) => dialog.open({
    title: `Delete routine ${routine.name}?`, body: "Bots can no longer use it. Runs already asked for or running stay as they are.", confirmLabel: "Delete", danger: true,
    onConfirm: async () => { await routineApi.remove(house.name, routine.name, routine.revision); await load(); notify(`Routine ${routine.name} deleted`); },
  });
  return (
    <>
      <Section title="Routines" hint="Saved scout briefs with slots a bot fills in. A routine grants nothing: each run still shows you its full Run card." actions={<button type="button" className="btn small" onClick={() => setEditing({ form: {}, notes: [] })}>New routine</button>}>
        {error && <p className="error" role="alert">{error}</p>}
        <List columns="minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 0.6fr) auto" head={["Routine", "Purpose", "Bots", "Runs", ""]} empty={routines ? "No routines yet. Save one from a successful run, or write one." : "Loading…"}>
          {(routines ?? []).map((routine) => (
            <ListRow key={routine.id} actions={<>
              <button type="button" className="btn small" onClick={() => setStart(routine)}>Start…</button>
              <button type="button" className="text-btn plain" onClick={() => setEdit(routine)}>Edit</button>
              <button type="button" className="text-btn plain" onClick={() => remove(routine)}>Delete</button>
            </>}>
              <Cell lines><span className="strong ellipsis">{routine.emoji ? `${routine.emoji} ` : ""}{routine.title}</span><span className="hint mono">{routine.name} · r{routine.revision}</span></Cell>
              <Cell label="Purpose"><span className="ellipsis" title={routine.purpose}>{routine.purpose}{routine.secretProblems ? " · needs attention: a secret" : ""}</span></Cell>
              <Cell label="Bots"><span className="ellipsis">{botNames(routine.bots, house.pets)}</span></Cell>
              <Cell label="Runs"><span>{routine.runs}</span></Cell>
            </ListRow>
          ))}
        </List>
      </Section>
      {drafts.length > 0 && (
        <Section title="Proposed by bots" hint="Nothing is saved until you press Save. A proposal whose routine changed since can't be saved.">
          <RoutineDrafts house={house} drafts={drafts} load={load} notify={notify} />
        </Section>
      )}
      {(edit || editing) && (
        <RoutineEditor house={house} routine={edit} start={editing} onClose={() => { setEdit(undefined); setEditing(undefined); }}
          save={async (form) => {
            const saved = edit ? await routineApi.update(house.name, edit.name, form, edit.revision) : await routineApi.create(house.name, form);
            await load(); notify(`Routine ${saved.name} saved (revision ${saved.revision})`);
          }} />
      )}
      {start && <StartRoutineDialog house={house} routine={start} notify={notify} onClose={() => setStart(undefined)} />}
      {dialog.element}
    </>
  );
}

/** Bots' proposals: what each would save, Save or Decline. */
export function RoutineDrafts({ house, drafts, load, notify }: { house: WorkspaceView; drafts: RoutineDraftView[]; load: () => Promise<void>; notify: Notify }) {
  const act = async (work: () => Promise<unknown>, said: string) => { try { await work(); notify(said); } catch (error) { notify(error instanceof Error ? error.message : "That didn't work", true); } await load(); };
  return (
    <List columns="minmax(0, 1fr) minmax(0, 1.6fr) minmax(0, 0.8fr) auto" head={["Proposal", "Task", "From", ""]} empty="None waiting.">
      {drafts.map((draft) => (
        <ListRow key={draft.id} actions={<>
          <button type="button" className="btn small primary" disabled={draft.target.stale} onClick={() => void act(() => routineApi.save(house.name, draft.id), `Routine ${draft.name} saved`)}>Save</button>
          <button type="button" className="text-btn plain" onClick={() => void act(() => routineApi.decline(house.name, draft.id), "Declined")}>Decline</button>
        </>}>
          <Cell lines>
            <span className="strong ellipsis">{"new" in draft.target ? `New: ${draft.name}` : `Change: ${draft.target.name ?? "(deleted)"}`}{draft.target.stale ? " (stale)" : ""}</span>
            <span className="hint">{routineNetworkWords(draft.network)} · 🔑 {draft.secrets.join(", ") || "none"} · bots: {draft.bots.join(", ")}{draft.copied?.length ? ` · copied from its run: ${draft.copied.join(", ")}` : ""}</span>
          </Cell>
          <Cell label="Task"><span className="ellipsis" title={draft.task}>{draft.task}</span></Cell>
          <Cell label="From"><span>{house.pets.find((pet) => pet.name === draft.bot)?.title ?? draft.bot}</span></Cell>
        </ListRow>
      ))}
    </List>
  );
}

/** A routine's fields as the editor holds them (text), and back. */
interface EditorText { name: string; title: string; emoji: string; purpose: string; task: string; params: string; mode: "open" | "limited"; hosts: string; secrets: string; report: "owner" | "pet"; placement: "thread" | "same"; cpus: string; memory: string; bots: string[] }
const textOf = (form: Partial<RoutineForm>, bots: string[]): EditorText => ({
  name: form.name ?? "", title: form.title ?? "", emoji: form.emoji ?? "", purpose: form.purpose ?? "", task: form.task ?? "",
  params: Object.keys(form.params ?? {}).length ? JSON.stringify(form.params, null, 2) : "", mode: Array.isArray(form.network) ? "limited" : "open", hosts: Array.isArray(form.network) ? form.network.join("\n") : "",
  secrets: (form.secrets ?? []).join(", "), report: form.report ?? "owner", placement: form.placement ?? "thread", cpus: form.size?.cpus ? String(form.size.cpus) : "", memory: form.size?.memoryMiB ? String(form.size.memoryMiB) : "", bots,
});
export function formOf(text: EditorText): RoutineForm {
  let params: Record<string, RoutineSlot> = {};
  if (text.params.trim()) { try { params = JSON.parse(text.params) as Record<string, RoutineSlot>; } catch { throw new Error("Slots: JSON, as {\"date\": {\"type\": \"date\", \"from\": 0, \"to\": 30}}"); } }
  const size = { ...(text.cpus.trim() ? { cpus: Number(text.cpus) } : {}), ...(text.memory.trim() ? { memoryMiB: Number(text.memory) } : {}) };
  return {
    name: text.name.trim(), title: text.title.trim(), ...(text.emoji.trim() ? { emoji: text.emoji.trim() } : {}), purpose: text.purpose.trim(), task: text.task, params,
    network: text.mode === "open" ? "open" : text.hosts.split(/[\s,]+/).map((each) => each.trim()).filter(Boolean), secrets: text.secrets.split(",").map((each) => each.trim()).filter(Boolean),
    report: text.report, placement: text.placement, ...(Object.keys(size).length ? { size } : {}), ...(text.bots.length ? { bots: text.bots } : {}),
  };
}

/** A routine's editor: new (from scratch, or from a run's prefill), or an edit of one at its revision. */
function RoutineEditor({ house, routine, start, onClose, save }: { house: WorkspaceView; routine?: RoutineView; start?: { form: Partial<RoutineForm>; notes: string[] }; onClose: () => void; save: (form: RoutineForm) => Promise<void> }) {
  const bots = house.pets.filter((pet) => pet.enabled !== false);
  const [text, setText] = useState<EditorText>(() => textOf(routine ? { ...routine, bots: [] } : start?.form ?? {}, routine ? routine.bots.filter((bot) => bot.current).map((bot) => bot.name) : (start?.form.bots ?? [])));
  const set = (change: Partial<EditorText>) => setText({ ...text, ...change });
  return (
    <Dialog onClose={onClose} spec={{
      title: routine ? `Edit routine ${routine.name}` : "New routine", wide: true, confirmLabel: "Save",
      onConfirm: async () => { await save(formOf(text)); onClose(); },
      children: (
        <>
          {start?.notes.map((line) => <p key={line} className="hint">{line}</p>)}
          {routine?.bots.some((bot) => !bot.current) && <p className="hint">A bot it listed was replaced since: choose the bots again and save.</p>}
          <TextField label="Name" value={text.name} onChange={(name) => set({ name })} mono hint="What a bot calls it: lowercase letters, digits and dashes." />
          <TextField label="Title" value={text.title} onChange={(title) => set({ title })} />
          <TextField label="Emoji" value={text.emoji} onChange={(emoji) => set({ emoji })} />
          <TextField label="Purpose" value={text.purpose} onChange={(purpose) => set({ purpose })} hint="One line a bot chooses it by." />
          <TextAreaField label="Task" value={text.task} onChange={(task) => set({ task })} rows={5} hint="The brief, with {slot} where each run's value goes: at most 10 lines and 1000 characters besides its slots." />
          <TextAreaField label="Slots" value={text.params} onChange={(params) => set({ params })} rows={5} mono hint='JSON: each slot in the task with its type: {"type": "choice", "values": [...]}, {"type": "number", "min": 0, "max": 100, "decimals": 0}, {"type": "date", "from": 0, "to": 30}, {"type": "yesno"}, {"type": "text", "maxLength": 80}.' />
          <ChoiceList label="Network" value={text.mode} onChange={(mode) => set({ mode: mode as EditorText["mode"] })} options={[
            { value: "open", label: "Open internet", description: "Any public host, on ports 443 and 80." },
            { value: "limited", label: "Only these hosts", description: "host, host:port or *.domain; public addresses only." },
          ]} />
          {text.mode === "limited" && <TextAreaField label="Hosts" value={text.hosts} onChange={(hosts) => set({ hosts })} rows={3} mono />}
          <TextField label="Secrets" value={text.secrets} onChange={(secrets) => set({ secrets })} mono hint="Workspace secrets scouts may use, by name, comma-separated: checked again at each run." />
          <FormGroup title="Reports">
            <SelectField label="Where it works" value={text.placement} onChange={(placement) => set({ placement: placement as EditorText["placement"] })} options={[{ value: "thread", label: "In its own thread" }, { value: "same", label: "In the conversation it is started from" }]} />
            <SelectField label="Its result" value={text.report} onChange={(report) => set({ report: report as EditorText["report"] })} options={[{ value: "owner", label: "To you only" }, { value: "pet", label: "To you, and to its bot what you pass" }]} />
          </FormGroup>
          <FormGroup title="Size (empty: the workspace's default)">
            <TextField label="CPU" value={text.cpus} onChange={(cpus) => set({ cpus })} inputMode="numeric" />
            <TextField label="Memory (MiB)" value={text.memory} onChange={(memory) => set({ memory })} inputMode="numeric" />
          </FormGroup>
          <CheckList label="Bots that may use it (none checked: every enabled bot now)" options={bots.map((bot) => ({ value: bot.name, label: bot.title }))} checked={text.bots} onToggle={(name) => set({ bots: text.bots.includes(name) ? text.bots.filter((each) => each !== name) : [...text.bots, name] })} />
        </>
      ),
    }} />
  );
}

/** One slot's input, as its type takes it. */
function SlotField({ name, slot, value, onChange }: { name: string; slot: RoutineSlot; value: unknown; onChange: (value: unknown) => void }) {
  const hint = slotWords(slot);
  if (slot.type === "choice") return <SelectField label={name} value={typeof value === "string" ? value : ""} onChange={onChange} options={[{ value: "", label: "Choose…" }, ...slot.values.map((each) => ({ value: each, label: each }))]} />;
  if (slot.type === "yesno") return <Switch label={name} on={value === true} onChange={onChange} />;
  if (slot.type === "number") return <TextField label={name} hint={hint} value={value === undefined ? "" : String(value)} inputMode="numeric" onChange={(text) => onChange(text.trim() === "" ? undefined : Number(text))} />;
  return <TextField label={name} hint={hint} value={typeof value === "string" ? value : ""} onChange={onChange} />;
}

/**
 * The owner's own start of a routine: its slots, then the request as Household renders it (the task whole, its
 * network and secrets) before Start. Started as rendered, at that revision: no Run card, as any start of the owner's.
 */
function StartRoutineDialog({ house, routine, notify, onClose }: { house: WorkspaceView; routine: RoutineView; notify: Notify; onClose: () => void }) {
  const [params, setParams] = useState<Record<string, unknown>>(() => Object.fromEntries(Object.entries(routine.params).filter(([, slot]) => slot.type === "yesno").map(([name]) => [name, false])));
  const [shown, setShown] = useState<RoutineRendered>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    let active = true;
    const complete = Object.keys(routine.params).every((name) => params[name] !== undefined && params[name] !== "");
    if (!complete) { setShown(undefined); setProblem(undefined); return () => { active = false; }; }
    void routineApi.render(house.name, routine.name, params).then((next) => { if (active) { setShown(next); setProblem(undefined); } }, (error: unknown) => { if (active) { setShown(undefined); setProblem(error instanceof Error ? error.message : "It can't be rendered"); } });
    return () => { active = false; };
  }, [house.name, routine.name, routine.params, params]);
  return (
    <Dialog onClose={onClose} spec={{
      title: `Start ${routine.emoji ? `${routine.emoji} ` : ""}${routine.title}`, wide: true, confirmLabel: "Start",
      onConfirm: async () => {
        if (!shown) throw new Error(problem ?? "Fill in every slot first.");
        const started = await routineApi.start(house.name, routine.name, { params, revision: shown.routine.revision });
        notify(`Scout started (${started.id}): it gets ready, then its thread opens in the chat.`);
        onClose();
      },
      children: (
        <>
          {Object.entries(routine.params).map(([name, slot]) => <SlotField key={name} name={name} slot={slot} value={params[name]} onChange={(value) => setParams({ ...params, [name]: value })} />)}
          {problem && <p className="error" role="alert">{problem}</p>}
          {shown && (
            <FormGroup title={`What starts (revision ${shown.routine.revision})`}>
              <p className="pre-wrap">{shown.task}</p>
              <p className="hint">Network: {routineNetworkWords(shown.network)} · secrets: {shown.secrets.join(", ") || "none"}</p>
              {shown.secretProblems?.map((line) => <p key={line} className="warning">{line}</p>)}
              {shown.botProblem && <p className="hint">{shown.botProblem}</p>}
            </FormGroup>
          )}
        </>
      ),
    }} />
  );
}
