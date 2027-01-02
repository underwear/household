import { normalizeCommand } from "./terminology";
import { dayWords, momentWords } from "../core/when";
import { readFileSync } from "node:fs";
import type { ApiAnswer, ApiCall } from "../app/daemon";
import { formatLogLine, formatLogTime, LOG_KINDS, readLog, type LogFilter, type LogKind, type LogPage } from "../app/household-log";
import { expectedMissesOf, knownAgents, type HarnessMap } from "../app/agents";
import { isPetLogSource, PET_LOG_SOURCES, type PetLogView } from "../app/pet-logs";
import type { ChatWatchStartView, ChatWatchView, HouseView, KeyView, SecretView } from "../app/web-views";
import { keptVmLine, outcomeLine, type KeptVm } from "../app/deletions";
import type { WorkspaceBudgetView, WriteView } from "../app/web-views";
import { credentialDates } from "../core/credentials";
import { accountsLine, outcomeLines, type AccountsOutcome, type WorkspaceAccountsView } from "../core/secret-sources";
import { HouseholdError } from "../core/errors";
import type { MemoryEntry, MemoryPage } from "../plugins/memory/api-types.ts";
import type { CronJob, CronView } from "../plugins/cron/api-types.ts";
import { storageRows, type MetricSample } from "../core/metrics";
import { petResources, type PetResources } from "../core/resources";
import { pausedWords } from "../core/resource-state";
import { callControl } from "../infra/control-socket";
import type { EditPlan } from "../app/config-writes";
import type { ConfigStore } from "../infra/config-store";
import type { Paths } from "../infra/paths";
import { UsageError } from "./usage";
import { hiddenLine } from "./terminal";
import { note, say, sayJson, warn, write } from "./print";
import { createInterface } from "node:readline/promises";

/*
 * The commands that do what the web UI does, through the daemon's own API (the control socket's `/api`): the same
 * routes, checks and errors as the browser's. Reading the Household log (`house logs`) needs no daemon.
 */

export const MORE_USAGE = `  house workspace show <workspace>             a workspace: its bots and their state, channels, owners, allowlist and temporary access
  house workspace delete <workspace> --keep-files|--delete-files [--remove-accounts|--keep-accounts]
                                 delete a workspace and its bots, as \`house bot remove\` does each (one choice for
                                 all their files); asked on a terminal when neither is given. Refused while a credential
                                 source (a GitHub App) has accounts in it: --remove-accounts removes exactly those listed
                                 now, then deletes it; --keep-accounts deletes it and keeps them as orphans (house secret
                                 source prune deletes them later; a workspace of that name can't be created meanwhile)
  house workspace revoke <workspace> <host[:port]>  end a bot's temporary access to a host
  house workspace budget <workspace> [--cpus <n>] [--memory <GiB>]
                                 its CPU and memory for all its VMs: what its bots reserve, what sideworkers and scouts
                                 use now, what is free; with --cpus or --memory, set it (up to this computer's)
  house kept                     VMs of bots taken out of household.yaml by hand (stopped, kept), and those being deleted
  house kept rm <workspace> <bot>    delete the kept VM listed under that name (never a bot of the config): its VM and
                                 Docker disk go, its files, memory and tasks stay; forgets a deletion set aside (skipped,
                                 unconfirmed)
  house kept retry <workspace> <bot> try a deletion again now; one not confirmed is carried out (its VM and disk go)
  house timezone [<zone>]        the Household timezone (IANA, e.g. Europe/Madrid): show it, or set it
  house key set <name> [--note <text>] [--value <value>]
                                 change a key's note or value (the value from stdin when neither is given)
  house channel set <workspace> <chat or id> [--bots a,b] [--default a] [--name <name>] [--note <text>] [--token -] [--app-token -] [--forward-general on|off]
                                 --token - (or --app-token -): a new token, pasted when asked (hidden) or piped in;
                                 never on the command line, where the shell's history and the process list keep it
  house channel chats <workspace> <chat> | <workspace> --kind telegram-group|telegram-plain-group
                                 the groups a bot sees, to add one as a channel (its chat id, type and title; those an
                                 owner added it to first): the bot of the workspace's channel of that chat, or a new
                                 bot, its token pasted when asked (hidden) or piped in, watched up to two minutes while
                                 you add it to a group or mention it there
  house owner set <workspace> <platform> <id> --note <text>
  house owner rm <workspace> <id>    remove an owner by its id (house workspace show), one on a platform Household doesn't have too
  house bot show <workspace> <bot>   a bot: what runs it, its allocation, its state and what it uses now
  house bot enable <workspace> <bot>
  house bot disable <workspace> <bot> [--now]
                                 stop its VM (files and memory stay); it is asked to save its work first, unless --now
  house bot restart <workspace> <bot> [--now]
                                 restart its VM: a fresh harness session; it saves its work first, unless --now
  house bot screen <workspace> <bot>  the harness's terminal screen now (harnesses with one)
  house bot env <workspace> <bot>    its setup and on-start scripts and how they last ran
  house bot env set <workspace> <bot> setup|on-start [<file>]
                                 save a script from a file or stdin (empty: none); saving runs nothing
  house bot env run <workspace> <bot> setup|on-start  run the saved script in the VM now (up to five minutes)
  house bot instructions <workspace> <bot>  its instructions file
  house bot instructions set <workspace> <bot> [<file>]  replace them from a file or stdin
  house bot tasks <workspace> <bot>  its scheduled tasks and their recent runs
  house bot tasks add <workspace> <bot> --name <name> (--at <YYYY-MM-DDTHH:MM> | --cron <expression>) [--text <prompt>]
                                 schedule a prompt (from stdin without --text), in the Household timezone
  house bot tasks set <workspace> <bot> <id> [--name <name>] [--at <time> | --cron <expression>] [--text <prompt>]
  house bot tasks rm <workspace> <bot> <id>
  house bot previews <workspace> <bot> [--close <id>]
                                 its HTTP previews (each link, waiting for you or open, until when); with --close,
                                 close one, or cancel its card (the app in its VM keeps running)
  house bot memory <workspace> <bot> [--grep <words>] [--deleted]  its memory keys, each with the start of its value
  house bot memory get|set|rm <workspace> <bot> <key> [--value <text>]
                                 one entry: show it, write it (from stdin without --value), delete it
  house bot logs <workspace> <bot> [--source setup|on-start|docker|kernel] [-n <lines>] [-f]
                                 a log inside its VM (default: setup); -f follows it
  house skills <workspace>           the workspace's shared skills, file by file, then the built-in ones
  house skills cat|put|rm <workspace> <path> [<file>] [--json]
                                 one skill file: show it, write it (from a file or stdin), delete it; cat shows its
                                 controls as codes, cat --json gives its exact content (and revision) as JSON
  house logs [--workspace <workspace>] [--bot <bot>] [--kind daemon,harness,network] [--problems] [--grep <words>] [-n <lines>] [-f]
                                 the Household log: the daemon, the bots' harnesses and their network; -f follows it`;

