import { useCallback, useEffect, useMemo, useState } from "react";
import { gib, type HostCapacity } from "../../src/core/resources";
import { houseFeatures } from "../../src/core/house-features";
import { richNodes } from "../../src/core/rich-text";
import { secretHostsWords } from "../../src/core/scouts";
import { api, type HarnessView, type WorkspaceView, type KeyView, type SecretView } from "../api";
import { dataOf, RoutinesSection } from "./routines";
import { routineApi, type RoutineForm, scoutApi, type OldScoutsView, type OldScoutsWorkspace, type Revised, type ScoutHarness, type ScoutLimits, type ScoutPlace, type ScoutRunView, type ScoutStart } from "../scout-api";
import { botPath, workspacePath } from "../router";
import { Dialog, useDialog } from "./dialog";
import { CheckList, ChoiceList, FormGroup, SelectField, StepperField, TextAreaField } from "./fields";
import { FeatureOff } from "./workspace";
import { Cell, FormGrid, List, ListRow, Page, Section } from "./layout";
import { Link } from "./link";
import { keysFor, useHarnessForm } from "./bots";
import { ChatNodes, householdLines, PlainText } from "./chat-body";
import { FreeLink } from "./workspace-resources";

type Notify = (text: string, warning?: boolean) => void;
const done = (run: ScoutRunView) => ["done", "failed", "cancelled"].includes(run.status);
const ago = (value?: string) => {
  if (!value) return "Not started";
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  return minutes < 1 ? "Just now" : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`;
};

/** A run's state for people: a dot's tone and a word (its outcome once it is over). */
export function runState(run: ScoutRunView): { tone: string; label: string } {
  if (run.stage === "preparing") return { tone: "busy", label: "Getting ready" };
  if (run.status === "waiting_approval") return { tone: "busy", label: "Waiting for approval" };
  if (run.status === "failed" && run.startFailure) return { tone: "danger", label: `Could not start: ${run.startFailure}` };
  if (run.status === "waiting_owner") return { tone: "busy", label: "Waiting for you" };
  if (run.status === "running") return { tone: "busy", label: "Working" };
  if (run.status === "cancelled") return { tone: "off", label: "Stopped" };
  if (run.outcome === "success" || (run.status === "done" && !run.outcome)) return { tone: "idle", label: "Succeeded" };
  if (run.outcome === "blocked") return { tone: "busy", label: "Blocked" };
  if (run.outcome === "failed" || run.status === "failed") return { tone: "danger", label: "Failed" };
  return { tone: "busy", label: run.status.replaceAll("_", " ") };
}

/** How long a run took: "40 s", "15 min", "1 h 5 min". */
const took = (run: ScoutRunView) => {
  if (!run.startedAt || !run.endedAt) return undefined;
  const seconds = Math.max(1, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
};

type Resources = { cpus: number; memoryMiB: number };

/** The scouts' harness as people call it («Codex»), with its model when one is set. */
export const harnessWords = (agent: ScoutHarness | null, agents: readonly Pick<HarnessView, "name" | "label">[]) =>
  agent ? [agents.find((each) => each.name === agent.agent)?.label ?? agent.agent, agent.model].filter(Boolean).join(" · ") : "no harness";

interface ScoutPageProps {
  house: WorkspaceView;
  agents: HarnessView[];
  keys: KeyView[];
  refresh: () => Promise<void>;
  notify: Notify;
}

const OFF_TEXT = "Bots cannot start scouts. Past runs stay here.";

/** What the Scouts page shows: the runs, the harness and default size, the old scouts of this workspace. */
export interface ScoutPageView { runs: ScoutRunView[]; agent: Revised<ScoutHarness> | null; limits: Revised<ScoutLimits>; old: OldScoutsWorkspace | null }

/** The workspace's runs, harness and default size, polled while the page is open; its old scouts, read once. */
function useScouts(house: WorkspaceView, initial?: ScoutPageView) {
  const [view, setView] = useState(initial);
  const [error, setError] = useState<string>();
  const enabled = houseFeatures(house).scouts;
  const read = useCallback(async (): Promise<ScoutPageView> => {
    const [runs, agent, limits, legacy] = await Promise.all([scoutApi.runs(house.name), scoutApi.agent(house.name), scoutApi.limits(house.name), scoutApi.legacy().catch(() => undefined)]);
    return { runs, agent, limits, old: legacy?.workspaces.find((each) => each.workspace === house.name) ?? null };
  }, [house.name]);
  const load = useCallback(async () => { setView(await read()); setError(undefined); }, [read]);
  useEffect(() => {
    let active = true;
    const poll = () => read().then(next => { if (active) { setView(next); setError(undefined); } }, e => active && setError(e.message));
    void poll();
    if (!enabled) return () => { active = false; };
    const timer = setInterval(poll, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [read, enabled]);
  return { view, error, load, enabled };
}

/**
 * Scouts: the one standard scout bots start for a task, each run approved on its Run card; what runs now, what ran,
 * the harness and default size (Settings), and the owner's own start. Earlier releases' scouts are listed, inert.
 */
export function ScoutsPage({ house, agents, keys, refresh, notify, initial }: ScoutPageProps & { host?: HostCapacity; initial?: ScoutPageView }) {
  const { view, error, load, enabled } = useScouts(house, initial);
  const [settings, setSettings] = useState(false);
  const [starting, setStarting] = useState(false);
  const [all, setAll] = useState(false);
  // "Save as routine" on a run: the routine editor, prefilled from that run (nothing saved until Save).
  const [routineFrom, setRoutineFrom] = useState<{ form: Partial<RoutineForm>; notes: string[] }>();
  const saveAsRoutine = (run: ScoutRunView) => { void routineApi.prefill(house.name, run.id).then(setRoutineFrom, (error: unknown) => notify(error instanceof Error ? error.message : "That run can't be read now", true)); };
  if (!enabled) return <Page title="Scouts"><FeatureOff house={house.name} text={OFF_TEXT} />{view?.old && <OldScouts old={view.old} />}</Page>;
  const running = (view?.runs ?? []).filter(run => !done(run));
  // The API lists runs oldest first: the recent ones are the newest, first (as `house scout runs` shows them).
  const ended = (view?.runs ?? []).filter(done).reverse();
  const shown = all ? ended : ended.slice(0, 5);
  return (
    <Page title="Scouts" actions={<><button type="button" className="btn" disabled={!view} onClick={() => setSettings(true)}>Settings</button><button type="button" className="btn primary" disabled={!view?.agent} onClick={() => setStarting(true)}>Start a scout</button></>}>
      {error && <p className="error" role="alert">{error}</p>}
      {view && !view.agent && (
        <div className="banner danger" role="alert">
          Scouts have no harness yet: bots cannot start one. <button type="button" className="text-btn" onClick={() => setSettings(true)}>Choose one in Settings</button>
        </div>
      )}
      {!view ? !error && <p className="hint">Loading…</p> : (
        <>
          <Section>
            <p className="hint">A scout is a separate agent in a disposable VM, with a browser, base tools and no context about you. A bot writes the brief and asks; you see the task, the network, the secrets and the data on a Run card, and press Run. It reports to you in its own thread; its bot gets only its status, and its report if you pass it.</p>
            <p className="hint">Runs on {harnessWords(view.agent, agents)} · {view.limits.cpus} vCPU · {gib(view.limits.memoryMiB)} by default.</p>
          </Section>
          {running.length > 0 ? (
            <Section title="Running" hint={<>{running.length} running{house.resources && <> · <FreeLink house={house} /> for more, shared with sideworkers</>}.</>}>
              <ScoutRuns house={house.name} pets={house.pets} runs={running} running refresh={load} />
            </Section>
          ) : (
            <Section><p className="blank-line"><span><span className="dot off" /> None running{house.resources && <> · <FreeLink house={house} /> to start one</>}</span></p></Section>
          )}
          {ended.length > 0 && (
            <Section title="Recent runs" actions={ended.length > 5 && <button type="button" className="text-btn" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${ended.length}`}</button>}>
              <ScoutRuns house={house.name} pets={house.pets} runs={shown} refresh={load} saveAsRoutine={saveAsRoutine} />
            </Section>
          )}
          <RoutinesSection house={house} notify={notify} editing={routineFrom} setEditing={setRoutineFrom} />
          {view.old && <OldScouts old={view.old} />}
        </>
      )}
      {settings && view && (
        <ScoutSettingsDialog view={view} agents={agents} keys={keysFor(keys, house.name)} onClose={() => setSettings(false)}
          save={async (limits, agent, seen) => {
            // One save: a change made since to either refuses both, nothing saved (the dialog stays open to say so).
            await scoutApi.saveSettings(house.name, { limits, ...(seen.limits === undefined ? {} : { limitsRevision: seen.limits }), ...(agent ? { agent, ...(seen.agent === undefined ? {} : { agentRevision: seen.agent }) } : {}) });
            await load(); await refresh(); notify("Scout settings saved");
          }} />
      )}
      {starting && view && (
        <StartScoutDialog house={house} limits={view.limits} onClose={() => setStarting(false)}
          start={(value) => startScout(() => scoutApi.start(house.name, value), load, notify)} />
      )}
    </Page>
  );
}

