import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { parseParams, parseRoutineForm, renderTask, routineNetworkWords, slotsIn, slotWords, todayIn, type RoutineFields } from "../../src/core/routines";
import { secretHostsWords } from "../../src/core/scouts";
import { dayWords, momentWords } from "../../src/core/when";
import { api, type SecretView, type WorkspaceView } from "../api";
import { routineApi, type RoutineDraftView, type RoutineForm, type RoutineRendered, type RoutineSlot, type RoutineView } from "../scout-api";
import { Dialog, useDialog } from "./dialog";
import { CheckList, ChoiceList, Field, Fold, FormGroup, SelectField, Switch, TextAreaField, TextField } from "./fields";
import { Cell, List, ListRow, Section } from "./layout";

type Notify = (text: string, warning?: boolean) => void;

/*
 * Routines (Scouts → Routines): the owner's saved scout briefs. A bot uses one by name with slot values, and every run
 * it starts still shows its full Run card; a routine's scout works and reports only in a private place (the bot's
 * private chat with the owner, or the web chat). The owner starts one here as their own start. Bots' proposals wait
 * below, each reviewed whole before Save. One `/api` with `house routine`.
 */

/** The workspace's routines and the drafts waiting, read together and again every few seconds while shown. */
export function useRoutines(house: string) {
  const [routines, setRoutines] = useState<RoutineView[]>();
  const [drafts, setDrafts] = useState<RoutineDraftView[]>([]);
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try { const [list, waiting] = await Promise.all([routineApi.list(house), routineApi.drafts(house)]); setRoutines(list); setDrafts(waiting); setError(undefined); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Routines can't be read now"); }
  }, [house]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);
  return { routines, drafts, error, load };
}

/** A bot as the owner tells it apart: its title, and its name when that differs (two bots may share a title). */
const titleOf = (pets: WorkspaceView["pets"], name: string) => { const title = pets.find((pet) => pet.name === name)?.title; return title && title !== name ? `${title} (${name})` : name; };

/**
 * Data for one run, one name=value per line (the value as typed after its "=", spaces included; a blank line skipped).
 * A line with no name, or a name given twice, is refused (by its name, never its value): a second value under one
 * name would be dropped and then shown unmasked wherever the task holds it.
 */
export function dataOf(text: string): { values: Record<string, string> } | { problem: string } {
  const values: Record<string, string> = {};
  for (const line of text.split("\n").map((each) => each.replace(/\r$/, "")).filter((each) => each.trim())) {
    const at = line.indexOf("=");
    if (at < 1 || !line.slice(0, at).trim()) return { problem: "Data: one name=value per line." };
    const name = line.slice(0, at).trim();
    if (Object.hasOwn(values, name)) return { problem: `Data: the name ${name} is given twice.` };
    values[name] = line.slice(at + 1);
  }
  return { values };
}