export interface MoreValues {
  note?: string;
  value?: string;
  pets?: string;
  default?: string;
  name?: string;
  token?: string;
  "app-token"?: string;
  "forward-general"?: string;
  now?: boolean;
  at?: string;
  cron?: string;
  text?: string;
  grep?: string;
  close?: string;
  deleted?: boolean;
  source?: string;
  lines?: string;
  follow?: boolean;
  house?: string;
  pet?: string;
  kind?: string;
  problems?: boolean;
  "keep-files"?: boolean;
  "delete-files"?: boolean;
  "remove-accounts"?: boolean;
  "keep-accounts"?: boolean;
  cpus?: string;
  memory?: string;
  json?: boolean;
}

/** How the CLI asks a question on a terminal; `interactive` false when it is not one (a script, a pipe). */
export interface Asking { interactive: boolean; ask(question: string): Promise<string> }

const consoleAsking = (): Asking => ({
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return await prompt.question(question); } finally { prompt.close(); }
  },
});

/**
 * What becomes of the files of the bots a removal deletes: `--keep-files` (their home folders archived, with their
 * memory) or `--delete-files`. With neither, asked on a terminal (keeping them is the default answer); refused
 * otherwise: never assumed, as either way their memory, scheduled tasks and queues go.
 */
export async function filesChoice(flags: Pick<MoreValues, "keep-files" | "delete-files">, whose: string, asking: Asking = consoleAsking()): Promise<"keep" | "delete"> {
  if (flags["keep-files"] && flags["delete-files"]) throw new UsageError("--keep-files or --delete-files, not both");
  if (flags["keep-files"]) return "keep";
  if (flags["delete-files"]) return "delete";
  if (!asking.interactive) throw new UsageError(`say what becomes of ${whose} files: pass --keep-files (home folder archived, with its memory) or --delete-files`);
  const answer = (await asking.ask(`Its memory, scheduled tasks and queued messages go. Keep ${whose} files? Keep archives the home folder with its memory, delete deletes it. [K]eep/[d]elete: `)).trim().toLowerCase();
  if (answer === "" || answer === "k" || answer === "keep") return "keep";
  if (answer === "d" || answer === "delete") return "delete";
  throw new HouseholdError("nothing was removed: answer keep or delete");
}

/**
 * What a removal's answer says, line by line, as it is: `done` first (what changed in the config, true either way),
 * then each VM's and disk's outcome; waiting behind a reload, only that.
 */
export function removalLines(done: string, house: string, answer: Pick<WriteView, "queued" | "applying" | "outcomes" | "deleting" | "later" | "laterPlugins" | "accounts">): string[] {
  // Its credential source accounts removed first (done, whatever waits): exactly which.
  if (answer.accounts?.removed.length) return [`credential source accounts removed: ${answer.accounts.removed.map((one) => `${one.source} ${one.account}`).join(", ")}`, ...removalLines(done, house, { ...answer, accounts: undefined })];
  if (answer.queued) return ["waiting for the reload under way: the removal runs right after it (`house kept` and `house logs` say how it went)"];
  const later = answer.laterPlugins?.length ? laterLines(answer.laterPlugins) : answer.later?.length ? [laterLine(answer.later.map((label) => ({ label })))] : [];
  if (answer.outcomes?.length) return [done, ...answer.outcomes.map((outcome) => outcomeLine(house, outcome)), ...later];
  if (answer.applying) return [done, "its VM and Docker disk are being deleted (`house kept` says how it goes)", ...later];
  if (answer.deleting?.length) return [done, `${answer.deleting.join(", ")}: VM not deleted yet; each reload tries again (\`house kept\` says how it goes)`, ...later];
  return [done, ...later];
}

/** The plugins that keep bots' data and can't run now: those off, then those whose code was removed, a line each. */
export function laterLines(plugins: readonly { id?: string; label: string; removed?: boolean }[]): string[] {
  const off = plugins.filter((plugin) => !plugin.removed), removed = plugins.filter((plugin) => plugin.removed);
  return [...(off.length ? [laterLine(off)] : []), ...(removed.length ? [laterLine(removed, true)] : [])];
}

/**
 * The plugins that are off (or whose code was `removed`) and keep bots' data: what they keep of a deleted bot is finished
 * when each is next on (added back, for a removed one: `house plugin pending` knows only installed plugins, so the way is
 * `house plugin add`).
 */
export function laterLine(plugins: readonly { id?: string; label: string }[], removed = false): string {
  const named = plugins.map(({ label }) => `plugin ${label}`).join(", ");
  const one = plugins.length === 1;
  // What it waits for, by each plugin's id (an older Household gave only labels: then the command as a pattern).
  const ids = plugins.map(({ id }) => id).filter((id): id is string => id !== undefined);
  const pending = ids.length === plugins.length ? ids.map((id) => `\`house plugin pending ${id}\``).join(", ") : "`house plugin pending <id>`";
  if (removed) return `${named} ${one ? "was" : "were"} removed: what ${one ? "it keeps" : "they keep"} of the deleted bot is archived and cleared when ${one ? "it is" : "each is"} added back (\`house plugin add <folder>\`)`;
  return `${named} ${one ? "is" : "are"} off: what ${one ? "it keeps" : "they keep"} of the deleted bot is archived and cleared when ${one ? "it is" : "each is"} next on (${pending})`;
}

/** A date as the CLI writes it: the day, in English, in this machine's time zone («3 Dec 2026», `dayWords`). */
const cliDay = (at: number) => dayWords(at);

/**
 * When each key and secret was added and last replaced, in words, from the API the admin reads (only the running
 * Household notes them): by `key:<name>` and `secret:<workspace>/<name>`. Empty when it is not running.
 */