/**
 * The owner's own start: once the start is answered (201) it is done, said with where each secret fills in, and the
 * dialog closes; the list read again after it is its own matter, its failure said apart, never as a start that failed
 * (which would invite a second start of the same task).
 */
export async function startScout(start: () => Promise<{ secrets?: { name: string; hosts: string[]; unusable: string[] }[] }>, load: () => Promise<void>, notify: Notify): Promise<void> {
  const started = await start();
  const [text, short] = startedWords(started.secrets ?? []);
  notify(text, short);
  // Said again with the start's own words, so a failed read never hides where its secrets fill in.
  void load().catch((error: unknown) => notify(`${text} The list of runs can't be read now (${error instanceof Error ? error.message : "an error"}): it shows with the next read.`, true));
}

/**
 * What the owner's own start says (no card for it), as `house scout run` says it: where each secret is filled in (a
 * warning when one is not on all its hosts), and where its thread opens.
 */
export function startedWords(secrets: readonly { name: string; hosts: string[]; unusable: string[] }[]): [string, boolean] {
  const where = secrets.length ? ` Secrets: ${secrets.map(secretHostsWords).join("; ")}.` : "";
  return [`Scout started: it gets ready, then its thread opens in the chat.${where}`, secrets.some((secret) => secret.unusable.length > 0)];
}