/** Today where Household keeps its time (its timezone, from `/api/timezone`), this browser's until that is read. */
function useHouseholdToday(): string {
  const [zone, setZone] = useState<string>();
  useEffect(() => { void fetch("/api/timezone", { credentials: "same-origin" }).then((response) => response.json() as Promise<{ timezone?: string }>).then((body) => setZone(body.timezone), () => {}); }, []);
  return todayIn(zone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"), Date.now());
}

/** A sample day for a date blank: today when its window holds it, else the window's nearest end. */
export const sampleOffset = (slot: { from?: number; to?: number }) => (slot.from !== undefined && slot.from > 0 ? slot.from : slot.to !== undefined && slot.to < 0 ? slot.to : 0);
const botNames = (bots: RoutineView["bots"], pets: WorkspaceView["pets"]) =>
  bots.map((bot) => `${titleOf(pets, bot.name)}${bot.current ? "" : bot.state === "disabled" ? " (turned off)" : " (replaced since)"}`).join(", ") || "No bot (only you)";
const sizeWords = (size: RoutineFields["size"]) => (size && (size.cpus || size.memoryMiB) ? [size.cpus && `${size.cpus} vCPU`, size.memoryMiB && `${size.memoryMiB} MiB`].filter(Boolean).join(" · ") : "the workspace's default");
const whereWords = (placement: RoutineFields["placement"]) => (placement === "same" ? "right in the private chat" : "in its own thread, in the private chat");
const resultWords = (report: RoutineFields["report"]) => (report === "pet" ? "to you; its bot gets what you pass" : "to you only");
const slotsWords = (params: RoutineFields["params"]) => Object.entries(params).map(([name, slot]) => `${name}: ${slotWords(slot)}`).join(" · ") || "none";
/** A routine's last run, as Household writes moments everywhere (`momentWords`: English, its zone's offset). */
const lastRunWords = (iso?: string) => (iso ? momentWords(iso) : "never");

/** Routines, and bots' drafts of them: list, edit, start, review. */
export function RoutinesSection({ house, notify, editing, setEditing }: { house: WorkspaceView; notify: Notify; editing?: { form: Partial<RoutineForm>; notes: string[] }; setEditing: (value?: { form: Partial<RoutineForm>; notes: string[] }) => void }) {
  const { routines, drafts, error, load } = useRoutines(house.name);
  const dialog = useDialog();
  const [edit, setEdit] = useState<RoutineView>();
  const [start, setStart] = useState<RoutineView>();
  const [review, setReview] = useState<RoutineDraftView>();
  const remove = (routine: RoutineView) => dialog.open({
    title: `Delete routine ${routine.name}?`, body: "Bots can no longer use it. Runs already asked for or running stay as they are.", confirmLabel: "Delete", danger: true,
    onConfirm: async () => { await routineApi.remove(house.name, routine.name, routine.id, routine.revision); await load(); notify(`Routine ${routine.name} deleted`); },
  });
  return (
    <>
      <Section title="Routines" hint="Saved scout briefs with blanks a bot fills in. A routine grants nothing: each run a bot starts still shows you its full Run card, and its scout works only in your private chat with that bot (or the web chat)." actions={<button type="button" className="btn small" onClick={() => setEditing({ form: {}, notes: [] })}>New routine</button>}>
        {error && <p className="error" role="alert">{error}</p>}
        <RoutineList house={house} routines={routines} start={setStart} edit={setEdit} remove={remove} />
      </Section>
      {drafts.length > 0 && (
        <Section title="Proposed by bots" hint="Review each proposal whole before you save it. Nothing is saved until you press Save.">
          <RoutineDrafts house={house} drafts={drafts} review={setReview} />
        </Section>
      )}
      {(edit || editing) && (
        <RoutineEditor house={house} routine={edit} start={editing} onClose={() => { setEdit(undefined); setEditing(undefined); }}
          save={async (form) => {
            const saved = edit ? await routineApi.update(house.name, edit.name, form, edit.id, edit.revision) : await routineApi.create(house.name, form);
            await load(); notify(`Routine ${saved.name} saved (revision ${saved.revision})`);
          }} />
      )}
      {start && <StartRoutineDialog house={house} routine={start} notify={notify} onClose={() => { setStart(undefined); void load(); }} />}
      {review && <DraftReview house={house} draft={review} notify={notify} onClose={() => { setReview(undefined); void load(); }} />}
      {dialog.element}
    </>
  );
}

/** The routines, each with what it needs (a secret scouts may not use now, named), its bots, runs and last run. */
export function RoutineList({ house, routines, start, edit, remove }: { house: WorkspaceView; routines?: RoutineView[]; start: (routine: RoutineView) => void; edit: (routine: RoutineView) => void; remove: (routine: RoutineView) => void }) {
  return (
    <List columns="minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 0.7fr) auto" head={["Routine", "Purpose", "Bots", "Runs", ""]} empty={routines ? "No routines yet. Save one from a successful run, or write one." : "Loading…"}>
      {(routines ?? []).map((routine) => (
        <ListRow key={routine.id} actions={<>
          <button type="button" className="btn small" onClick={() => start(routine)}>Start…</button>
          <button type="button" className="text-btn plain" onClick={() => edit(routine)}>Edit</button>
          <button type="button" className="text-btn plain" onClick={() => remove(routine)}>Delete</button>
        </>}>
          <Cell lines><span className="strong ellipsis">{routine.emoji ? `${routine.emoji} ` : ""}{routine.title}</span><span className="hint mono">{routine.name} · r{routine.revision}</span></Cell>
          <Cell label="Purpose" lines={!!routine.secretProblems}>
            <span className="ellipsis" title={routine.purpose}>{routine.purpose}</span>
            <SecretAttention routine={routine} />
          </Cell>
          <Cell label="Bots"><span className="ellipsis">{botNames(routine.bots, house.pets)}</span></Cell>
          <Cell label="Runs" lines><span>{routine.runs}</span><span className="hint">last: {lastRunWords(routine.lastRun)}</span></Cell>
        </ListRow>
      ))}
    </List>
  );
}

/**
 * What a routine needs before a run can start, on one line of the owner's list: the secrets scouts may not use now, by
 * name (a bot is never told which); what to do about each a click away, so the row stays the height of its neighbours.
 */
export function SecretAttention({ routine }: { routine: Pick<RoutineView, "secretProblems" | "unavailableSecrets"> }) {
  const problems = routine.secretProblems ?? [];
  if (!problems.length) return null;
  const names = routine.unavailableSecrets ?? [];
  const what = names.length ? `${names.length === 1 ? "secret" : "secrets"} ${names.join(", ")}` : problems.length === 1 ? "a secret" : "secrets";
  return (
    <details className="attention">
      <summary className="hint danger" title={problems.join("\n")}><ChevronRight size={14} aria-hidden className="field-help-chevron" /><span>Needs attention: {what}</span></summary>
      {problems.map((problem) => <p key={problem} className="hint">{problem}</p>)}
    </details>
  );
}

/** Bots' proposals, each opened whole (`DraftReview`) before it can be saved. */
export function RoutineDrafts({ house, drafts, review }: { house: WorkspaceView; drafts: RoutineDraftView[]; review: (draft: RoutineDraftView) => void }) {
  return (
    <List columns="minmax(0, 1.2fr) minmax(0, 1.4fr) minmax(0, 0.8fr) auto" head={["Proposal", "Purpose", "From", ""]} empty="None waiting.">
      {drafts.map((draft) => (
        <ListRow key={draft.id} actions={<button type="button" className="btn small" onClick={() => review(draft)}>Review…</button>}>
          <Cell lines>
            <span className="strong ellipsis">{"new" in draft.target ? `New: ${draft.name}` : `Change: ${draft.target.name ?? "(deleted)"} (r${draft.target.revision})`}{draft.target.stale ? " · stale" : ""}</span>
            <span className="hint ellipsis">{draft.emoji ? `${draft.emoji} ` : ""}{draft.title}</span>
          </Cell>
          <Cell label="Purpose"><span className="ellipsis">{draft.purpose}</span></Cell>
          <Cell label="From"><span>{titleOf(house.pets, draft.bot)}</span></Cell>
        </ListRow>
      ))}
    </List>
  );
}

/** One row of a proposal: what it proposes, and what it is now when that differs. */
function Fact({ label, now, proposed, copied, differs }: { label: string; now?: string; proposed: string; copied?: boolean; /** Compared as values, not as the words that show them. */ differs?: boolean }) {
  const changed = now !== undefined && (differs ?? now !== proposed);
  return (
    <div className="routine-fact">
      <dt className="hint">{label}</dt>
      <dd>
        <span className={changed ? "strong" : undefined}>{proposed}</span>{copied && <span className="hint"> · copied from the run</span>}
        {changed && <div className="hint">now: {now}</div>}
      </dd>
    </div>
  );
}

const memberWords = { kept: "", added: " (added)", returning: " (a new bot under a name listed before)", off: " (replaced since: stays off until you list it again)", disabled: " (turned off for now)" } as const;

/**
 * A bot's proposal, whole, as its chat card shows it: the exact target and revision, every field with what it is now
 * (for a change), the bots by incarnation, what was copied from a run. Save and Decline act on this very proposal id.
 */
export function DraftReview({ house, draft, notify, onClose }: { house: WorkspaceView; draft: RoutineDraftView; notify: Notify; onClose: () => void }) {
  const now = draft.current;
  const copied = new Set(draft.copied ?? []);
  const members = (draft.members ?? draft.bots.map((name) => ({ name, state: "kept" as const }))).map((m) => `${titleOf(house.pets, m.name)}${memberWords[m.state]}`).join(", ") || "no bot";
  const decline = async () => { try { await routineApi.decline(house.name, draft.id); notify("Declined: nothing was saved"); } catch (error) { notify(error instanceof Error ? error.message : "It could not be declined", true); } onClose(); };
  return (
    <Dialog onClose={onClose} spec={{
      title: "new" in draft.target ? `${titleOf(house.pets, draft.bot)} proposes a new routine` : `${titleOf(house.pets, draft.bot)} proposes a change to ${draft.target.name ?? "a deleted routine"} (revision ${draft.target.revision})`,
      wide: true, confirmLabel: "Save",
      onConfirm: async () => { if (draft.target.stale) throw new Error("What it would change moved since (or its name is taken): it can't be saved. Decline it."); const saved = await routineApi.save(house.name, draft.id); notify(`Routine ${saved.name} saved (revision ${saved.revision})`); onClose(); },
      children: (
        <>
          {draft.target.stale && <p className="error" role="alert">What it would change moved since, or a routine has its name: saving it is refused.</p>}
          <dl className="routine-facts">
            <Fact label="Name" now={now?.name} proposed={draft.name} />
            <Fact label="Title" now={now ? `${now.emoji ? `${now.emoji} ` : ""}${now.title}` : undefined} proposed={`${draft.emoji ? `${draft.emoji} ` : ""}${draft.title}`} />
            <Fact label="Purpose" now={now?.purpose} proposed={draft.purpose} />
            <Fact label="Task" now={now?.task} proposed={draft.task} />
            <Fact label="Blanks" now={now ? slotsWords(now.params) : undefined} proposed={slotsWords(draft.params)} differs={now ? JSON.stringify(now.params) !== JSON.stringify(draft.params) : undefined} />
            <Fact label="Network" now={now ? routineNetworkWords(now.network) : undefined} proposed={routineNetworkWords(draft.network)} copied={copied.has("network")} />
            <Fact label="Secrets" now={now ? now.secrets.join(", ") || "none" : undefined} proposed={draft.secrets.join(", ") || "none"} copied={copied.has("secrets")} />
            <Fact label="Works" now={now ? whereWords(now.placement) : undefined} proposed={whereWords(draft.placement)} copied={copied.has("placement")} />
            <Fact label="Reports" now={now ? resultWords(now.report) : undefined} proposed={resultWords(draft.report)} copied={copied.has("report")} />
            <Fact label="Size" now={now ? sizeWords(now.size) : undefined} proposed={sizeWords(draft.size)} copied={copied.has("size")} />
            <Fact label="Who may use it" proposed={`${members}${draft.removed?.length ? ` · taken off: ${draft.removed.map((name) => titleOf(house.pets, name)).join(", ")}` : ""}`} />
          </dl>
          <p className="hint">{draft.from ? `Based on scout run ${draft.from}. ` : ""}Every run a bot starts from it still shows you its full Run card, privately.</p>
          <button type="button" className="btn" onClick={() => void decline()}>Decline</button>
        </>
      ),
    }} />
  );
}

// ---- The editor ----

const SLOT_TYPES = [
  { value: "choice", label: "A choice from a list" }, { value: "number", label: "A number" }, { value: "date", label: "A date" },
  { value: "yesno", label: "Yes or no" }, { value: "text", label: "A line of text" },
];
/** A blank as the editor holds it: its type and each setting as typed (numbers kept as text until they are complete). */
interface SlotDraft { type: RoutineSlot["type"]; values: string; min: string; max: string; decimals: string; from: string; to: string; maxLength: string }
const emptySlot: SlotDraft = { type: "text", values: "", min: "0", max: "100", decimals: "0", from: "0", to: "30", maxLength: "100" };
const slotDraftOf = (slot: RoutineSlot): SlotDraft => ({ ...emptySlot, type: slot.type,
  ...(slot.type === "choice" ? { values: slot.values.join("\n") } : {}),
  ...(slot.type === "number" ? { min: String(slot.min), max: String(slot.max), decimals: String(slot.decimals) } : {}),
  ...(slot.type === "date" ? { from: slot.from === undefined ? "" : String(slot.from), to: slot.to === undefined ? "" : String(slot.to) } : {}),
  ...(slot.type === "text" ? { maxLength: String(slot.maxLength) } : {}) });
/** A complete number typed (decimals and a minus sign as people write them), or NaN. */
const numberOf = (text: string) => (/^-?\d+(\.\d+)?$/.test(text.trim()) ? Number(text.trim()) : Number.NaN);
const slotOf = (draft: SlotDraft): RoutineSlot => {
  if (draft.type === "choice") return { type: "choice", values: draft.values.split("\n").map((each) => each.trim()).filter(Boolean) };
  if (draft.type === "number") return { type: "number", min: numberOf(draft.min), max: numberOf(draft.max), decimals: Number(draft.decimals) };
  if (draft.type === "date") return { type: "date", ...(draft.from.trim() ? { from: numberOf(draft.from) } : {}), ...(draft.to.trim() ? { to: numberOf(draft.to) } : {}) };
  if (draft.type === "yesno") return { type: "yesno" };
  return { type: "text", maxLength: numberOf(draft.maxLength) };
};

/** Who may use a routine, as the owner chooses it: every enabled bot now, these bots, or no bot (only the owner). */
type BotsMode = "all" | "these" | "none";

/** A routine's fields as the editor holds them, and the form they make (`formOf`). */
export interface EditorText {
  name: string; title: string; emoji: string; purpose: string; task: string; slots: Record<string, SlotDraft>;
  network?: "open" | "limited"; hosts: string; secrets: string[]; report: "owner" | "pet"; placement: "thread" | "same"; cpus: string; memory: string;
  botsMode: BotsMode; bots: string[];
}
/**
 * The form the editor sends: every blank the task names, with its settings; the network only as chosen (none chosen
 * is an error, never the open internet); the bots exactly as chosen (every enabled bot is the list of them now, none is
 * an empty list).
 */
export function formOf(text: EditorText, enabled: readonly string[]): RoutineForm {
  if (!text.network) throw new Error("Network: choose the open internet or the hosts it may reach.");
  const size = { ...(text.cpus.trim() ? { cpus: numberOf(text.cpus) } : {}), ...(text.memory.trim() ? { memoryMiB: numberOf(text.memory) } : {}) };
  return {
    name: text.name.trim(), title: text.title.trim(), ...(text.emoji.trim() ? { emoji: text.emoji.trim() } : {}), purpose: text.purpose.trim(), task: text.task,
    params: Object.fromEntries(slotsIn(text.task).map((name) => [name, slotOf(text.slots[name] ?? emptySlot)])),
    network: text.network === "open" ? "open" : text.hosts.split(/[\s,]+/).map((each) => each.trim()).filter(Boolean), secrets: [...text.secrets],
    report: text.report, placement: text.placement, ...(Object.keys(size).length ? { size } : {}),
    bots: text.botsMode === "all" ? [...enabled] : text.botsMode === "none" ? [] : [...text.bots],
  };
}
const textOf = (form: Partial<RoutineForm>, bots: { mode: BotsMode; names: string[] }): EditorText => ({
  name: form.name ?? "", title: form.title ?? "", emoji: form.emoji ?? "", purpose: form.purpose ?? "", task: form.task ?? "",
  slots: Object.fromEntries(Object.entries(form.params ?? {}).map(([name, slot]) => [name, slotDraftOf(slot)])),
  // Only a network the form has: a run that recorded none leaves it for the owner to choose.
  ...(form.network === undefined ? {} : { network: Array.isArray(form.network) ? "limited" as const : "open" as const }), hosts: Array.isArray(form.network) ? form.network.join("\n") : "",
  secrets: form.secrets ?? [], report: form.report ?? "owner", placement: form.placement ?? "thread", cpus: form.size?.cpus ? String(form.size.cpus) : "", memory: form.size?.memoryMiB ? String(form.size.memoryMiB) : "",
  botsMode: bots.mode, bots: bots.names,
});

/** A sample value for each blank, for the preview (the first choice, the lowest number, the window's first day…). */
function sampleParams(params: RoutineFields["params"], today: string): Record<string, unknown> {
  const day = (from?: number) => { const [y, m, d] = today.split("-").map(Number) as [number, number, number]; return new Date(Date.UTC(y, m - 1, d + (from ?? 0))).toISOString().slice(0, 10); };
  return Object.fromEntries(Object.entries(params).map(([name, slot]) => [name, slot.type === "choice" ? slot.values[0] : slot.type === "number" ? slot.min : slot.type === "date" ? day(sampleOffset(slot)) : slot.type === "yesno" ? false : "…"]));
}

/** The sample values a preview filled in, each by its blank: "date = 2027-01-01 · passengers = 1". */
export const sampleWords = (samples: Record<string, unknown>) => Object.entries(samples).map(([name, value]) => `${name} = ${typeof value === "boolean" ? (value ? "yes" : "no") : String(value)}`).join(" · ");

/** One blank's settings, as its type takes them. */
function SlotRow({ name, draft, onChange }: { name: string; draft: SlotDraft; onChange: (next: SlotDraft) => void }) {
  const set = (change: Partial<SlotDraft>) => onChange({ ...draft, ...change });
  return (
    <div className="routine-slot">
      <SelectField label={`{${name}}`} value={draft.type} onChange={(type) => set({ type: type as SlotDraft["type"] })} options={SLOT_TYPES} />
      {draft.type === "choice" && <TextAreaField label="Its choices, one per line" value={draft.values} onChange={(values) => set({ values })} rows={3} />}
      {draft.type === "number" && <div className="routine-slot-grid">
        <TextField label="From" value={draft.min} onChange={(min) => set({ min })} inputMode="decimal" />
        <TextField label="To" value={draft.max} onChange={(max) => set({ max })} inputMode="decimal" />
        <SelectField label="Decimals" value={draft.decimals} onChange={(decimals) => set({ decimals })} options={[{ value: "0", label: "Whole" }, { value: "1", label: "1" }, { value: "2", label: "2" }]} />
      </div>}
      {draft.type === "date" && <div className="routine-slot-grid">
        <TextField label="From (days from today)" value={draft.from} onChange={(from) => set({ from })} inputMode="decimal" hint="Empty: any day" />
        <TextField label="To (days from today)" value={draft.to} onChange={(to) => set({ to })} inputMode="decimal" />
      </div>}
      {draft.type === "text" && <TextField label="Longest (characters)" value={draft.maxLength} onChange={(maxLength) => set({ maxLength })} inputMode="numeric" />}
    </div>
  );
}

/** The workspace's secrets, for the checklist: those scouts may use, and any the routine names that they may not (said). */
function useSecrets(house: string) {
  const [secrets, setSecrets] = useState<SecretView[]>([]);
  useEffect(() => { void api.secrets(house).then(setSecrets, () => setSecrets([])); }, [house]);
  return secrets;
}

/**
 * A routine's editor: new (from scratch, or from a run's prefill), or an edit of one at its id and revision. The blanks
 * come from the task's {names}, each with a type and its settings; secrets are picked from those scouts may use; the
 * network is chosen, never assumed; a live preview shows the task filled in with sample values and what its card says.
 */
export function RoutineEditor({ house, routine, start, onClose, save }: { house: WorkspaceView; routine?: RoutineView; start?: { form: Partial<RoutineForm>; notes: string[] }; onClose: () => void; save: (form: RoutineForm) => Promise<void> }) {
  const enabled = house.pets.filter((pet) => pet.enabled !== false);
  const secrets = useSecrets(house.name);
  const [text, setText] = useState<EditorText>(() => {
    // Listed as it is: a bot turned off for now stays checked; one replaced since is left for the owner to check again.
    if (routine) return textOf({ ...routine, bots: [] }, { mode: routine.bots.length ? "these" : "none", names: routine.bots.filter((bot) => bot.current || bot.state === "disabled").map((bot) => bot.name) });
    const named = start?.form.bots;
    return textOf(start?.form ?? {}, named ? { mode: named.length ? "these" : "none", names: [...named] } : { mode: "all", names: [] });
  });
  const set = (change: Partial<EditorText>) => setText({ ...text, ...change });
  const slotNames = slotsIn(text.task);
  const stale = routine?.bots.filter((bot) => !bot.current && bot.state !== "disabled") ?? [];
  const turnedOff = routine?.bots.filter((bot) => bot.state === "disabled").map((bot) => bot.name) ?? [];
  const today = useHouseholdToday();
  // The live check and preview: the same parser and rendering Household uses, on what is typed now.
  const preview = useMemo(() => {
    try {
      const form = formOf(text, enabled.map((pet) => pet.name));
      parseRoutineForm(form);
      const samples = sampleParams(form.params, today);
      return { task: renderTask(form.task, parseParams(form.params, samples, today)), form, samples };
    } catch (error) { return { problem: error instanceof Error ? error.message.replace(/^✖ /, "") : "Check the form" }; }
  }, [text, today, enabled]);
  const usable = secrets.filter((secret) => secret.scouts === "on");
  const unavailable = text.secrets.filter((name) => !usable.some((secret) => secret.name === name));
  return (
    <Dialog onClose={onClose} spec={{
      title: routine ? `Edit routine ${routine.name}` : "New routine", wide: true, confirmLabel: "Save",
      onConfirm: async () => { if ("problem" in preview) throw new Error(preview.problem); await save(preview.form); onClose(); },
      children: (
        <>
          {start?.notes.map((line) => <p key={line} className="hint danger">{line}</p>)}
          <TextField label="Name" value={text.name} onChange={(name) => set({ name })} mono hint="What a bot calls it: lowercase letters, digits and dashes." />
          <div className="routine-slot-grid">
            <TextField label="Title" value={text.title} onChange={(title) => set({ title })} />
            <TextField label="Emoji" value={text.emoji} onChange={(emoji) => set({ emoji })} />
          </div>
          <TextField label="Purpose" value={text.purpose} onChange={(purpose) => set({ purpose })} hint="One line a bot chooses it by." />
          <TextAreaField label="Task" value={text.task} onChange={(task) => set({ task })} rows={5} hint="The brief. Write {date}, {city}… where each run's value goes: each becomes a blank below. At most 10 lines and 1000 characters besides its blanks." />
          <FormGroup title={slotNames.length ? "Blanks" : "Blanks (none yet: write {name} in the task)"}>
            {slotNames.map((name) => <SlotRow key={name} name={name} draft={text.slots[name] ?? emptySlot} onChange={(next) => set({ slots: { ...text.slots, [name]: next } })} />)}
          </FormGroup>
          <ChoiceList label="Network" value={text.network ?? ""} onChange={(network) => set({ network: network as EditorText["network"] })} options={[
            { value: "open", label: "Open internet", description: "Any public host, on ports 443 and 80." },
            { value: "limited", label: "Only these hosts", description: "host, host:port or *.domain; public addresses only." },
          ]} />
          {text.network === "limited" && <TextAreaField label="Hosts" value={text.hosts} onChange={(hosts) => set({ hosts })} rows={3} mono />}
          <CheckList label="Secrets, filled in only on their hosts" options={[...usable.map((secret) => ({ value: secret.name, label: `${secret.name} → ${secret.hosts.join(", ")}` })), ...unavailable.map((name) => ({ value: name, label: `${name} (scouts may not use it now: a run fails until you allow it)` }))]}
            checked={text.secrets} onToggle={(name) => set({ secrets: text.secrets.includes(name) ? text.secrets.filter((each) => each !== name) : [...text.secrets, name] })} empty="None: turn on “Scouts may use” for a secret in Secrets." />
          <FormGroup title="Where it works and reports">
            <p className="hint">A routine's scout works only in a private place: your private chat with the bot that starts it, or the web chat. Never a group.</p>
            <SelectField label="Where" value={text.placement} onChange={(placement) => set({ placement: placement as EditorText["placement"] })} options={[{ value: "thread", label: "In its own thread, in the private chat" }, { value: "same", label: "Right in the private chat" }]} />
            <SelectField label="Its result" value={text.report} onChange={(report) => set({ report: report as EditorText["report"] })} options={[{ value: "owner", label: "To you only" }, { value: "pet", label: "To you, and to its bot what you pass" }]} />
          </FormGroup>
          <FormGroup title="Size (empty: the workspace's default)">
            <div className="routine-slot-grid">
              <TextField label="CPU" value={text.cpus} onChange={(cpus) => set({ cpus })} inputMode="numeric" />
              <TextField label="Memory (MiB)" value={text.memory} onChange={(memory) => set({ memory })} inputMode="numeric" />
            </div>
          </FormGroup>
          <ChoiceList label="Who may use it" value={text.botsMode} onChange={(botsMode) => set({ botsMode: botsMode as BotsMode })} options={[
            { value: "all", label: "Every enabled bot now", description: enabled.map((pet) => pet.title).join(", ") || "none" },
            { value: "these", label: "Only these bots" },
            { value: "none", label: "No bot", description: "Only you start it." },
          ]} />
          {text.botsMode === "these" && <CheckList label="Bots" options={[...enabled.map((pet) => ({ value: pet.name, label: `${titleOf(house.pets, pet.name)}${stale.some((bot) => bot.name === pet.name) ? " (the one listed was replaced since: check to list this one)" : ""}` })), ...turnedOff.map((name) => ({ value: name, label: `${titleOf(house.pets, name)} (turned off for now: stays listed)` }))]} checked={text.bots} onToggle={(name) => set({ bots: text.bots.includes(name) ? text.bots.filter((each) => each !== name) : [...text.bots, name] })} />}
          <FormGroup title="Preview">
            {"problem" in preview ? <p className="hint danger">{preview.problem}</p> : (
              <div className="routine-preview">
                <p className="hint">🔁 Household routine: {preview.form.name} · on every Run card a bot's run shows you, then:</p>
                <p className="pre-wrap">{preview.task}</p>
                <p className="hint">🌐 {routineNetworkWords(preview.form.network)} · 🔑 {preview.form.secrets.join(", ") || "no secrets"} · works {whereWords(preview.form.placement)} · reports {resultWords(preview.form.report)}</p>
                {Object.keys(preview.samples).length > 0 && <p className="hint">Sample values: {sampleWords(preview.samples)}</p>}
              </div>
            )}
          </FormGroup>
        </>
      ),
    }} />
  );
}

// ---- The owner's start ----

/** One blank's input on the owner's start, as its type takes it: a number kept as typed, a date from a picker. */
function SlotInput({ name, slot, value, onChange, today }: { name: string; slot: RoutineSlot; value: string | boolean | undefined; onChange: (value: string | boolean) => void; today: string }) {
  const id = useId();
  // Labelled in words; its {name}, as the task and bots write it, first in the hint.
  const label = blankLabel(name);
  const hint = `{${name}} · ${slot.type === "date" ? dateWindowWords(slot, today) : slotWords(slot)}`;
  if (slot.type === "choice") return <SelectField label={label} hint={`{${name}}`} value={typeof value === "string" ? value : ""} onChange={onChange} options={[{ value: "", label: "Choose…" }, ...slot.values.map((each) => ({ value: each, label: each }))]} />;
  if (slot.type === "yesno") return <Switch label={`${label} ({${name}})`} on={value === true} onChange={onChange} />;
  if (slot.type === "date") return <Field id={id} label={label} hint={hint}><input id={id} type="date" className="control" value={typeof value === "string" ? value : ""} min={dayAt(today, slot.from)} max={dayAt(today, slot.to)} onChange={(event) => onChange(event.target.value)} /></Field>;
  return <TextField label={label} hint={hint} value={typeof value === "string" ? value : ""} inputMode={slot.type === "number" ? "decimal" : undefined} onChange={onChange} />;
}

/** A blank's name in words, for its label: "time_of_day" and "timeOfDay" read "Time of day". */
export function blankLabel(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : name;
}

/** The day `offset` days from `today` (YYYY-MM-DD, Household's), as a date input takes it; undefined for none. */
const dayAt = (today: string, offset?: number) => { if (offset === undefined) return undefined; const [y, m, d] = today.split("-").map(Number) as [number, number, number]; return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10); };