export async function credentialDatesFor(paths: Paths, houses: readonly string[]): Promise<Map<string, string>> {
  const dates = new Map<string, string>();
  // The dates are beside the listing, which reads the config itself: one the running Household cannot give is left out.
  // A Household that stops while it answers too.
  const view = async <T>(path: string): Promise<T | undefined> => {
    const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method: "GET", path } satisfies ApiCall).catch(() => undefined);
    return answer && answer.status < 400 ? (answer.body as T) : undefined;
  };
  const keys = await view<KeyView[]>("/api/keys");
  if (!keys) return dates;
  for (const key of keys) {
    dates.set(`key:${key.name}`, credentialDates(key.createdAt, key.updatedAt, cliDay));
    // A sign-in's: whose (checked by the daemon), until when, or why its token is withheld with its repair (m7).
    if (key.signin) dates.set(`signin:${key.name}`, signinWords(key.signin));
  }
  for (const house of houses) {
    for (const secret of (await view<SecretView[]>(`${housePath(house)}/secrets`)) ?? []) {
      dates.set(`secret:${house}/${secret.name}`, credentialDates(secret.createdAt, secret.updatedAt, cliDay));
      // Its "Scouts may use" switch, Household's own record (in its database): known only while it runs.
      dates.set(`scouts:${house}/${secret.name}`, secret.scouts);
    }
  }
  return dates;
}

/** A sign-in key's line as `house ls` says it: why it is withheld (with its repair), or whose it is and until when. */
export function signinWords(signin: NonNullable<KeyView["signin"]>, now = Date.now()): string {
  if (signin.problem) return `! ${signin.problem}`;
  const who = [signin.email, signin.orgName, signin.subscriptionType].filter(Boolean).join(" · ");
  const token = signin.expiresAt > now ? `token until ${momentWords(signin.expiresAt)}` : "";
  const again = signin.endsAt === null ? "" : signin.endsAt <= now ? "its sign-in has ended: sign in again" : `sign in again by ${cliDay(signin.endsAt)}`;
  return `signed in${who ? `: ${who}` : ""}${[token, again].filter(Boolean).map((part) => `, ${part}`).join("")}`;
}

/** Calls the daemon's web API; its error message when it answers with one. */
export async function api<T>(paths: Paths, method: ApiCall["method"], path: string, body?: unknown): Promise<T> {
  const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) } satisfies ApiCall);
  if (!answer) throw new HouseholdError("daemon not running; start it with `house start`");
  if (answer.status >= 400) throw new HouseholdError((answer.body as { error?: string } | null)?.error ?? `daemon: HTTP ${answer.status}`);
  // Saved into a workspace its config still pauses: said on stderr (what a command prints stays as it is).
  if (method !== "GET") for (const line of pausedLines(answer.body)) warn(line);
  return answer.body as T;
}

/**
 * What the CLI says of a write's answer (`WriteView`) whose workspace stays paused (`paused`): why, and that its bots
 * wait. Nothing for any other answer.
 */
export function pausedLines(body: unknown): string[] {
  const view = (body && typeof body === "object" ? body : {}) as WriteView;
  // A write's answer only (`WriteView`, with its workspace): what else says paused (the web chat's) says it itself.
  if (typeof view.paused !== "string" || !view.house) return [];
  return [`workspace '${view.house.name}' ${pausedWords(view.paused)}`];
}

const enc = encodeURIComponent;
const housePath = (house: string) => `/api/houses/${enc(house)}`;

/**
 * `house channel rm <workspace> <chat or id>`: through the daemon's own route when it runs (an id `house workspace
 * show` printed is the daemon's, and only it knows it); else here under the daemon's lock (`offline`, with the store
 * bound to it), by the chat of one channel this build reads. Resolves to how it went and what is said.
 */
export async function removeChannelLine(edit: <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>, offline: (config: ConfigStore) => Promise<string>, house: string, address: string): Promise<{ via: "daemon" | "here"; value: string }> {
  return edit({
    daemon: async (send) => {
      const answer = await send({ method: "DELETE", path: `${housePath(house)}/channels/${enc(address.trim())}`, expects: "house", of: house });
      // Its workspace still paused after it: said on stderr, as every write's answer that says so.
      for (const line of pausedLines(answer)) warn(line);
      return `workspace '${house}': its channel ${address.trim()} removed`;
    },
    here: offline,
  });
}
const petPath = (house: string, pet: string) => `${housePath(house)}/pets/${enc(pet)}`;

/** Text from a file, or else from stdin. */
/** Why a file can't be read, in words («there is no such file»); the system's own code otherwise. */
const unreadable = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" ? "there is no such file" : code === "EACCES" || code === "EPERM" ? "permission denied" : code === "EISDIR" ? "it is a folder" : code ?? "it could not be read";
};

/** The text of `file`, or of stdin (none, or `-`). A file that can't be read is said in words, never as a stack trace. */
export async function textFrom(file: string | undefined): Promise<string> {
  if (file && file !== "-") {
    try { return readFileSync(file, "utf8"); } catch (error) { throw new HouseholdError(`can't read ${file}: ${unreadable(error)}`); }
  }
  if (process.stdin.isTTY) note("type or paste the text, then Ctrl-D");
  return Bun.stdin.text();
}