/** Earlier releases' scouts of this workspace, inert since v0.29: names and counts only. */
export function OldScouts({ old }: { old: OldScoutsWorkspace }) {
  const { counts } = old;
  return (
    <Section title="Old scouts (inactive since v0.29)" hint="Kept as they were, unused: bots can't start them, and nothing runs. Going back to v0.28 finds them as they were.">
      <ul className="plain-list">
        {old.scouts.length > 0 && <li>Named scouts ({counts.scouts}): {old.scouts.join(", ")}{counts.routineLists ? `; ${counts.routineLists} with a routine list` : ""}</li>}
        {old.capabilities.length > 0 && <li>Capabilities ({counts.capabilities}): {old.capabilities.join(", ")}</li>}
        {counts.drafts > 0 && <li>Drafts from bots: {counts.drafts}</li>}
        {counts.skillsFolders > 0 && <li>Capability skills folders: {counts.skillsFolders}</li>}
      </ul>
    </Section>
  );
}

/** The one-time notice of earlier releases' scouts, until the owner dismisses it: in the shell, on every page. */
export function OldScoutsNotice() {
  const [view, setView] = useState<OldScoutsView>();
  useEffect(() => { void scoutApi.legacy().then(setView, () => {}); }, []);
  if (!view?.notice) return null;
  return <OldScoutsNoticeView lines={view.notice.lines} onDismiss={() => void scoutApi.dismissLegacy().then(() => setView({ ...view, notice: null }), () => {})} />;
}

/** The notice itself: its paragraphs one under another, then Dismiss (`.banner.stacked`: it fits a phone's width). */
export function OldScoutsNoticeView({ lines, onDismiss }: { lines: readonly string[]; onDismiss: () => void }) {
  return (
    <div className="shell-notice">
      <div className="banner stacked" role="status">
        {lines.map((line) => <p key={line}>{line}</p>)}
        <button type="button" className="btn small" onClick={onDismiss}>Dismiss</button>
      </div>
    </div>
  );
}