/**
 * A date blank's window as the owner picks from it, in the days themselves («1 Jan 2027»: the words Household writes
 * dates in), never a format the browser's picker does not show.
 */
export function dateWindowWords(slot: { from?: number; to?: number }, today: string): string {
  const day = (offset: number) => `${dayWords(`${dayAt(today, offset)!}T00:00:00Z`, "UTC")}${offset === 0 ? " (today)" : ""}`;
  if (slot.from === undefined && slot.to === undefined) return "any day";
  if (slot.to === undefined) return `a day from ${day(slot.from!)} on`;
  if (slot.from === undefined) return `a day up to ${day(slot.to)}`;
  return `a day from ${day(slot.from)} to ${day(slot.to)}`;
}

/**
 * What an owner's start changes of the routine as opened (the same revision it is bound to): only the fields actually
 * changed; an empty size field is the routine's own, never a change.
 */
export function overridesOf(routine: Pick<RoutineView, "secrets" | "size">, override: { secrets: string[]; cpus: string; memory: string }): { secrets?: string[]; cpus?: number; memoryMiB?: number } {
  const secrets = JSON.stringify([...override.secrets].sort()) !== JSON.stringify([...routine.secrets].sort());
  const cpus = override.cpus.trim() !== "" && override.cpus.trim() !== String(routine.size?.cpus ?? "");
  const memory = override.memory.trim() !== "" && override.memory.trim() !== String(routine.size?.memoryMiB ?? "");
  return { ...(secrets ? { secrets: [...override.secrets] } : {}), ...(cpus ? { cpus: numberOf(override.cpus) } : {}), ...(memory ? { memoryMiB: numberOf(override.memory) } : {}) };
}
/** Whether a preview is of the very routine and revision a Start dialog opened (its defaults are that revision's). */
export const sameRoutine = (routine: Pick<RoutineView, "id" | "revision">, preview: Pick<RoutineRendered, "routine">) => preview.routine.id === routine.id && preview.routine.revision === routine.revision;