export function lineCount(given: string | undefined, fallback: number): number {
  if (given === undefined) return fallback;
  if (!/^\d+$/.test(given)) throw new UsageError("-n takes a number of lines");
  return Number(given);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until Ctrl-C; `read` gets the cursor and returns the next. */
export async function follow(cursor: string, read: (cursor: string) => Promise<string>, everyMs: number): Promise<never> {
  for (;;) {
    await sleep(everyMs);
    cursor = await read(cursor);
  }
}

/** «2 vCPU, 2 GiB». */
const allocation = (pet: { cpus?: number | null; memoryMiB?: number | null }) => {
  const { cpus, memoryMiB } = petResources(pet);
  return `${cpus} vCPU, ${memoryMiB / 1024} GiB`;
};
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

async function showHouse(paths: Paths, house: string): Promise<void> {
  const view = await api<HouseView>(paths, "GET", housePath(house));
  say(`workspace ${view.name}`);
  for (const pet of view.pets) {
    say(`  bot ${pet.name}  "${pet.display}"  ${pet.enabled ? pet.state : "disabled"}  ${pet.agent} ${pet.model}  ${allocation(pet)}${pet.problem ? `  ! ${pet.problem}` : ""}`);
  }
  // Its id names it to `house channel set`; one this Household cannot read shows no chat.
  for (const channel of view.channels) say(`  channel ${channel.name}  ${channel.kind}  ${channel.unavailable ? "" : `chat ${channel.chat}  `}id ${channel.id}  bots: ${channel.pets.join(", ") || "-"}${channel.problem ? `  ! ${channel.problem}` : ""}`);
  for (const owner of view.owners) say(`  owner ${owner.platform} ${owner.id}${owner.unknownPlatform ? `  id ${owner.ref}` : ""}${owner.note ? `  (${owner.note})` : ""}${owner.problem ? `  ! ${owner.problem}` : ""}`);
  say(`  allow: ${view.allow.map((entry) => entry.host + (entry.byAgent ? " (harness)" : "")).join(", ") || "-"}`);
  for (const grant of view.temporary ?? []) say(`  temporary: ${JSON.stringify(grant)}`);
}

/** «4 vCPU, 8 GiB». */
const sized = ({ cpus, memoryMiB }: PetResources) => `${cpus} vCPU, ${memoryMiB / 1024} GiB`;

/** A workspace's budget, as its Resources page shows it; with --cpus or --memory, set (the other kept as it is). */
async function budget(paths: Paths, house: string, values: Pick<MoreValues, "cpus" | "memory">): Promise<void> {
  const at = `${housePath(house)}/resources`;
  const number = (flag: string, text: string) => {
    const value = Number(text);
    if (!text.trim() || !Number.isFinite(value)) throw new UsageError(`${flag} takes a number`);
    return value;
  };
  // Checked as given, before anything is asked: memory in the GiB it is typed in, never refused in the MiB it is sent as.
  const cpus = values.cpus === undefined ? undefined : number("--cpus", values.cpus);
  const gib = values.memory === undefined ? undefined : number("--memory", values.memory);
  if (gib !== undefined && (gib < 0.5 || !Number.isInteger(gib * 8))) throw new UsageError("--memory is at least 0.5 GiB, in 0.125 steps");
  let view = await api<WorkspaceBudgetView>(paths, "GET", at);
  if (cpus !== undefined || gib !== undefined) {
    // Over the budget as read: one changed since is refused, in words, never written over with the other value read.
    await api(paths, "PUT", at, { cpus: cpus ?? view.total.cpus, memoryMiB: gib === undefined ? view.total.memoryMiB : gib * 1024, ...(view.revision === undefined ? {} : { revision: view.revision }) });
    view = await api<WorkspaceBudgetView>(paths, "GET", at);
    say(`workspace '${house}' budget set to ${sized(view.total)}`);
  }
  for (const [label, value] of [["budget", view.total], ["bots", view.reserved], ["sideworkers and scouts", view.helpers], ["free", view.available]] as const) say(`${label.padEnd(23)} ${sized(value)}`);
}

/** The guest services a sample saw down: Household restarts them, the owner should know meanwhile. */
const down = (sample: MetricSample) =>
  [sample.services?.docker === "down" ? "  Docker down" : "", sample.services?.proxy === "down" ? "  Docker proxy down" : ""].join("");

/**
 * What a restart or a stop with notice (not `now`) is about to do, said before it waits: ask the bot's harness to save
 * its work, only while it runs; one gone is not asked (the daemon goes on at once), and that is said instead.
 */
async function sayNotice(paths: Paths, at: string, now: boolean | undefined, done: "restarted" | "stopped"): Promise<void> {
  if (now) return;
  // A daemon that cannot say (an older one without the route, or one that fails to look): said as before, and the
  // restart or stop goes on; the daemon decides whether it waits.
  const running = await api<{ running?: unknown }>(paths, "GET", `${at}/harness`).then((answer) => answer.running !== false, () => true);
  say(running ? "asking the harness to save its work (up to three minutes)…" : `its harness is not running, so it is ${done} without waiting for it to save its work`);
}

async function showPet(paths: Paths, house: string, name: string): Promise<void> {
  const [view, metrics] = await Promise.all([api<HouseView>(paths, "GET", housePath(house)), api<Record<string, MetricSample | null>>(paths, "GET", `${housePath(house)}/metrics`)]);
  const pet = view.pets.find((each) => each.name === name);
  if (!pet) throw new HouseholdError(`workspace '${house}' has no bot '${name}'`);
  const now = metrics[name];
  const channels = view.channels.filter((channel) => channel.pets.includes(name)).map((channel) => channel.name);
  const rows: [string, string][] = [
    ["bot", `${pet.name}  "${pet.display}"${pet.aliases.length ? `  aliases: ${pet.aliases.join(", ")}` : ""}`],
    ["state", pet.enabled ? pet.state : "disabled"],
    ["harness", `${pet.agent}  model ${pet.model}  effort ${pet.reasoningEffort ?? "default"}${pet.mode ? `  mode ${pet.mode}` : ""}${Object.entries(pet.settings).map(([key, value]) => `  ${key} ${value}`).join("")}`],
    ["key", pet.key ?? "-"],
    ["allocation", `${allocation(pet)} RAM (changes apply on the next restart)`],
    ["now", now?.status === "ok" ? `CPU ${now.cpu?.toFixed(1) ?? "?"}%  RAM ${now.memory ? gib(now.memory.used) : "?"}${down(now)}` : now?.reason ?? "no sample"],
    ...(now ? storageRows(now) : []),
    ["channels", channels.join(", ") || "-"],
    ["notices", pet.homePlace ? `${pet.homePlace.name}${pet.homePlace.default ? " (default)" : ""}${pet.home !== undefined && pet.homePlace.default ? `  (set: ${pet.home}, which it cannot be now)` : ""}` : "-"],
  ];
  for (const [label, value] of rows) say(`${label.padEnd(11)} ${value}`);
  if (pet.problem) say(`problem     ${pet.problem}`);
}

const PHASES = { setup: "setup", "on-start": "onStart" } as const;
function phaseOf(given: string | undefined): "setup" | "onStart" {
  const phase = PHASES[given as keyof typeof PHASES];
  if (!phase) throw new UsageError("which script: setup or on-start");
  return phase;
}

interface EnvironmentRun { status: string; logPath: string; statusPath: string }
interface EnvironmentView { setup: string | null; onStart: string | null; lastRun: EnvironmentRun | null; onStartLastRun: EnvironmentRun | null }

async function showEnvironment(paths: Paths, house: string, pet: string): Promise<void> {
  const view = await api<EnvironmentView>(paths, "GET", `${petPath(house, pet)}/environment`);
  for (const [file, script, run] of [["setup.sh", view.setup, view.lastRun], ["on-start.sh", view.onStart, view.onStartLastRun]] as const) {
    say(`# ${file}: ${script ? (run ? `last run ${run.status} (log ${run.logPath})` : "not run since the daemon started") : "none"}`);
    if (script) say(script.endsWith("\n") ? script.slice(0, -1) : script);
    say();
  }
}

/** An instant as the header says the times are: in `timezone`, to the minute (2026-12-19 01:04). */
const timeIn = (at: string, timezone: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));

