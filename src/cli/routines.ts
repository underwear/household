import { parse, stringify } from "yaml";
import { HouseholdError } from "../core/errors";
import { routineNetworkWords, slotWords, type RoutineFields, type Slot } from "../core/routines";
import { secretHostsWords } from "../core/scouts";
import { momentWords } from "../core/when";
import type { Paths } from "../infra/paths";
import { api, textFrom } from "./commands";
import { noSuchForm, UsageError } from "./usage";
import { inline, note, say, sayJson } from "./print";

/*
 * Routines (scouts phase 2): the owner's saved scout briefs, through the daemon's own API (`/api/houses/<w>/routines`,
 * the admin's too). Every write needs Household running: with it stopped, the command says to start it, and nothing is
 * written. The YAML form is the routine's fields, as `house routine show` prints it.
 */

export const ROUTINE_USAGE = `  house routine list <workspace>     its routines: name, title, the bots that may use them, runs
  house routine show <workspace> <name>  a routine as its YAML form (name, title, emoji, purpose, task with {slots},
                                 params, network, secrets, report, placement, size, bots)
  house routine add <workspace> [--file <f.yaml>] [--from-run <run>]
                                 save a new routine from its YAML form (from stdin without --file); --from-run alone
                                 prints that run as a form to finish (nothing saved); with --file, the file's fields
                                 over the run's. bots: left out, every enabled bot now; [] no bot (only you start it).
                                 placement: thread (its own thread) or same (right in the private chat): a routine's
                                 scout works only in a private place. report: owner (to you) or pet (its bot gets
                                 what you pass)
  house routine edit <workspace> <name> [--file <f.yaml>]  save its YAML form again (stdin without --file); bots
                                 left out: as listed now
  house routine rename <workspace> <name> <new-name>  its id, runs and history stay
  house routine rm <workspace> <name>
  house routine start <workspace> <name> [--param <slot>=<value>]... [--value-file <name>=<file>]... [--bot <bot>]
                  [--secret a,b] [--cpus <n>] [--memory <GiB>]
                                 start it yourself, with no Run card, in <bot>'s private chat with you (else the web
                                 chat), never a group: its task as Household renders it (data masked) and where it
                                 works are printed first; the run records the routine and revision. --secret, --cpus
                                 or --memory change what it asks: then it is your own manual run of that task
  house routine drafts <workspace> [<draft>]  bots' proposals waiting for your Save
  house routine save <workspace> <draft>   save a proposal as shown (refused if what it changes moved since)
  house routine decline <workspace> <draft>`;

export interface RoutineValues { json?: boolean; file?: string; "from-run"?: string; param?: string[]; "value-file"?: string[]; secret?: string; pet?: string; place?: string; placement?: string; cpus?: string; memory?: string }

interface RoutineView extends RoutineFields { id: string; revision: number; bots: { name: string; current: boolean; state?: "current" | "disabled" | "replaced" }[]; runs: number; lastRun?: string; secretProblems?: string[]; unavailableSecrets?: string[] }
interface DraftView extends RoutineFields { id: string; bot: string; at: string; bots: string[]; from?: string; copied?: string[]; target: { name: string | null; revision: number; stale: boolean } | { new: string; stale: boolean } }
interface Rendered { routine: { id: string; name: string; revision: number }; task: string; masked?: true; hidden?: number; network: RoutineFields["network"]; secrets: string[]; placement: string; secretProblems?: string[]; botProblem?: string; destination?: { bot: string; title: string; place: string; publicOrigin: string } | { problem: string } }

const enc = encodeURIComponent;
const base = (house: string) => `/api/houses/${enc(house)}`;

/**
 * A routine as its YAML form: its fields and its bots by name. A bot replaced since it was listed is left out of the
 * list (a comment says so): saving the form again never lists its replacement unless the owner writes it back.
 */
function form(view: RoutineView | DraftView): Record<string, unknown> {
  const { name, title, emoji, purpose, task, params, network, secrets, report, placement, size } = view;
  return { name, title, ...(emoji ? { emoji } : {}), purpose, task, params, network, secrets, report, placement, ...(size ? { size } : {}), bots: view.bots.flatMap((each) => (typeof each === "string" ? [each] : each.current || each.state === "disabled" ? [each.name] : [])) };
}