export function ScoutRuns({ house, pets = [], runs, running = false, refresh, saveAsRoutine }: {
  house: string;
  /** "Save as routine" on a run that succeeded: the routine editor, prefilled from it. */
  saveAsRoutine?: (run: ScoutRunView) => void;
  /** The workspace's bots, to name the one that called each run. */
  pets?: WorkspaceView["pets"];
  runs: ScoutRunView[];
  running?: boolean;
  refresh: () => Promise<void>;
}) {
  const dialog = useDialog();
  const [report, setReport] = useState<ScoutRunView>();
  const stop = (run: ScoutRunView) =>
    dialog.open({
      title: "Stop this scout?",
      body: "Its VM and temporary access will be removed. The run remains in history.",
      confirmLabel: "Stop scout",
      danger: true,
      onConfirm: async () => { await scoutApi.stop(house, run.id); await refresh(); },
    });
  return (
    <>
      <List
        columns="minmax(0, 1fr) minmax(0, 0.8fr) minmax(0, 1.6fr) minmax(0, 1fr) auto"
        head={running ? ["Scout", "Called by", "Task", "Network", ""] : ["Started", "Called by", "Task", "Outcome", ""]}
        empty={running ? "None running." : "No runs yet."}
      >
        {runs.map(run => {
          const state = runState(run);
          const parent = pets.find(pet => pet.name === run.parent);
          return (
            <ListRow
              key={run.id}
              actions={running ? (
                <button type="button" className="btn small" onClick={() => stop(run)}>Stop…</button>
              ) : (
                <>
                  {run.report && <button className="text-btn plain" onClick={() => setReport(run)}>Report</button>}
                  {saveAsRoutine && run.outcome === "success" && <button type="button" className="text-btn plain" onClick={() => saveAsRoutine(run)}>Save as routine</button>}
                  {run.threadUrl && <a className="text-link" href={run.threadUrl} target="_blank" rel="noreferrer">Open thread</a>}
                </>
              )}
            >
              {running ? (
                <Cell lines>
                  <span className="strong ellipsis">{run.title}</span>
                  <span className="hint"><span className={`dot ${state.tone}`} /> {state.label}{run.fromRoutine ? ` · routine ${run.fromRoutine.name} r${run.fromRoutine.revision}` : ""}</span>
                </Cell>
              ) : (
                <Cell lines>
                  <span title={run.startedAt}>{ago(run.startedAt)}</span>
                  <span className="hint">{run.title}{took(run) ? ` · took ${took(run)}` : ""}{run.fromRoutine ? ` · routine ${run.fromRoutine.name} r${run.fromRoutine.revision}` : ""}</span>
                </Cell>
              )}
              <Cell label="Called by">
                {run.byOwner ? <span>You</span> : <Link className="row-link ellipsis" href={botPath(house, run.parent)}>{parent?.title ?? run.parent}</Link>}
              </Cell>
              <Cell label="Task"><span className="ellipsis" title={run.task}>{run.task}</span></Cell>
              <Cell label={running ? "Network" : "Outcome"}>
                {running ? <span className="ellipsis" title={run.network}>{run.network ?? "—"}{run.secrets.length ? ` · 🔑 ${run.secretHosts ? run.secretHosts.map(secretHostsWords).join("; ") : run.secrets.join(", ")}` : ""}</span> : <span className="hint"><span className={`dot ${state.tone}`} /> {state.label}</span>}
              </Cell>
            </ListRow>
          );
        })}
      </List>
      {report && (
        <Dialog onClose={() => setReport(undefined)} spec={{ title: "Scout report", confirmLabel: "Done", onConfirm: async () => {}, children: <ScoutReport run={report} /> }} />
      )}
      {dialog.element}
    </>
  );
}

/**
 * A scout's last message as it is written (`reportFormat`): its channel's reply markup (`html`, Telegram's) drawn from
 * an allowlist of elements (`richNodes`: no markup from the text, links per `linkAllowed`), its line breaks kept; plain
 * text (a rich reply, `parent_send`, a finish) exactly as written, nothing read as Markdown or HTML.
 */
export function ScoutReport({ run }: { run: Pick<ScoutRunView, "report" | "reportFormat"> }) {
  const text = run.report ?? "";
  const nodes = useMemo(() => (run.reportFormat === "html" ? householdLines(richNodes(text)) : undefined), [text, run.reportFormat]);
  return <div className="scout-report">{nodes ? <ChatNodes nodes={nodes} lines /> : <PlainText text={text} />}</div>;
}