/** A bot's scheduled tasks under its API path: the scheduled tasks plugin's. */
const tasksAt = (bot: string) => `${bot}/plugins/cron/tasks`;

async function showTasks(paths: Paths, house: string, pet: string): Promise<void> {
  const view = await api<CronView>(paths, "GET", tasksAt(petPath(house, pet)));
  if (view.paused === "switch") say(`Scheduled tasks are off in workspace ${house}: these tasks wait, and each one due fires once, late, when it is on again (house features ${house} cron=on)`);
  const live = view.jobs.filter((job) => job.state !== "deleted");
  if (live.length === 0) say("no scheduled tasks");
  for (const job of live) say(`${job.id}  ${job.state.padEnd(9)}  ${job.cron ? `cron ${job.cron}` : `at ${job.localAt ?? job.at}`}  ${job.name}`);
  if (view.runs.length) say(`\nrecent runs (${view.timezone}):`);
  for (const run of view.runs.slice(0, 10)) say(`  ${timeIn(run.queued, view.timezone)}  ${run.outcome.label.padEnd(19)}  ${run.name}${run.error ? `  (${run.error})` : ""}`);
}

/** A bot's HTTP preview as core's `/api/houses/:h/pets/:p/previews` gives it. */
interface PreviewRow { id: string; port: number; title: string; status: "pending" | "opening" | "active"; url?: string; expires_at?: string }

/** A preview's state in the owner's words, as the admin's Previews show it. */
function previewState(row: PreviewRow, now: number): string {
  if (row.status === "pending") return "waiting for you in the chat";
  if (row.status === "opening") return "opening";
  return `open, ${Math.max(0, Math.ceil((Date.parse(row.expires_at ?? "") - now) / 60_000))} min left`;
}

/**
 * `house bot previews`: the bot's HTTP previews, through core's route (the admin's Previews read the same), whether the
 * HTTP previews plugin is on or not; `--close <id>` closes one (or cancels its card), as the admin's Close does.
 */
async function previews(paths: Paths, house: string, pet: string, values: MoreValues): Promise<void> {
  const at = `${petPath(house, pet)}/previews`;
  if (values.close !== undefined) {
    await api(paths, "DELETE", `${at}/${enc(values.close)}`);
    say(`preview ${values.close} of ${house}/${pet} closed; the app in its VM keeps running`);
    return;
  }
  const rows = await api<PreviewRow[]>(paths, "GET", at);
  if (values.json) { sayJson(rows); return; }
  if (rows.length === 0) say("no previews");
  const now = Date.now();
  for (const row of rows) say(`${row.id}  ${previewState(row, now)}  port ${row.port}  ${row.title}${row.url ? `  ${row.url}` : ""}`);
}

/** A bot's memory under its API path: the memory plugin's notes. */
const memoryAt = (bot: string) => `${bot}/plugins/memory/entries`;

async function memoryEntry(paths: Paths, house: string, pet: string, key: string): Promise<MemoryEntry | undefined> {
  try {
    return await api<MemoryEntry>(paths, "GET", `${memoryAt(petPath(house, pet))}/${enc(key)}`);
  } catch (error) {
    if (/not found|no such|unknown/i.test((error as Error).message)) return undefined;
    throw error;
  }
}

async function showLog(paths: Paths, values: MoreValues, harnesses: () => Promise<HarnessMap>): Promise<void> {
  const kinds = values.kind?.split(",").map((kind) => (kind.trim() === "harness" ? "agent" : kind.trim())).filter(Boolean);
  if (kinds?.some((kind) => !LOG_KINDS.includes(kind as LogKind))) throw new UsageError(`--kind: ${LOG_KINDS.join(", ")}`);
  const filter: LogFilter = { house: values.house, pet: values.pet, kinds: kinds as LogKind[] | undefined, problems: values.problems, query: values.grep };
  const print = (page: LogPage) => {
    if (page.skipped) say(`… ${page.skipped} more lines left out`);
    for (const line of page.lines) say(formatLogLine(line, !values.follow));
    return page.cursor;
  };
  const expected = expectedMissesOf(await harnesses());
  const first = readLog(paths.eventLog, { limit: lineCount(values.lines, 50), filter, expected });
  if (first.searchedFrom) note(`searched back to ${formatLogTime(first.searchedFrom, true)}: older lines were not looked at`);
  const cursor = print(first);
  if (values.follow) await follow(cursor, async (after) => print(readLog(paths.eventLog, { after, limit: 10_000, filter, expected })), 500);
}

async function showPetLog(paths: Paths, house: string, pet: string, values: MoreValues): Promise<void> {
  const source = values.source === "on-start" ? "onStart" : (values.source ?? "setup");
  if (!isPetLogSource(source)) throw new UsageError("--source: setup, on-start, docker or kernel");
  // The text as read, its controls shown as their codes (`write`), each on its own: a follow-up read can go on in
  // the middle of a line, or of an escape sequence.
  const read = async (query: string) => {
    const view = await api<PetLogView>(paths, "GET", `${petPath(house, pet)}/logs?source=${source}&${query}`);
    if (view.restarted) note("… the log started over");
    write(view.text);
    return view;
  };
  const first = await read(`lines=${lineCount(values.lines, 100)}`);
  if (!values.follow) {
    if (first.missing) return note(`no ${PET_LOG_SOURCES[source].label.toLowerCase()} log yet`);
    if (first.text && !first.text.endsWith("\n")) write("\n");
    return;
  }
  await follow(first.cursor, async (after) => (await read(`after=${encodeURIComponent(after)}`)).cursor, 2000);
}

/** How often `house channel chats` asks what a watch found. */
const CHATS_EVERY_MS = 1000;

/** How a command reads a secret: hidden on a terminal, else from stdin (piped in); a test's own. */
export type SecretReader = (what: string) => Promise<string>;
const stdinSecret: SecretReader = async (what) => (process.stdin.isTTY ? hiddenLine(`${what} (hidden): `) : Bun.stdin.text()).then((text) => text.trim());

/** What a secret option on the command line is told: the shell's history and the process list keep it. */
const argvRefusal = (option: string) => `${option} takes no value on the command line, where the shell's history and the process list keep it: give \`${option} -\` and paste it when asked (hidden), or pipe it in`;