/** A YAML form read from `file` (stdin without one): an object, or refused in words. */
async function readForm(file: string | undefined): Promise<Record<string, unknown>> {
  const text = await textFrom(file);
  let value: unknown;
  try { value = parse(text); } catch (error) { throw new HouseholdError(`the routine's YAML can't be read: ${error instanceof Error ? error.message : "an error"}`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HouseholdError("the routine's YAML is a mapping: name, title, purpose, task, params, network…");
  return value as Record<string, unknown>;
}

/** `--param slot=value`, each value as its slot takes it (a number, yes/no, the rest as written). */
function paramsOf(given: readonly string[], slots: Record<string, Slot>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const each of given) {
    const at = each.indexOf("=");
    if (at < 1) throw new UsageError("--param <slot>=<value>: the slot's name, then its value");
    const name = each.slice(0, at), text = each.slice(at + 1), slot = slots[name];
    if (!slot) throw new UsageError(`--param: ${name} is no slot of this routine (its slots: ${Object.keys(slots).join(", ") || "none"})`);
    out[name] = slot.type === "number" ? (text.trim() === "" ? text : Number(text)) : slot.type === "yesno" ? (["yes", "true"].includes(text) ? true : ["no", "false"].includes(text) ? false : text) : text;
  }
  return out;
}

function number(flag: string, text: string): number {
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value)) throw new UsageError(`${flag} takes a number`);
  return value;
}

/**
 * What a routine needs before a run can start, on its line of `house routine list`: the owner's own CLI names the
 * secrets scouts may not use now (`house routine show` says what to do). A Household that lists no names says "a secret".
 */
function attention(r: RoutineView): string {
  if (!r.secretProblems?.length) return "";
  const names = r.unavailableSecrets ?? [];
  return `  (needs attention: ${names.length ? `${names.length === 1 ? "secret" : "secrets"} ${names.map(inline).join(", ")}; house routine show says what to do` : "a secret"})`;
}