const agentValue = ({ agent, key, model, mode, reasoningEffort }: ReturnType<typeof useHarnessForm>["value"]): ScoutHarness =>
  ({ agent, key: key ?? "", ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) });
/** The harness form's starting values: a stored harness with its adapter's defaults filled in. */
const agentStart = (agents: HarnessView[], agent: ScoutHarness | null | undefined) => {
  if (!agent) return undefined;
  const adapter = agents.find(a => a.name === agent.agent);
  return { agent: agent.agent, key: agent.key, model: agent.model ?? adapter?.defaultModel ?? "", mode: agent.mode ?? adapter?.defaultMode ?? null, reasoningEffort: agent.reasoningEffort ?? null };
};

/** CPU and memory of one scout. It has no time limit: its bot is reminded when it idles, and stops it. */
function ResourceFields({ value, onChange }: { value: { cpus: string; memory: string }; onChange: (next: { cpus: string; memory: string }) => void }) {
  return (
    <FormGrid>
      <StepperField label="CPU" value={value.cpus} onChange={cpus => onChange({ ...value, cpus })} min={1} step={1} unit="vCPU" />
      <StepperField label="Memory" value={value.memory} onChange={memory => onChange({ ...value, memory })} min={512} step={512} unit="MiB" warning={Number(value.memory) < 1024 ? "At least 1 GiB is recommended." : undefined} />
    </FormGrid>
  );
}
const resourceText = (r: Resources) => ({ cpus: String(r.cpus), memory: String(r.memoryMiB) });
const resourceValue = (t: { cpus: string; memory: string }): Resources => ({ cpus: Number(t.cpus), memoryMiB: Number(t.memory) });
const resourcesValid = (r: Resources) => Object.values(r).every(n => Number.isInteger(n) && n >= 1);

/** The workspace's harness for scouts and the default VM size; a bot may choose a size within the shared budget. */
function ScoutSettingsDialog({ view, agents, keys, onClose, save }: {
  view: ScoutPageView; agents: HarnessView[]; keys: KeyView[]; onClose: () => void;
  save: (limits: ScoutLimits, agent: ScoutHarness | undefined, seen: { limits?: string; agent?: string }) => Promise<void>;
}) {
  const [text, setText] = useState(resourceText(view.limits));
  // What the dialog opened on, by revision (the page goes on polling): a save over a change made since is refused.
  const [seen] = useState(() => ({ limits: view.limits.revision, agent: view.agent ? view.agent.revision : "none" }));
  const form = useHarnessForm(agents, keys, agentStart(agents, view.agent), "scout");
  const [opened] = useState(() => JSON.stringify(agentValue(form.value)));
  const resources = resourceValue(text);
  return (
    <Dialog onClose={onClose} spec={{
      title: "Scout settings",
      wide: true,
      confirmLabel: "Save",
      onConfirm: async () => {
        if (!resourcesValid(resources)) throw new Error("CPU and memory must be whole numbers.");
        const agentChanged = !view.agent || JSON.stringify(agentValue(form.value)) !== opened;
        if (agentChanged && form.error) throw new Error(form.error);
        await save(resources, agentChanged ? agentValue(form.value) : undefined, seen);
      },
      children: (
        <>
          <p className="hint">Scouts start from this workspace’s free resources, shared with sideworkers; a bot may choose a size for each run. These are the defaults.</p>
          <FormGroup title="Harness">
            <p className="hint">Every scout runs on it. A change applies from the next run; a run already approved that hasn’t started is stopped.</p>
            {form.fields}
          </FormGroup>
          <FormGroup title="Each run">
            <p className="hint">No time limit: a scout runs until it finishes or is stopped. After 30 minutes idle, the bot that called it is reminded and decides.</p>
            <ResourceFields value={text} onChange={setText} />
          </FormGroup>
        </>
      ),
    }} />
  );
}

/**
 * The owner's own start (no Run card: it is their decision): the task, the network (every port is theirs to choose),
 * the secrets they allowed for scouts, data for this run, and the bot its thread opens beside (that bot hears nothing).
 */