/**
 * The groups a bot sees (`/chat-watches`, as the web form's list): of the bot of the workspace's channel of `chat`, or
 * of a new channel of `--kind`'s bot, its token read as a secret (never from the command line). Each chat once, as it
 * is found, an owner's first; a watch of a bot nothing runs goes on until it ends (or Ctrl-C: the daemon ends it once
 * nobody asks), and is ended here when it is done.
 */
async function channelChats(paths: Paths, house: string, chat: string | undefined, values: Pick<MoreValues, "kind" | "token">, secret: SecretReader): Promise<void> {
  if (values.token !== undefined) throw new UsageError("a bot token never goes on the command line, where the shell's history and the process list keep it: leave --token out, and paste it when asked (hidden) or pipe it in");
  if ((chat === undefined) === (values.kind === undefined)) throw new UsageError("name the channel's chat, or a new channel's --kind (its bot's token is asked for then)");
  const body = chat === undefined ? { kind: values.kind, token: await secret("Bot token") } : { channel: chat };
  const { id, bot } = await api<ChatWatchStartView>(paths, "POST", `${housePath(house)}/chat-watches`, body);
  const path = `${housePath(house)}/chat-watches/${enc(id)}`;
  const shown = new Set<string>();
  try {
    for (let first = true; ; first = false) {
      const view = await api<ChatWatchView>(paths, "GET", path);
      if (first) say(view.status === "watching" ? `watching ${bot} for up to two minutes: add it to a group, or mention it there (Ctrl-C stops)`
        : view.status === "not-running" ? `${bot}'s channel isn't running, so nothing reads the bot now (house workspace show says why)`
        : `the groups ${bot} has seen while its channels run:`);
      // Each title is safe to print: what hides or reorders text, controls among it, shows as its code (⟨U+…⟩).
      // Anyone may add a bot to a group of theirs, under any name: whose it is goes with it.
      for (const each of view.chats) if (!shown.has(each.id)) {
        shown.add(each.id);
        say(`${each.id}  ${each.type}  ${each.title}  (${each.byOwner ? "added by an owner" : "added by someone else"})`);
      }
      if (view.status === "failed") throw new HouseholdError(view.error ?? "the bot's chats could not be read");
      if (view.status !== "watching") {
        if (view.note) say(`stopped: ${view.note}`);
        if (shown.size === 0 && view.status !== "not-running") say(view.status === "live" ? "no groups yet: add the bot to a group, or mention it there, and ask again" : "no groups seen");
        return;
      }
      await sleep(CHATS_EVERY_MS);
    }
  } finally {
    await api(paths, "DELETE", path).catch(() => undefined);
  }
}

/**
 * A workspace's deletion through the daemon: its answer; refused, what was removed of its accounts said line by line
 * first (`AccountsOutcome`), then its words.
 */
async function deletion(paths: Paths, path: string): Promise<WriteView> {
  const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method: "DELETE", path } satisfies ApiCall);
  if (!answer) throw new HouseholdError("daemon not running; start it with `house start`");
  const body = (answer.body ?? {}) as { error?: string; outcome?: AccountsOutcome };
  if (answer.status >= 400) {
    // Its words say what was done (once); what is left of its accounts is said beside them.
    const left = body.outcome ? outcomeLines(body.outcome).find((line) => line.startsWith("left: ")) : undefined;
    if (left) warn(left);
    throw new HouseholdError(body.error ?? `daemon: HTTP ${answer.status}`);
  }
  return answer.body as WriteView;
}