/** The preview Start may use: only one made for exactly the inputs on screen now (`key`), never an earlier one still shown. */
export function currentPreview<T extends { key: string }>(shown: T | undefined, key: string): T | undefined { return shown?.key === key ? shown : undefined; }

/** The blanks as the server takes them: a number only once it is complete (else left as typed, and refused there). */
export function paramsOf(routine: Pick<RoutineView, "params">, values: Record<string, string | boolean>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(routine.params).flatMap(([name, slot]): [string, unknown][] => {
    const value = values[name];
    if (value === undefined || value === "") return [];
    if (slot.type === "number" && typeof value === "string") { const number = numberOf(value); return [[name, Number.isNaN(number) ? value : number]]; }
    return [[name, value]];
  }));
}

/**
 * The owner's own start of a routine: its blanks and data, the bot it opens beside, then the request as Household
 * renders it (data masked) and where it would work, privately, before Start. Start sends exactly what that preview was
 * made for, bound to the routine's id and revision and to that place; changing its secrets or size makes it the
 * owner's own manual run of the task.
 */
export function StartRoutineDialog({ house, routine, notify, onClose }: { house: WorkspaceView; routine: RoutineView; notify: Notify; onClose: () => void }) {
  const bots = house.pets.filter((pet) => pet.enabled !== false);
  const secrets = useSecrets(house.name).filter((secret) => secret.scouts === "on");
  const [values, setValues] = useState<Record<string, string | boolean>>(() => Object.fromEntries(Object.entries(routine.params).filter(([, slot]) => slot.type === "yesno").map(([name]) => [name, false])));
  const [data, setData] = useState("");
  const [pet, setPet] = useState(bots.find((each) => routine.bots.some((bot) => bot.name === each.name && bot.current))?.name ?? bots[0]?.name ?? "");
  const [override, setOverride] = useState<{ secrets: string[]; cpus: string; memory: string }>({ secrets: [...routine.secrets], cpus: routine.size?.cpus ? String(routine.size.cpus) : "", memory: routine.size?.memoryMiB ? String(routine.size.memoryMiB) : "" });
  const [shown, setShown] = useState<{ key: string; preview?: RoutineRendered; problem?: string }>();
  const today = useHouseholdToday();
  const parsedData = useMemo(() => dataOf(data), [data]);
  const dataValues = "values" in parsedData ? parsedData.values : {};
  const params = paramsOf(routine, values);
  // The exact inputs a preview is for: Start takes only a preview made for what is on screen now.
  const key = JSON.stringify([params, dataValues, pet]);
  // No preview, and no start, while the data is malformed (a line with no name, a name given twice).
  const complete = Object.keys(routine.params).every((name) => params[name] !== undefined) && "values" in parsedData;
  useEffect(() => {
    let active = true;
    if (!complete) { setShown(undefined); return () => { active = false; }; }
    setShown({ key: "" });
    // What the preview is asked for is read from `key` itself: it is made for exactly those inputs.
    const [forParams, forValues, forPet] = JSON.parse(key) as [Record<string, unknown>, Record<string, string>, string];
    void routineApi.render(house.name, routine.name, { params: forParams, values: forValues, pet: forPet }).then((preview) => { if (active) setShown({ key, preview }); }, (error: unknown) => { if (active) setShown({ key, problem: error instanceof Error ? error.message : "It can't be rendered" }); });
    return () => { active = false; };
  }, [house.name, routine.name, key, complete]);
  const current = currentPreview(shown, key);
  const destination = current?.preview?.destination;
  const overrides = overridesOf(routine, override);
  const manual = Object.keys(overrides).length > 0;
  const unavailableChosen = override.secrets.filter((name) => !secrets.some((secret) => secret.name === name));
  return (
    <Dialog onClose={onClose} spec={{
      title: `Start ${routine.emoji ? `${routine.emoji} ` : ""}${routine.title}`, wide: true, confirmLabel: "Start",
      onConfirm: async () => {
        if ("problem" in parsedData) throw new Error(parsedData.problem);
        if (!complete) throw new Error("Fill in every blank first.");
        if (!current?.preview) throw new Error(current?.problem ?? "Wait for the preview: Start runs exactly what it shows.");
        // The defaults here (its secrets, its size) are the revision this dialog opened: a newer one is looked at anew.
        if (!sameRoutine(routine, current.preview)) throw new Error("This routine changed since you opened Start: close this and open Start again.");
        if (!destination || "problem" in destination) throw new Error(destination && "problem" in destination ? destination.problem : "Where it would work can't be told now.");
        const started = await routineApi.start(house.name, routine.name, { id: routine.id, revision: current.preview.routine.revision, destination: destination.publicOrigin, pet: destination.bot, params, ...(Object.keys(dataValues).length ? { values: dataValues } : {}),
          ...overrides });
        const where = started.secrets?.length ? ` Secrets: ${started.secrets.map(secretHostsWords).join("; ")}.` : "";
        notify(`Scout started${started.manual ? " (your own manual run)" : ""}: it gets ready, then works in ${destination.place}.${where}`, started.secrets?.some((secret) => secret.unusable.length > 0));
        onClose();
      },
      children: (
        <>
          {bots.length > 1 && <SelectField label="Beside bot" value={pet} onChange={setPet} options={bots.map((each) => ({ value: each.name, label: each.title }))} />}
          {Object.entries(routine.params).map(([name, slot]) => <SlotInput key={name} name={name} slot={slot} value={values[name]} today={today} onChange={(value) => setValues({ ...values, [name]: value })} />)}
          <TextAreaField label="Data for this run" hint="name=value, one per line: put inside its VM, in memory, for this run only; masked wherever the task shows it." value={data} onChange={setData} rows={2} secret mono />
          <Fold summary={manual ? "Secrets and size (changed: this is your own manual run)" : "Secrets and size"}>
            <p className="hint">Changing these makes this start your own manual run of the task, not the routine's.</p>
            <CheckList label="Secrets" options={[...secrets.map((secret) => ({ value: secret.name, label: `${secret.name} → ${secret.hosts.join(", ")}` })), ...unavailableChosen.map((name) => ({ value: name, label: `${name} (scouts may not use it now: uncheck it to start without it)` }))]} checked={override.secrets} onToggle={(name) => setOverride({ ...override, secrets: override.secrets.includes(name) ? override.secrets.filter((each) => each !== name) : [...override.secrets, name] })} />
            <div className="routine-slot-grid">
              <TextField label="CPU" value={override.cpus} onChange={(cpus) => setOverride({ ...override, cpus })} inputMode="numeric" hint="Empty: the routine's" />
              <TextField label="Memory (MiB)" value={override.memory} onChange={(memory) => setOverride({ ...override, memory })} inputMode="numeric" hint="Empty: the routine's" />
            </div>
          </Fold>
          {"problem" in parsedData && <p className="error" role="alert">{parsedData.problem}</p>}
          <FormGroup title={current?.preview ? `What starts (revision ${current.preview.routine.revision})` : "What starts"}>
            {!complete ? <p className="hint">Fill in every blank to see it.</p> : !current ? <p className="hint">Rendering…</p> : current.problem ? <p className="error" role="alert">{current.problem}</p> : current.preview && (
              <>
                <p className="pre-wrap">{current.preview.task}</p>
                <p className="hint">Network: {routineNetworkWords(current.preview.network)} · secrets: {(manual ? override.secrets : current.preview.secrets).join(", ") || "none"}{current.preview.masked ? " · your data is masked in the task" : ""}</p>
                {destination && ("problem" in destination ? <p className="error">{destination.problem}</p> : <p className="hint">Works in {destination.place}, beside {destination.title}: privately, never in a group.</p>)}
                {!manual && current.preview.secretProblems?.map((line) => <p key={line} className="hint danger">{line}</p>)}
                {current.preview.botProblem && <p className="hint">{current.preview.botProblem}</p>}
              </>
            )}
          </FormGroup>
        </>
      ),
    }} />
  );
}