/** Runs one of these commands; false when `command` is not `routine`, or is it alone (its usage is shown). */
export async function runRoutines(paths: Paths, command: string | undefined, args: string[], values: RoutineValues): Promise<boolean> {
  if (command !== "routine" && command !== "routines") return false;
  const [verb, h, name, ...rest] = args;
  if (!verb) return false;
  if (!h) throw noSuchForm("routine", args, ROUTINE_USAGE);
  const out = (data: unknown, human: () => void): true => { if (values.json) sayJson(data); else human(); return true; };
  const one = (routine: string) => `${base(h)}/routines/${enc(routine)}`;

  if (verb === "list" && !name) {
    const list = await api<RoutineView[]>(paths, "GET", `${base(h)}/routines`);
    return out(list, () => {
      if (!list.length) { say("no routines: house routine add, or Save as routine on a run"); return; }
      for (const r of list) say(`${inline(r.name).padEnd(20)} ${inline(`${r.emoji ? `${r.emoji} ` : ""}${r.title}`)}  r${r.revision}  bots: ${r.bots.map((b) => `${inline(b.name)}${b.current ? "" : b.state === "disabled" ? " (turned off)" : " (replaced since)"}`).join(", ") || "none"}  runs: ${r.runs}${attention(r)}`);
    });
  }
  if (verb === "show" && name && !rest.length) {
    const r = await api<RoutineView>(paths, "GET", one(name));
    return out(r, () => {
      say(`# routine ${inline(r.name)}, revision ${r.revision} (${r.id}); runs: ${r.runs}${r.lastRun ? `, last ${momentWords(r.lastRun)}` : ""}`);
      for (const bot of r.bots.filter((b) => b.state === "disabled")) say(`# bot ${inline(bot.name)} is turned off for now: it stays listed`);
      for (const bot of r.bots.filter((b) => !b.current && b.state !== "disabled")) say(`# bot ${inline(bot.name)} was replaced since it was listed: it is left out below; write it back into bots to list the one there is now`);
      for (const problem of r.secretProblems ?? []) say(`# needs attention: ${inline(problem)}`);
      say(stringify(form(r)).trimEnd());
    });
  }
  if (verb === "add" && !name) {
    if (values["from-run"] !== undefined) {
      const prefill = await api<{ form: Record<string, unknown>; notes: string[] }>(paths, "GET", `${base(h)}/scout-runs/${enc(values["from-run"])}/routine-prefill`);
      if (values.file === undefined) {
        // Nothing saved: the run as a form to finish, then `add --file`.
        return out(prefill, () => {
          for (const line of prefill.notes) say(`# ${inline(line)}`);
          say("# finish it (name, title, purpose, {slots} in the task and their params), then: house routine add <workspace> --file <f.yaml>");
          say(stringify({ name: "", title: "", purpose: "", ...prefill.form, params: {} }).trimEnd());
        });
      }
      const written = await readForm(values.file);
      // What the run could not give is said, whatever the file fills in: nothing is dropped unseen.
      for (const line of prefill.notes) note(`note: ${inline(line)}`);
      const saved = await api<RoutineView>(paths, "POST", `${base(h)}/routines`, { ...prefill.form, ...written });
      return out(saved, () => say(`routine ${inline(saved.name)} saved (revision ${saved.revision})`));
    }
    const saved = await api<RoutineView>(paths, "POST", `${base(h)}/routines`, await readForm(values.file));
    return out(saved, () => say(`routine ${inline(saved.name)} saved (revision ${saved.revision}); bots that may use it: ${saved.bots.map((b) => inline(b.name)).join(", ") || "none"}`));
  }
  if (verb === "edit" && name && !rest.length) {
    const before = await api<RoutineView>(paths, "GET", one(name));
    const saved = await api<RoutineView>(paths, "PUT", one(name), { ...(await readForm(values.file)), id: before.id, revision: before.revision });
    return out(saved, () => say(`routine ${inline(saved.name)} saved (revision ${saved.revision}); runs already asked for keep what they were asked with`));
  }
  if (verb === "rename" && name && rest.length === 1) {
    const saved = await api<RoutineView>(paths, "POST", `${one(name)}/rename`, { name: rest[0] });
    return out(saved, () => say(`routine ${inline(name)} is now ${inline(saved.name)} (revision ${saved.revision})`));
  }
  if (verb === "rm" && name && !rest.length) {
    const before = await api<RoutineView>(paths, "GET", one(name));
    await api(paths, "DELETE", `${one(name)}?id=${enc(before.id)}&revision=${before.revision}`);
    return out({ ok: true }, () => say(`routine ${inline(name)} deleted; runs already asked for are as they were`));
  }
  if (verb === "start" && name && !rest.length) {
    if (values.place !== undefined || values.placement !== undefined) throw new UsageError("a routine's scout works only in the bot's private chat with you (or the web chat): --place and --placement are not taken; its placement is the routine's");
    const routine = await api<RoutineView>(paths, "GET", one(name));
    const params = paramsOf(values.param ?? [], routine.params);
    // The data first: Household's preview masks it in the task as the run will (it is never sent back).
    const files: Record<string, string> = {};
    for (const given of values["value-file"] ?? []) {
      const at = given.indexOf("=");
      if (at < 1) throw new UsageError("--value-file <name>=<file>: the value's name, then the file it is read from");
      // A name given twice would keep one value and show the other unmasked: refused, never merged.
      if (Object.hasOwn(files, given.slice(0, at))) throw new UsageError(`--value-file: the name ${inline(given.slice(0, at))} is given twice`);
      files[given.slice(0, at)] = (await textFrom(given.slice(at + 1))).replace(/\n$/, "");
    }
    const data = Object.keys(files).length ? { values: files } : {};
    const shown = await api<Rendered>(paths, "POST", `${one(name)}/render`, { params, ...data, ...(values.pet ? { pet: values.pet } : {}) });
    if (shown.routine.id !== routine.id || shown.routine.revision !== routine.revision) throw new HouseholdError(`routine ${name} changed while it was read: run the command again`);
    if (!shown.destination || "problem" in shown.destination) throw new HouseholdError(shown.destination && "problem" in shown.destination ? shown.destination.problem : "where it would work can't be told now");
    const secrets = values.secret === undefined ? undefined : values.secret.split(",").map((each) => each.trim()).filter(Boolean);
    const size = { ...(values.cpus !== undefined ? { cpus: number("--cpus", values.cpus) } : {}), ...(values.memory !== undefined ? { memoryMiB: Math.round(number("--memory", values.memory) * 1024) } : {}) };
    const body = { id: routine.id, revision: shown.routine.revision, destination: shown.destination.publicOrigin, params, ...data, pet: shown.destination.bot, ...(secrets ? { secrets } : {}), ...size };
    if (!values.json) {
      say(`routine ${inline(shown.routine.name)}, revision ${shown.routine.revision}`);
      say(`task         ${shown.task.split("\n").map(inline).join("\n             ")}`);
      say(`network      ${routineNetworkWords(shown.network)}`);
      say(`works in     ${inline(shown.destination.place)}, beside ${inline(shown.destination.title)} (privately)`);
      if (!secrets) for (const problem of shown.secretProblems ?? []) note(`warning: ${inline(problem)}`);
      if (secrets || size.cpus !== undefined || size.memoryMiB !== undefined) note("note: --secret, --cpus or --memory change what the routine asks: this is your own manual run of its task");
      if (shown.botProblem) note(`note: ${inline(shown.botProblem)}`);
    }
    const started = await api<{ id: string; status: string; manual?: true; secrets?: { name: string; hosts: string[]; unusable: string[] }[] }>(paths, "POST", `${one(name)}/start`, body);
    return out(started, () => {
      say(`scout started: run ${started.id}${started.manual ? " (your own manual run)" : ""}; its state: house scout status ${h} ${started.id}`);
      for (const secret of started.secrets ?? []) say(`  secret ${secretHostsWords(secret)}`);
    });
  }
  if (verb === "drafts" && !rest.length) {
    if (name) {
      const d = await api<DraftView>(paths, "GET", `${base(h)}/routine-drafts/${enc(name)}`);
      return out(d, () => {
        say(`# draft ${d.id} from ${inline(d.bot)}, ${d.at}: ${"new" in d.target ? `a new routine ${inline(d.target.new)}` : `a change of ${inline(d.target.name ?? "(deleted)")} at revision ${d.target.revision}`}${d.target.stale ? " (stale: what it changes moved since; saving it is refused)" : ""}`);
        if (d.copied?.length) say(`# copied from run ${inline(d.from ?? "")}: ${d.copied.join(", ")}`);
        say(stringify(form(d)).trimEnd());
        say(`# house routine save ${h} ${d.id}   or   house routine decline ${h} ${d.id}`);
      });
    }
    const drafts = await api<DraftView[]>(paths, "GET", `${base(h)}/routine-drafts`);
    return out(drafts, () => {
      if (!drafts.length) { say("no drafts waiting"); return; }
      for (const d of drafts) say(`${d.id}  from ${inline(d.bot).padEnd(14)} ${"new" in d.target ? `new ${inline(d.target.new)}` : `change ${inline(d.target.name ?? "(deleted)")}`}${d.target.stale ? " (stale)" : ""}  ${inline(d.title)}  slots: ${Object.entries(d.params).map(([slot, s]) => `${inline(slot)} (${slotWords(s)})`).join(", ") || "none"}`);
    });
  }
  if (verb === "save" && name && !rest.length) {
    const saved = await api<RoutineView>(paths, "POST", `${base(h)}/routine-drafts/${enc(name)}/save`);
    return out(saved, () => say(`routine ${inline(saved.name)} saved (revision ${saved.revision})`));
  }
  if (verb === "decline" && name && !rest.length) {
    await api(paths, "DELETE", `${base(h)}/routine-drafts/${enc(name)}`);
    return out({ ok: true }, () => say(`draft ${inline(name)} declined; its bot is told`));
  }
  throw noSuchForm("routine", args, ROUTINE_USAGE);
}