/** Runs one of these commands; false when `command` and `args` are none of them. */
export async function runMore(paths: Paths, command: string | undefined, args: string[], values: MoreValues, secret: SecretReader = stdinSecret, harnesses: () => Promise<HarnessMap> = async () => knownAgents()): Promise<boolean> {
  ({ command, args } = normalizeCommand(command, args));
  const [a, b, c, d] = args;
  if (command === "logs" && args.length === 0) return showLog(paths, values, harnesses).then(() => true);
  if (command === "kept" && args.length === 0) {
    const kept = await api<KeptVm[]>(paths, "GET", "/api/kept-vms");
    if (kept.length === 0) say("no kept VMs");
    for (const vm of kept) say(keptVmLine(vm));
    return true;
  }
  if (command === "kept" && (a === "rm" || a === "retry") && args.length === 3) {
    // The entry as listed now: the route refuses it if its VM is another by the time it gets there.
    const listed = (await api<KeptVm[]>(paths, "GET", "/api/kept-vms")).filter((each) => each.house === b && each.pet === c && each.vm);
    const asideStates = ["skipped", "needs-owner", "disk-kept"];
    const entry = a === "retry" ? listed.find((each) => each.deletion) : listed.find((each) => each.deletion && asideStates.includes(each.deletion.state)) ?? listed.find((each) => !each.deletion);
    if (!entry) throw new HouseholdError(a === "retry" ? `no deletion of ${b}/${c} to retry: \`house kept\` lists them` : `no kept VM of ${b}/${c}: \`house kept\` lists them`);
    const action = a === "retry" ? "retry" : entry.deletion ? "forget" : "delete";
    const answer = await api<WriteView>(paths, "DELETE", `/api/kept-vms/${enc(b!)}/${enc(c!)}?vm=${enc(entry.vm!)}&action=${action}`);
    if (action === "forget") say(`the record of ${b}/${c} is forgotten; nothing was deleted`);
    else for (const line of removalLines(`the VM of ${b}/${c}: deletion asked`, b!, answer)) say(line);
    return true;
  }
  if (command === "show" && args.length === 1) return showHouse(paths, a!).then(() => true);
  if (command === "workspace" && a === "budget" && args.length === 2) return budget(paths, b!, values).then(() => true);
  if (command === "delete" && args.length === 1) {
    if (values["remove-accounts"] && values["keep-accounts"]) throw new UsageError("--remove-accounts or --keep-accounts, not both");
    // Not on a terminal and no choice of files given: refused before anything is asked of the daemon.
    const given = values["keep-files"] || values["delete-files"] || !consoleAsking().interactive ? await filesChoice(values, `its bots'`) : undefined;
    // Its credential source accounts as they are now, read before any question is asked: the deletion is bound to this
    // view (its revision) however long the questions take, and removes exactly these (its consent), or keeps them.
    const view = await api<WorkspaceAccountsView>(paths, "GET", `${housePath(a!)}/source-accounts`);
    const files = given ?? await filesChoice(values, `its bots'`);
    let accounts = values["remove-accounts"] ? "remove" : values["keep-accounts"] ? "keep" : undefined;
    const held = view.sources.some((each) => each.accounts.length) || view.unknown.length > 0;
    if (held && accounts === undefined && consoleAsking().interactive) {
      say(`workspace '${a}' has credential source accounts: ${accountsLine(view)}`);
      const answer = (await consoleAsking().ask("Remove them first, or keep them as orphans (deleted later with house secret source prune)? [r]emove/[k]eep/[c]ancel: ")).trim().toLowerCase();
      if (answer === "r" || answer === "remove") accounts = "remove";
      else if (answer === "k" || answer === "keep") accounts = "keep";
      else throw new HouseholdError("nothing was deleted");
    }
    if (accounts === "remove" && view.sources.some((each) => each.accounts.length)) say(`removing ${accountsLine({ sources: view.sources.filter((each) => each.accounts.length), unknown: [] })}, then the workspace`);
    const query = [`files=${files}`, `revision=${enc(view.revision)}`, ...(accounts ? [`accounts=${accounts}`] : []), ...(accounts === "remove" ? [`consent=${enc(view.consent)}`] : [])].join("&");
    const answer = await deletion(paths, `${housePath(a!)}?${query}`);
    for (const line of removalLines(`workspace '${a}' deleted${accounts === "keep" && held ? " (its credential source accounts kept as orphans: house secret source prune deletes them)" : ""}`, a!, answer)) say(line);
    return true;
  }
  if (command === "revoke" && args.length === 2) {
    const [host, port] = b!.split(":");
    await api(paths, "DELETE", `${housePath(a!)}/temporary/${enc(host!)}${port ? `?port=${enc(port)}` : ""}`);
    say(`workspace '${a}': temporary access to ${b} ended`);
    return true;
  }
  if (command === "timezone" && args.length <= 1) {
    const { timezone } = a ? await api<{ timezone: string }>(paths, "PUT", "/api/timezone", { timezone: a }) : await api<{ timezone: string }>(paths, "GET", "/api/timezone");
    say(a ? `timezone set to ${timezone}` : timezone);
    return true;
  }
  if (command === "key" && a === "set" && args.length === 2) {
    if (values.value !== undefined && !values.value.trim()) throw new UsageError("--value is empty: give the value, or leave --value out to give it on stdin");
    const value = values.value ?? (values.note === undefined ? (await textFrom(undefined)).trim() : undefined);
    // Nothing piped and no note: nothing to change (the route keeps a blank value, as the admin's form leaves it).
    if (value === "") throw new HouseholdError(`no value given (--value, or on stdin), nor --note: key '${b}' is as it was`);
    await api(paths, "PATCH", `/api/keys/${enc(b!)}`, { ...(value === undefined ? {} : { value }), ...(values.note === undefined ? {} : { note: values.note }) });
    say(`key '${b}' changed`);
    return true;
  }
  if (command === "channel" && a === "chats" && (args.length === 2 || args.length === 3)) return channelChats(paths, b!, c, values, secret).then(() => true);
  if (command === "channel" && a === "set" && args.length === 3) {
    const pets = values.pets?.split(",").map((pet) => pet.trim()).filter(Boolean);
    const forward = values["forward-general"];
    if (forward !== undefined && forward !== "on" && forward !== "off") throw new UsageError("--forward-general takes on or off");
    // A new token is read as a secret (`--token -`), never taken from the command line.
    for (const option of ["token", "app-token"] as const) if (values[option] !== undefined && values[option] !== "-") throw new UsageError(argvRefusal(`--${option}`));
    if (values.token === "-" && values["app-token"] === "-") throw new UsageError("one token at a time: give --token - or --app-token -, then the other");
    const token = values.token === "-" ? await secret("Bot token") : undefined;
    const appToken = values["app-token"] === "-" ? await secret("App-level token") : undefined;
    const fields = { pets, default: values.default, name: values.name, note: values.note, token, appToken, forwardGeneral: forward === undefined ? undefined : forward === "on" };
    await api(paths, "PATCH", `${housePath(b!)}/channels/${enc(c!)}`, Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
    say(`workspace '${b}': channel of chat ${c} changed`);
    return true;
  }
  // By its id (`house workspace show`), through the running Household: one on a platform it doesn't have included.
  if (command === "owner" && a === "rm" && args.length === 3 && values.note === undefined) {
    await api(paths, "DELETE", `${housePath(b!)}/owners/${enc(c!.trim())}`);
    say(`workspace '${b}': its owner ${c!.trim()} removed`);
    return true;
  }
  if (command === "owner" && a === "set" && args.length === 4 && values.note !== undefined) {
    await api(paths, "PATCH", `${housePath(b!)}/owners/${enc(c!)}/${enc(d!)}`, { note: values.note || null });
    say(`workspace '${b}': owner ${c} ${d} changed`);
    return true;
  }
  if (command === "skills" && args.length === 1) {
    const entries = await api<{ path: string; kind: string; size: number }[]>(paths, "GET", `${housePath(a!)}/skills`);
    // Household's own and its plugins' (read-only, linked into the shared skills at each VM start), after the workspace's.
    const builtin = await api<{ name: string; plugin?: { label: string } }[]>(paths, "GET", "/api/builtin-skills");
    if (entries.length === 0) say(builtin.length ? "no shared skills of its own" : "no skills");
    for (const entry of entries) say(entry.kind === "directory" ? `${entry.path}/` : `${entry.path}  ${entry.size} B`);
    for (const skill of builtin) say(`${skill.name}/  built in${skill.plugin ? ` (plugin ${skill.plugin.label})` : ""}`);
    return true;
  }
  if (command === "skills" && (a === "cat" || a === "put" || a === "rm") && args.length >= 3 && args.length <= 4) {
    const path = `${housePath(b!)}/skills/file`;
    const current = await api<{ content: string; revision: string }>(paths, "GET", `${path}?path=${enc(c!)}`).catch((error) => {
      if (a === "put" && /not found|no such/i.test((error as Error).message)) return undefined;
      throw error;
    });
    // Shown with its controls as codes; --json gives it exactly, as a JSON string (escaped, so still safe to show).
    if (a === "cat") {
      if (values.json) sayJson(current);
      else write(current!.content);
    }
    if (a === "put") await api(paths, "PUT", path, { path: c, content: await textFrom(d), revision: current?.revision ?? null });
    if (a === "rm") await api(paths, "DELETE", path, { path: c, revision: current!.revision });
    if (a !== "cat") say(`skill file ${c} ${a === "put" ? "saved" : "deleted"}`);
    return true;
  }
  if (command !== "pet") return false;
  // house pet <verb> <house> <pet> …
  const [verb, house, pet, ...rest] = args as [string, string, string, ...string[]];
  if (!house || !pet) return false;
  const at = petPath(house, pet);
  if (verb === "show" && rest.length === 0) return showPet(paths, house, pet).then(() => true);
  if (verb === "enable" && rest.length === 0) {
    await api(paths, "PATCH", at, { enabled: true });
    say(`bot '${pet}' of workspace '${house}' enabled: its VM starts`);
    return true;
  }
  if (verb === "disable" && rest.length === 0) {
    await sayNotice(paths, at, values.now, "stopped");
    await api(paths, "POST", `${at}/disable`, { mode: values.now ? "now" : "notify" });
    say(`bot '${pet}' of workspace '${house}' disabled: its VM is stopped, its files and memory stay`);
    return true;
  }
  if (verb === "restart" && rest.length === 0) {
    await sayNotice(paths, at, values.now, "restarted");
    await api(paths, "POST", `${at}/environment/restart`, { mode: values.now ? "now" : "notify" });
    say(`bot '${pet}' of workspace '${house}' restarted`);
    return true;
  }
  if (verb === "screen" && rest.length === 0) {
    write(`${(await api<{ text: string }>(paths, "GET", `${at}/terminal`)).text}\n`);
    return true;
  }
  if (verb === "logs" && rest.length === 0) return showPetLog(paths, house, pet, values).then(() => true);
  // Subcommands: house pet env set <house> <pet> … reads as verb "env", house "set".
  const [sub, subHouse, subPet, ...subRest] = args.slice(1) as [string, string, string, ...string[]];
  const subAt = subHouse && subPet ? petPath(subHouse, subPet) : "";
  if (verb === "env" && rest.length === 0) return showEnvironment(paths, house, pet).then(() => true);
  if (verb === "env" && sub === "set" && subRest.length >= 1 && subRest.length <= 2) {
    const text = await textFrom(subRest[1]);
    await api(paths, "PATCH", `${subAt}/environment`, { [phaseOf(subRest[0])]: text.trim() ? text : null });
    say(`${subRest[0]} script of ${subHouse}/${subPet} ${text.trim() ? "saved" : "removed"}; saving runs nothing`);
    return true;
  }
  if (verb === "env" && sub === "run" && subRest.length === 1) {
    say("running (up to five minutes)…");
    const run = await api<EnvironmentRun>(paths, "POST", `${subAt}/environment/run`, { phase: phaseOf(subRest[0]) });
    say(`${run.status}: log ${run.logPath}, status ${run.statusPath} (read it: house bot logs ${subHouse} ${subPet} --source ${subRest[0]})`);
    process.exitCode = run.status === "failed" ? 1 : 0;
    return true;
  }
  if (verb === "instructions" && rest.length === 0) {
    write((await api<{ content: string }>(paths, "GET", `${at}/instructions`)).content);
    return true;
  }
  if (verb === "instructions" && sub === "set" && subRest.length <= 1) {
    const { revision } = await api<{ revision: string }>(paths, "GET", `${subAt}/instructions`);
    await api(paths, "PUT", `${subAt}/instructions`, { content: await textFrom(subRest[0]), revision });
    say(`instructions of ${subHouse}/${subPet} saved`);
    return true;
  }
  if (verb === "tasks" && rest.length === 0) return showTasks(paths, house, pet).then(() => true);
  if (verb === "tasks" && sub === "add" && subRest.length === 0) {
    if (!values.name || (!values.at && !values.cron)) throw new UsageError("a task needs --name and --at or --cron");
    const job = await api<CronJob>(paths, "POST", tasksAt(subAt), { name: values.name, body: values.text ?? (await textFrom(undefined)), ...(values.at ? { at: values.at } : {}), ...(values.cron ? { cron: values.cron } : {}) });
    say(`task ${job.id} scheduled: ${job.cron ? `cron ${job.cron}` : `at ${job.localAt ?? job.at}`}`);
    return true;
  }
  if (verb === "tasks" && (sub === "set" || sub === "rm") && subRest.length === 1) {
    const view = await api<CronView>(paths, "GET", tasksAt(subAt));
    const job = view.jobs.find((each) => each.id === subRest[0]);
    if (!job) throw new HouseholdError(`no task '${subRest[0]}' of ${subHouse}/${subPet}`);
    const path = `${tasksAt(subAt)}/${enc(job.id)}`;
    if (sub === "rm") {
      await api(paths, "DELETE", path, { revision: job.revision });
      say(`task ${job.id} deleted`);
      return true;
    }
    const when = values.cron ? { cron: values.cron } : values.at ? { at: values.at } : job.cron ? { cron: job.cron } : { at: job.localAt ?? job.at.slice(0, 16) };
    await api(paths, "PUT", path, { name: values.name ?? job.name, body: values.text ?? job.body, ...when, revision: job.revision });
    say(`task ${job.id} changed`);
    return true;
  }
  if (verb === "previews" && rest.length === 0) return previews(paths, house, pet, values).then(() => true);
  if (verb === "memory" && rest.length === 0) {
    const query = new URLSearchParams({ ...(values.grep ? { query: values.grep } : {}), ...(values.deleted ? { deleted: "true" } : {}) });
    const page = await api<MemoryPage>(paths, "GET", `${memoryAt(at)}?${query}`);
    if (page.entries.length === 0) say("no memory entries");
    for (const entry of page.entries) say(`${entry.key}${entry.deleted ? " (deleted)" : ""}  ${entry.excerpt}`);
    if (page.next) say("… more: narrow it with --grep");
    return true;
  }
  if (verb === "memory" && (sub === "get" || sub === "set" || sub === "rm") && subRest.length === 1) {
    const key = subRest[0]!;
    const entry = await memoryEntry(paths, subHouse, subPet, key);
    if (sub === "get") {
      if (!entry || entry.value === null) throw new HouseholdError(`no memory entry '${key}'`);
      write(entry.value.endsWith("\n") ? entry.value : `${entry.value}\n`);
      return true;
    }
    if (sub === "set") {
      await api(paths, "PUT", memoryAt(subAt), { key, value: values.value ?? (await textFrom(undefined)), revision: entry?.revision ?? 0 });
      say(`memory '${key}' saved`);
      return true;
    }
    if (!entry || entry.value === null) throw new HouseholdError(`no memory entry '${key}'`);
    await api(paths, "DELETE", memoryAt(subAt), { key, revision: entry.revision });
    say(`memory '${key}' deleted`);
    return true;
  }
  return false;
}