function StartScoutDialog({ house, limits, onClose, start }: { house: WorkspaceView; limits: ScoutLimits; onClose: () => void; start: (value: ScoutStart) => Promise<void> }) {
  const [task, setTask] = useState("");
  const [mode, setMode] = useState<"open" | "limited" | "all-ports">("open");
  const [hosts, setHosts] = useState("");
  const [secrets, setSecrets] = useState<SecretView[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [values, setValues] = useState("");
  const bots = house.pets.filter((pet) => pet.enabled !== false);
  const [pet, setPet] = useState(bots[0]?.name ?? "");
  const [text, setText] = useState(resourceText(limits));
  // Where its thread opens: the bot's default (its own thread), or one of that bot's places, in its own thread or there.
  const [places, setPlaces] = useState<ScoutPlace[]>([]);
  const [where, setWhere] = useState("");
  useEffect(() => { void api.secrets(house.name).then((list) => setSecrets(list.filter((secret) => secret.scouts === "on")), () => {}); }, [house.name]);
  useEffect(() => { setWhere(""); if (pet) void scoutApi.places(house.name, pet).then((list) => setPlaces(list.filter((place) => place.available)), () => setPlaces([])); }, [house.name, pet]);
  return (
    <Dialog onClose={onClose} spec={{
      title: "Start a scout",
      wide: true,
      confirmLabel: "Start",
      onConfirm: async () => {
        if (!task.trim()) throw new Error("Write its task.");
        const network = mode === "limited" ? hosts.split(/[\s,]+/).map((each) => each.trim()).filter(Boolean) : mode;
        if (Array.isArray(network) && network.length === 0) throw new Error("Name at least one host, or choose the open internet.");
        const parsed = dataOf(values);
        if ("problem" in parsed) throw new Error(parsed.problem);
        const data = parsed.values;
        const resources = resourceValue(text);
        if (!resourcesValid(resources)) throw new Error("CPU and memory must be whole numbers.");
        const [placement, place] = where ? [where.slice(0, where.indexOf("|")) as "same" | "thread", where.slice(where.indexOf("|") + 1)] : [];
        await start({ task, network, ...(chosen.length ? { secrets: chosen } : {}), ...(Object.keys(data).length ? { values: data } : {}), ...(pet ? { pet } : {}), ...(place ? { place, placement } : {}), cpus: resources.cpus, memoryMiB: resources.memoryMiB });
      },
      children: (
        <>
          <TextAreaField label="Task" value={task} onChange={setTask} rows={6} placeholder="Find bus tickets Barcelona → Andorra for tomorrow morning, under €40; list times, prices, links." />
          <ChoiceList label="Network" value={mode} onChange={(value) => setMode(value as typeof mode)} options={[
            { value: "open", label: "Open internet", description: "Any public host, on ports 443 and 80." },
            { value: "limited", label: "Only these hosts", description: "host, host:port or *.domain; public addresses only." },
            { value: "all-ports", label: "Open internet, every port", description: "Any public host on any port: only for your own start." },
          ]} />
          {mode === "limited" && <TextAreaField label="Hosts" value={hosts} onChange={setHosts} rows={3} mono placeholder="api.example.com&#10;*.example.org:8443" />}
          <CheckList label="Secrets, filled in only on their hosts its network reaches" options={secrets.map((secret) => ({ value: secret.name, label: `${secret.name} → ${secret.hosts.join(", ")}` }))} checked={chosen} onToggle={(name) => setChosen(chosen.includes(name) ? chosen.filter((each) => each !== name) : [...chosen, name])} empty={<>None yet: turn on “Scouts may use” for a secret in <Link href={workspacePath(house.name, "secrets")}>Secrets</Link>.</>} />
          <TextAreaField label="Data for this run" hint="name=value, one per line: put inside its VM, in memory, for this run only." value={values} onChange={setValues} rows={3} secret mono />
          {bots.length > 1 && <SelectField label="Its thread opens beside" value={pet} onChange={setPet} options={bots.map((each) => ({ value: each.name, label: each.title }))} />}
          {places.length > 0 && <SelectField label="Where" value={where} onChange={setWhere} options={[{ value: "", label: "Its own thread, where the bot is by default" }, ...places.flatMap((place) => place.placement.map((mode) => ({ value: `${mode}|${place.id}`, label: `${mode === "same" ? "Right in" : "Its own thread, from"} ${place.title}${place.channelName ? ` (${place.channelName})` : ""}` })))]} />}
          <FormGroup title="Size"><ResourceFields value={text} onChange={setText} /></FormGroup>
        </>
      ),
    }} />
  );
}
