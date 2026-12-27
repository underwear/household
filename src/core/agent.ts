import type { AgentEvent } from "./agent-events";
import type { Allowance } from "./allowance";
import type { DialogAnswer, DialogQuestion } from "./dialog";
import type { Provider } from "./keys";
import type { Endpoint } from "./network-policy";
import type { ProviderSetup } from "./onboarding";
import type { HarnessFiles } from "./plugin-manifest";

/** Runs a command inside the pet's container. A command that hangs counts as failed (`ok: false`). */
/**
 * Runs a command in the agent's VM. `still`: its commit guard (`CommitGuard`), asked by the runtime synchronously right
 * before the command is spawned, after every wait of its own: refused, nothing runs and it resolves `fenced`. `frozen`:
 * a backup froze the VM, before it (then `unrun` too: nothing was spawned) or while it ran (its outcome not known).
 * `mark`: what the driver says the command does (`ExecMark`).
 */
export type Exec = (command: string[], stdin?: string, still?: CommitGuard, mark?: ExecMark) => Promise<ExecResult>;
export type ExecResult = { ok: boolean; output: string; fenced?: true; frozen?: true; unrun?: true };
/**
 * What a command does, as its driver marks it: `writes`, it writes to the agent's input (a paste, any key, a control call
 * that types or stops). A read, or filling a buffer the input does not show, is unmarked.
 */
export interface ExecMark { writes?: true }

/**
 * The commands of one `send`, as they went (`exec`, what the driver is given): whether a retry is safe though the
 * driver said `stuck`. It is only when a command its driver marks as writing input (`ExecMark.writes`) was refused
 * before it ran (`fenced`, or `unrun`: its VM frozen for a backup) and no such command was spawned at all, one still in
 * flight or that threw counting as spawned: nothing was typed. Then why: `frozen` or `fenced`. Otherwise `stuck`
 * stands (a retry could type twice what may sit in the input). Fail-safe: a refusal of an unmarked command never
 * counts, so a driver that marks nothing keeps its own `stuck`.
 */
export function sendRecord(exec: Exec): CallRecord {
  let refused: "frozen" | "fenced" | undefined;
  let typed = false;
  let writing = 0;
  let cut: "frozen" | "fenced" | undefined;
  const recorded: Exec = async (command, stdin, still, mark) => {
    const writes = mark?.writes === true;
    if (writes) writing++;
    let result: ExecResult;
    try { result = await exec(command, stdin, still, mark); }
    catch (error) {
      if (writes) { writing--; typed = true; }
      throw error;
    }
    const unrun = result.fenced === true || result.unrun === true;
    if (unrun || result.frozen === true) cut ??= result.frozen === true ? "frozen" : "fenced";
    if (writes) { writing--; if (!unrun) typed = true; }
    if (writes && unrun) refused ??= result.unrun ? "frozen" : "fenced";
    return result;
  };
  const spawned = () => typed || writing > 0;
  return { exec: recorded, retrySafe: () => (spawned() ? undefined : refused), typed: spawned, refusedAny: () => cut };
}

/**
 * One call's commands as `sendRecord` keeps them: `retrySafe`, as there; `typed`, a command its driver marks as writing
 * input was spawned (one in flight, or that threw, counting); `refusedAny`, how its first refused command was refused,
 * whatever its mark: `fenced`, or `frozen` for a backup (before it ran or while it ran).
 */
export interface CallRecord {
  exec: Exec;
  retrySafe(): "frozen" | "fenced" | undefined;
  typed(): boolean;
  refusedAny(): "frozen" | "fenced" | undefined;
}

/**
 * What a send's outcome is, its commands as `record` kept them: a `stuck` that `retrySafe` allows becomes `refused`
 * (kept, retried), every other result stays as the driver said.
 */
export function sendOutcome(result: SendResult, record: Pick<CallRecord, "retrySafe"> | undefined): SendResult {
  const unrun = result.status === "stuck" ? record?.retrySafe() : undefined;
  if (!unrun) return result;
  return { status: "refused", reason: unrun === "frozen" ? "its VM is paused for a backup; nothing was typed" : "sending was stopped before anything was typed" };
}

/**
 * Whether two adapters drive an agent the same way: the same harness of the same run of its plugin's code (p6-design.md
 * §2.8: delivery's box keys its driver by harness and generation); core's own adapters by identity.
 */
export const sameDriver = (a: AgentAdapter, b: AgentAdapter): boolean =>
  a === b || (a.generation !== undefined && a.name === b.name && a.generation === b.generation);

/** A public model picker entry, with the exact id passed back to the agent. */
export interface AgentModel {
  id: string;
  label: string;
  description?: string;
  supportedReasoningEfforts?: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort?: string;
}

/**
 * A setting of the agent's own, beyond model, effort and permission mode (`pets.<p>.settings.<key>`): a choice
 * among fixed options, which the adapter turns into the pet's environment. The web draws a field from this, the
 * config check validates against it; neither knows what the setting does.
 */
export interface AgentSetting {
  /** The config's key for it: a camelCase identifier (`subagentModel`). */
  key: string;
  /** Render a boolean choice as a checkbox (string values true/false in config). */
  checkbox?: boolean;
  /** Only pets configure this; sideworkers inherit it and scouts cannot use it. */
  petOnly?: boolean;
  /** Works only on a key whose account brings its connectors (`KeyUse.accountConnectors`); otherwise it does nothing. */
  needsAccountConnectors?: boolean;
  label: string;
  /** What choosing it does, in a line. */
  description?: string;
  options: readonly { id: string; label: string; description?: string }[];
  /** What the agent does when the config sets none («the pet's own model»): the Default option's words. */
  defaultLabel: string;
}

/**
 * How the agent's provider tells what is left of a subscription: on answers from `target`, the adapter reads the
 * allowance from the response headers (undefined on an answer that carries none: an API key's, an error's).
 */
export interface AllowanceReader {
  target: Endpoint;
  read(headers: Headers): Allowance | undefined;
}

/**
 * A key value that names an account Household signed in to, instead of holding a credential: `prefix`, then the
 * account. Household keeps that account's tokens itself and gives the gateway the current one; the value never
 * reaches a bot. It is its credential source's (`CredentialSource.marker`).
 */
export interface SubscriptionMarker {
  readonly prefix: string;
  /** The account `value` names; undefined when it is no such marker or its account is malformed. */
  account(value: string): string | undefined;
  /** What people call such a key, in messages. */
  readonly label: string;
}

/** Where the gateway puts a key's value: on requests to `target`, header `header` becomes `prefix` + the value. */
export interface Wire { target: Endpoint; header: string; prefix: string }

/**
 * A literal credential a harness runs on, told by the shape of its value (core matches it: the harness never sees a
 * value): what people call it, the placeholders its bot holds instead, and where the gateway puts the real value.
 */
export interface KeyKindSpec {
  /** One of the harness's `providers`. */
  provider: Provider;
  /** What people call such a key: `subscription`, `API key`. */
  kind: string;
  /** A value of this kind starts with `prefix` and is this long (in UTF-16 units), bounds included. */
  match: { prefix: string; minLength?: number; maxLength?: number };
  /**
   * The bot's environment for it: placeholders in the shape of such a key, never the value; beside them, fixed literals
   * that say which kind of key the placeholder stands for (p6-design.md A.1).
   */
  env: Readonly<Record<string, string>>;
  wire: readonly Wire[];
  /** Where such a key comes from, in a few words (inline code at most): what its problem says after the prefix. */
  help?: string;
}

/** How a harness runs on the keys of a credential source (its sign-ins), whose tokens Household keeps. */
export interface SourceUse {
  /** The source's id (`CredentialSource.id`). */
  source: string;
  /**
   * Its keys' marker: the source's own (`CredentialSource.marker`), the same object. Temporary: named here while the
   * sources are built in with their harnesses, and a source is told its use by this identity; once the sign-ins are
   * plugins (P6.8, P6.9), a marker is resolved by the source's id instead, and this field goes.
   */
  marker: SubscriptionMarker;
  /** What people call such a key: `sign-in`, `subscription`. */
  kind: string;
  /** The bot's environment for a key of `account` (no secret: an organisation's or account's id): placeholders only. */
  env(account: string): Readonly<Record<string, string>>;
  wire: readonly Wire[];
  /** `KeyUse.connectorWire`. */
  connectorWire?: readonly Wire[];
  /** `KeyUse.accountConnectors`. */
  accountConnectors?: boolean;
  /**
   * A bot on such a key while Household holds no token for it (being renewed, or ended): `empty` places it with an
   * empty credential, which the provider refuses until a token comes; `refuse` leaves it unavailable instead (`needs:
   * key`) until a reload finds a token, while the rest is placed.
   */
  withoutToken: "empty" | "refuse";
}

/**
 * The source use of `agent` whose marker `value` starts with (its account well-formed or not: a marker is never a
 * credential); undefined for any other value.
 */
export function sourceUseOf(agent: Pick<AgentAdapter, "accepts">, value: string): SourceUse | undefined {
  return agent.accepts?.find((use) => value.startsWith(use.marker.prefix));
}

/** A key as a harness's model discovery is told of it: its provider, its kind and its account (a sign-in's), never its value. */
export interface ModelsKey { provider: Provider; kind: string; account?: string }

/** How `agent` runs on a key, and the account it names when it is one of its sources' sign-ins. */
export interface KeyMatch { use: KeyUse; account?: string }

const copyWire = (wire: readonly Wire[]) => wire.map(({ target, header, prefix }) => ({ target: { ...target }, header, prefix }));
/** Whether `value` has the shape of a key kind's values (`KeyKindSpec.match`): its prefix, within its lengths. */
export const fitsKeyShape = ({ prefix, minLength, maxLength }: KeyKindSpec["match"], value: string) =>
  value.startsWith(prefix) && (minLength === undefined || value.length >= minLength) && (maxLength === undefined || value.length <= maxLength);

/**
 * What a key of one of `harness`'s providers that is none of its kinds or sign-ins is told (`AgentAdapter.keyProblem`),
 * in core's words for every harness, built-in or a plugin's (p6-design.md A.4): each source it accepts (`uses`: the
 * source's id and its marker's label) with the command that signs in through Household, then each of its key kinds
 * with its prefix and its `help`. Never a value.
 */
export function keyProblemOf(harness: { label: string; keys: readonly Pick<KeyKindSpec, "kind" | "match" | "help">[] }, uses: readonly { source: string; label: string }[]): string {
  const ways = [
    ...uses.map(({ source, label }) => `${label} (sign in through Household: \`house key signin ${source} <name>\`, or Sign in on the admin's Keys page)`),
    ...harness.keys.map(({ kind, match, help }) => `${kind} (${match.prefix}…${help ? `, ${help}` : ""})`),
  ];
  const listed = ways.length > 1 ? `${ways.slice(0, -1).join(", ")} or ${ways.at(-1)}` : ways[0];
  return `not a key ${harness.label} runs on${listed ? `: ${listed}` : ""}`;
}

/**
 * How `agent` runs on a key of `provider` whose value is `value`, from what it declares: a sign-in of one of its
 * sources (`accepts`: the value starts with the source's marker, its account well-formed), else the first of its key
 * kinds for that provider whose shape the value has. Otherwise why not, never repeating the value.
 *
 * Temporary until the sign-ins are plugins (P6.8, P6.9): the markers are the ones the harness's uses carry (`SourceUse.marker`), and a source is
 * matched to its use by object identity (`knownCredentialSources`); then core resolves a marker by its source's id,
 * from the installed sources, on or off.
 */
export function matchKey(agent: Pick<AgentAdapter, "name" | "providers" | "keys" | "accepts" | "keyProblem">, provider: Provider, value: string): KeyMatch | { problem: string } {
  if (!agent.providers.includes(provider)) return { problem: `${agent.name} runs on ${agent.providers.join(" or ")} keys, not ${provider}` };
  for (const use of agent.accepts ?? []) {
    if (!value.startsWith(use.marker.prefix)) continue;
    const account = use.marker.account(value);
    // A marker is never a credential, its account malformed or not: no key kind may take it (`sourceUseOf` agrees).
    if (account === undefined) return { problem: agent.keyProblem };
    // A harness plugin's placeholders for the account run as its code: one that throws (or gives what is no placeholder)
    // is this key's problem alone, never every placement's.
    let env: Record<string, string>;
    // Its words without a log ref: a problem is told apart by its words (`ConfigStore`), and a ref is new each time.
    try { env = { ...use.env(account) }; } catch (error) { const words = error instanceof Error ? error.message.replace(/\s*\(ref [0-9a-f]{8}\)/g, "").slice(0, 200) : ""; return { problem: `${agent.name} could not make the placeholders of this ${use.marker.label}${words ? ` (${words})` : ""}` }; }
    return {
      use: { kind: use.kind, ...(use.accountConnectors === undefined ? {} : { accountConnectors: use.accountConnectors }), env, wire: copyWire(use.wire), ...(use.connectorWire ? { connectorWire: copyWire(use.connectorWire) } : {}) },
      account,
    };
  }
  const kind = agent.keys.find((each) => each.provider === provider && fitsKeyShape(each.match, value));
  if (kind) return { use: { kind: kind.kind, env: { ...kind.env }, wire: copyWire(kind.wire) } };
  return { problem: agent.keyProblem };
}

/** `matchKey`'s use alone. */
export function keyUse(agent: Pick<AgentAdapter, "name" | "providers" | "keys" | "accepts" | "keyProblem">, provider: Provider, value: string): KeyUse | { problem: string } {
  const found = matchKey(agent, provider, value);
  return "problem" in found ? found : found.use;
}

/** A prompt as core compares it: no control characters, every run of whitespace one space, trimmed. */
const submitted = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+/g, " ").trim();

/**
 * Whether a prompt its agent says it accepted (`accepted`) is the one Household typed (`typed`): the same text, as
 * core compares them, or the same submission as the harness says (`AgentAdapter.sameSubmission`).
 */
export function sameSubmission(agent: Pick<AgentAdapter, "sameSubmission">, typed: string, accepted: string): boolean {
  const expected = submitted(typed);
  const actual = submitted(accepted);
  return expected === actual || agent.sameSubmission?.(expected, actual) === true;
}

/** An answer a harness gets on every start and takes in its stride: no problem in the log. Exact host and path. */
export interface ExpectedMiss {
  status: number;
  method: string;
  /** A host, `:port` optional (443 by default), as an allowlist names one. */
  host: string;
  /** The path, from its `/`, without a query. */
  path: string;
}

/** Whether a logged request (`target`: host, `:port` when not 443, path) is one of `misses`. */
export function expectedMiss(misses: readonly ExpectedMiss[], request: { status: number; method: string; target: string }): boolean {
  return misses.some((miss) => {
    if (miss.status !== request.status || miss.method !== request.method) return false;
    const [host, port = "443"] = miss.host.split(":");
    const targets = port === "443" ? [`${host}${miss.path}`, `${host}:443${miss.path}`] : [`${host}:${port}${miss.path}`];
    return targets.includes(request.target);
  });
}

/**
 * The contract for one kind of agent: what Household needs to build, start, watch and talk to a pet.
 * It is not IO-free domain logic — it names an image dir and talks to the container through `Exec` — but it
 * knows nothing of Docker or the daemon. Core owns the shape; each adapter (src/agent-adapters/<name>/) fills it in,
 * so a new agent needs no change here.
 */
/** A dialog drawn on the agent's screen: what it asks and the options, each identified by its adapter's `key`. */
export interface ScreenDialog {
  question: string;
  options: { key: string; label: string; description?: string }[];
  /** The dialog as drawn, whole, for the adapter to tell it is still the same one (the rest may be cut to fit). */
  drawn?: string;
}

/**
 * What came of choosing an option of a dialog on screen: `taken`, pressed and that dialog is no longer drawn;
 * `gone`, it had already gone (answered in the terminal, say) before any key that could answer it was pressed;
 * `not-pressed`, nothing pressed and the dialog may still wait (it changed, never held still, or the key is not one
 * of its options); `not-taken`, a key went (or may have gone) to it, but the same dialog is still drawn or nothing
 * conclusive was seen: the answer may be lost; `fenced`, its caller's guard (`CommitGuard`) refused a key right before
 * it went: nothing answering it was pressed (an arrow, at most, that answers nothing). Never pressed again.
 */
export type ScreenChoice = "taken" | "gone" | "not-pressed" | "not-taken" | "fenced";

/**
 * Whether an irreversible step may still be taken: asked synchronously immediately before it, after its last await
 * (a bot held meanwhile, its workspace paused, say). False: the step is not taken. An adapter asks it right before
 * every key it sends a dialog or a stop: one refused there sends nothing more (`fenced`).
 */
export type CommitGuard = () => boolean;

/** Recovery of a scheduled draft already pasted, but not submitted, while another native turn runs. */
export interface SubmissionWait {
  canWait(): boolean;
  /** Exact prompt acceptance is sufficient even if the owner submitted it in the terminal. */
  accepted(): boolean;
  /** Reconcile lost busy hooks only after quiet and a fresh, unchanged native-idle observation. */
  recoverIdle(probe: () => Promise<boolean>): Promise<void>;
}

/**
 * What core knows of a harness without running its driver (p6-design.md A.2.2): its static half, the same for a
 * built-in adapter and for what a plugin's harness describes plus its manifest. Daemonless code (the CLI's config check,
 * key matching, setup, expected misses, attach) reads only this, so it can neither launch nor talk to a bot: the type
 * says so. `envNames`: every variable its driver sets (a plugin's manifest's; a built-in's found once from its pure `env`).
 */
export type HarnessFacts = Pick<AgentAdapter,
  "name" | "label" | "description" | "setup" | "home" | "skillsDirectory" | "workspaceSkillsDirectory"
  | "workspaceInstructionsFile" | "instructionOverrides" | "formerInstructionsFiles" | "sessionFile"
  | "attach" | "terminalSnapshot" | "models" | "defaultModel" | "acceptsModel" | "modelOptions"
  | "acceptsReasoningEffort" | "judgeFailures" | "modes" | "settings" | "allowance" | "providers" | "keys" | "accepts"
  | "keyProblem" | "reservedEnv" | "sameSubmission" | "expectedMisses" | "dialogWaitMs" | "isPlaceholder"
  | "credentialHeaders" | "accountConnectors"> & { readonly envNames: readonly string[] };

export interface AgentAdapter {
  readonly name: string;
  /** What people call it: «Claude Code». */
  readonly label: string;
  /**
   * A plugin's harness: the run of its plugin's code (its activation's generation) this adapter calls into; another
   * run's is another driver (`sameDriver`). Absent for core's own.
   */
  readonly generation?: number;
  /**
   * A plugin's harness: how many times what it described threw as it judged a bot's settings (`acceptsModel`,
   * `acceptsReasoningEffort`), so far. Placement reads it around its own judging: a bot judged so is kept as it is
   * (p6-design.md §2.2), never unavailable for it. Absent for core's own.
   */
  judgeFailures?(): number;
  /** What it is in a line, beside its name where a harness is chosen: whose agent, the keys it runs on. */
  readonly description?: string;
  /** The providers setup offers for it, each with its keys pasted in (`core/onboarding.ts`); absent: setup offers none. */
  readonly setup?: readonly ProviderSetup[];
  /**
   * Docker build context with a Dockerfile. The image's entrypoint is the agent's main process. None: Household has no
   * folder for it (a release's bundled harness plugin), and its image comes from the release's image lock, by name.
   */
  readonly imageContext?: string;
  /** The agent user's home; Household keeps it on a per-pet volume so memory survives restarts. */
  readonly home: string;
  /** User skill discovery path relative to home; connected to the house directory. */
  readonly skillsDirectory?: string;
  /** Skill discovery path relative to the harness working directory, edited in the pet Skills tab. */
  readonly workspaceSkillsDirectory?: string;
  /**
   * The project instruction file the harness reads in its working directory (`~/work`), such as `AGENTS.md`.
   * Household links it there to the pet's one document. Project-level, not user-level: a sideworker shares its
   * parent's home at the same path, and a harness that looks for instructions in the folders above its own would
   * find user-level ones (`~/.<harness>/…`) above every project in that home. Nothing a sideworker opens is in `~/work`.
   */
  readonly workspaceInstructionsFile?: string;
  /** Files in the working directory that would hide that one, relative to it. */
  readonly instructionOverrides?: readonly string[];
  /** Where earlier Household versions linked the document, relative to the home: links that are retired now. */
  readonly formerInstructionsFiles?: readonly string[];
  /** Agent-specific environment: CA trust, Household's URLs and instructions, the model (the key's placeholders are its kind's). */
  env(context: PetContext): Record<string, string>;
  /**
   * Every variable its `env` sets: a plugin's harness's manifest's (`provides.harnesses[].envNames`, its `env` held to
   * it), a built-in's found once from its pure `env` (`withEnvNames`). What a workspace secret's variable is checked against.
   */
  readonly envNames: readonly string[];
  /** Picker seeds (also the strict allowed ids when acceptsModel is absent), and the default model. */
  readonly models: readonly string[];
  readonly defaultModel: string;
  /** Optional native picker, for a key of this kind and account (never its value): it says whether its VM runs on it. */
  listModels?(exec: Exec, key: ModelsKey): Promise<AgentModel[]>;
  /** Explicit offline model ids accepted beyond picker seeds; availability is still verified by the agent. */
  acceptsModel?(id: string): boolean;
  /** Static capabilities when native discovery is unavailable. */
  modelOptions?(model: string): AgentModel;
  /** Validates an explicit effort for this model; omission keeps the harness default. */
  acceptsReasoningEffort?(model: string, effort: string): boolean;
  /**
   * The permission modes a pet of this agent may run in (`pets.<p>.mode`: how much it may do without asking), as
   * the agent names them (`id`) and people call them (`label`), and the one it runs in when the config names
   * none. Absent: the agent has no modes.
   */
  readonly modes?: { readonly options: readonly { id: string; label: string; description?: string }[]; readonly default: string; readonly aliases?: Readonly<Record<string, string>> };
  /** Its own settings (`pets.<p>.settings`); absent: it has none. */
  readonly settings?: readonly AgentSetting[];
  /**
   * Its account connectors as its manifest declares them (a plugin harness's): the setting that turns them on for a bot,
   * and the hosts only they reach. Core decides from this, never from its settings' flags or its wire, where a key's
   * value goes (`placedKeyUse`). Absent (a built-in's): its setting with `needsAccountConnectors`, and its source uses'
   * `connectorWire`, as before.
   */
  readonly accountConnectors?: { readonly setting: string; readonly hosts: readonly Endpoint[]; readonly env?: string };
  /** How its provider reports a subscription's allowance; absent: it cannot be metered (nothing is refused). */
  readonly allowance?: AllowanceReader;
  /** The providers whose keys it runs on (a pet of it runs on one key of one of them). */
  readonly providers: readonly Provider[];
  /** The literal credentials it runs on, tried in this order (`matchKey`). */
  readonly keys: readonly KeyKindSpec[];
  /** The credential sources whose sign-ins it runs on; absent: none, its keys are all credentials. */
  readonly accepts?: readonly SourceUse[];
  /**
   * What a key of one of its providers that is none of its kinds or sign-ins is told: what such a key looks like and
   * where one comes from, always in core's words (`keyProblemOf`). Never a value.
   */
  readonly keyProblem: string;
  /**
   * Prefixes of environment variable names it sets or reads itself: no workspace secret may take one (core reserves
   * its own names beside them).
   */
  readonly reservedEnv?: readonly string[];
  /**
   * Whether a prompt it says it accepted is the one typed though the texts differ (as core compares them, both
   * normalized: `sameSubmission`): its own transport envelope around it, say. Absent: only the same text is.
   */
  sameSubmission?(typed: string, accepted: string): boolean;
  /** Answers it gets on every start and takes in its stride: the log shows them as no problem. */
  readonly expectedMisses?: readonly ExpectedMiss[];
  /**
   * The longest its own hook waits for the answer to a dialog Household puts to its person: Household's wait ends
   * `DIALOG_MARGIN_MS` before it, so its answer comes first (never sooner than `DIALOG_MIN_WAIT_MS`: `dialogLimit`).
   * Absent: it sets no limit of its own.
   */
  readonly dialogWaitMs?: number;
  /**
   * Whether `value` is a placeholder it gives a pet in place of a key that none of its kinds matches (one made per
   * account, say): typed as a key, it is refused. Absent: its placeholders are all values its kinds match.
   */
  isPlaceholder?(value: string): boolean;
  /**
   * For each host its keys go to, every header that carries a credential there (`authorization`, `x-api-key`):
   * the gateway removes them all and sets just the pet's key's.
   */
  readonly credentialHeaders: readonly { target: Endpoint; headers: readonly string[] }[];
  /**
   * Whether the agent waits for input; `output` is what it looked at, for the log. `mode`: the permission mode
   * it was started in; `warning` when it can see it runs in another (one its model does not have, say).
   */
  isReady(exec: Exec, mode?: string): Promise<{ ready: boolean; output?: string; warning?: string }>;
  /** True only when the session is idle and safe for a scheduled prompt; unknown means false. */
  isIdle?(exec: Exec): Promise<boolean>;
  /** Turns one payload the agent posted to `PetContext.eventsUrl` into events (none if irrelevant). */
  translate(payload: unknown): AgentEvent[];
  /** Dialogs Household can answer for the person; without them, dialogs stay in the agent's session. */
  readonly dialogs?: {
    /** The dialog in a payload that waits for its answer (the agent holds the request open); undefined otherwise. */
    ask(payload: unknown): DialogQuestion | undefined;
    /** The answer to the agent for a payload `ask` read a dialog from. */
    answer(payload: unknown, answer: DialogAnswer): unknown;
  };
  /**
   * Types `text` into the agent as a message from its person. Refuses when it can see that input would land
   * somewhere else, e.g. in an open dialog. `canSubmit` is asked again right before the text is submitted, so
   * the caller can stop it when it learned of a dialog in the meantime. `wait` optionally lets the adapter
   * keep its own pasted draft while a temporary busy turn ends, without pasting it again. It must become false
   * when the session is replaced, suspended or blocked by a dialog.
   */
  send(exec: Exec, text: string, canSubmit: () => boolean, wait?: SubmissionWait): Promise<SendResult>;
  /**
   * Stops what the agent is doing (its turn), as a person would in its session, once, and sees that it did:
   * `stopped` (it waits for input; `leftover`: text it left in its input), `idle` (it was doing nothing: nothing
   * was pressed), `failed` (it could not tell it stopped), `fenced` (`still` refused right before a key: nothing was
   * pressed). Absent: the agent cannot be stopped from outside.
   */
  interrupt?(exec: Exec, still?: CommitGuard): Promise<{ status: "stopped" | "idle" | "failed" | "fenced"; leftover?: string }>;
  /** Resume pointer filename in home; detached while the VM is stopped on explicit restart. */
  readonly sessionFile?: string;
  /** Whether a dialog is on screen; undefined when it cannot tell. Unknown is blocked, never proof of a dialog's appearance. */
  dialogVisible(exec: Exec): Promise<boolean | undefined>;
  /**
   * A dialog no hook brought (one only seen on screen), read off the screen so its person can answer it from the
   * chat: its question and options. `read` is undefined when no such dialog is drawn or it cannot be
   * read; `choose` selects the option only while that same dialog is still drawn, and says what came of it; `still`
   * is asked right before each key (`fenced` once it refuses).
   */
  readonly screenDialog?: {
    read(exec: Exec): Promise<ScreenDialog | undefined>;
    choose(exec: Exec, dialog: ScreenDialog, key: string, still?: CommitGuard): Promise<ScreenChoice>;
  };
  /** Interactive command (with a TTY) that puts a person into the agent's session, if it has one. */
  readonly attach?: string[];
  /** Fixed read-only screen capture command; no caller-supplied arguments or terminal input. */
  readonly terminalSnapshot?: readonly string[];
}

/** How an agent runs on one key (none of it holds the value). */
export interface KeyUse {
  /** What kind of key it is, as people call it: `subscription`, `API key`. */
  kind: string;
  /** The pet's environment for it: a placeholder in the shape of such a key, never the value. */
  env: Record<string, string>;
  /** Where the gateway puts the value: on requests to `target`, header `header` becomes `prefix` + the value. */
  wire: { target: Endpoint; header: string; prefix: string }[];
  /** The account's own connectors (claude.ai's, ChatGPT's apps) can reach the bot on this key: a sign-in's. */
  accountConnectors?: boolean;
  /**
   * Where the value goes too, only for a bot that turned the account's connectors on (a setting with
   * `needsAccountConnectors`), never for a scout: the connectors' own hosts, unreachable otherwise.
   */
  connectorWire?: { target: Endpoint; header: string; prefix: string }[];
}

/**
 * The key's use as the gateway applies it to one pet: its account connectors' hosts join its wire only when the pet
 * turned the account's connectors on and is no scout. For a harness that declares its connectors (`accountConnectors`,
 * its manifest's), core decides it from that alone: the setting is the declared one, and a connector host reaches the
 * value only through the use's `connectorWire` and only then, whatever else its driver declared.
 */
export function placedKeyUse(use: KeyUse, agent: Pick<AgentAdapter, "settings" | "accountConnectors">, settings: Record<string, string> | undefined, scout: boolean): KeyUse {
  const { connectorWire, ...rest } = use;
  const declared = agent.accountConnectors;
  if (!declared) {
    const on = !scout && (agent.settings ?? []).some((setting) => setting.needsAccountConnectors && settings?.[setting.key] === "true");
    return on && connectorWire?.length ? { ...rest, wire: [...rest.wire, ...connectorWire] } : rest;
  }
  const connector = (target: Endpoint) => declared.hosts.some((host) => host.host === target.host && host.port === target.port);
  const on = !scout && settings?.[declared.setting] === "true";
  const wire = [...rest.wire.filter((each) => !connector(each.target)), ...(on ? (connectorWire ?? []).filter((each) => connector(each.target)) : [])];
  return { ...rest, wire };
}

/**
 * The variable a harness declares for its account connectors (`accountConnectors.env`), as core sets it in a bot's
 * environment: "true" only for a bot that turned the declared setting on, on a key whose account brings its connectors,
 * and no scout; "false" otherwise. None when it declares none. Its driver never sets it.
 */
export function connectorEnv(agent: Pick<AgentAdapter, "accountConnectors">, settings: Record<string, string> | undefined, keyUse: Pick<KeyUse, "accountConnectors">, scout: boolean): Record<string, string> {
  const declared = agent.accountConnectors;
  if (!declared?.env) return {};
  return { [declared.env]: !scout && keyUse.accountConnectors === true && settings?.[declared.setting] === "true" ? "true" : "false" };
}

/**
 * A kept placement's key use (its harness not working, the bot placed as it last was): the account connectors' hosts
 * withdrawn at once when the bot's current settings no longer turn them on (or it is a scout), from what its harness
 * declares (`accountConnectors`, its manifest's: no driver asked). Never widened: one turned on meanwhile waits for a
 * placement of a working harness. A harness that declares none: its use as it was.
 */
export function withdrawnKeyUse(use: KeyUse, agent: Pick<AgentAdapter, "accountConnectors">, settings: Record<string, string> | undefined, scout: boolean): KeyUse {
  const declared = agent.accountConnectors;
  if (!declared || (!scout && settings?.[declared.setting] === "true")) return use;
  const connector = (target: Endpoint) => declared.hosts.some((host) => host.host === target.host && host.port === target.port);
  return { ...use, wire: use.wire.filter((each) => !connector(each.target)) };
}

/**
 * Whether `value` is one of a harness's per-account placeholders, by its manifest's rule (`placeholders`): it ends with
 * `suffix` and, when declared, has exactly `segments` dot-separated parts. The one matcher of typed keys, on or off.
 */
export function placeholderMatches(rule: { readonly suffix?: string; readonly segments?: number } | undefined, value: string): boolean {
  if (rule?.suffix === undefined || !value.endsWith(rule.suffix)) return false;
  return rule.segments === undefined || value.split(".").length === rule.segments;
}

export type SendResult =
  | { status: "sent" }
  /** Nothing was typed: the caller may try again later. */
  | { status: "refused"; reason: string; blockedBy?: "dialog" }
  /** The text may sit in the agent's input, not submitted: trying again could type it twice. */
  | { status: "stuck"; reason: string };

export interface PetContext {
  /** Scouts must not inherit account integrations. */
  scout?: boolean;
  /** Override the native home and initial cwd for an isolated sideworker session. */
  home?: string;
  workspace?: string;
  /** Exact configured guest shares, never their parent or host paths. The adapter skips absent folders at launch. */
  additionalDirectories?: readonly string[];
  /** Path inside the container of the CA certificate the gateway's interception certificates chain to. */
  caCertPath: string;
  /** Where the agent posts its events (JSON, POST). The answer body goes back to the agent. */
  eventsUrl: string;
  /** Household's MCP server for the pet (streamable HTTP): the `reply` tool. */
  mcpUrl: string;
  /** Household's standing instructions, for the agent's system prompt (or its equivalent). */
  instructions: string;
  /** A model accepted by the adapter: the config's, or its default. */
  model: string;
  /** Explicit model reasoning effort; absent leaves the native harness default. */
  reasoningEffort?: string;
  /** One of the agent's `modes`, the same way; undefined for an agent without modes. */
  mode?: string;
  /** The agent's own settings the config sets (each one of its `settings`, a valid option); absent when none. */
  settings?: Readonly<Record<string, string>>;
}

/** How long before a harness's own dialog limit (`AgentAdapter.dialogWaitMs`) Household's wait for its person ends. */
export const DIALOG_MARGIN_MS = 30_000;

/**
 * The least a dialog is put to its person for, whatever its harness declares: a harness whose own limit leaves less
 * than this after the margin still gets it (a card with no time to answer would only be refused at once).
 */
export const DIALOG_MIN_WAIT_MS = 5_000;

/**
 * The longest Household may wait for a person's answer to a dialog of `agent`: its harness's own limit less the margin,
 * at least `DIALOG_MIN_WAIT_MS`; undefined, as long as it likes, when the harness declares no finite limit.
 */
export const dialogLimit = (agent: Pick<AgentAdapter, "dialogWaitMs">): number | undefined =>
  agent.dialogWaitMs === undefined || !Number.isFinite(agent.dialogWaitMs) ? undefined : Math.max(DIALOG_MIN_WAIT_MS, agent.dialogWaitMs - DIALOG_MARGIN_MS);

/** The harness of a bot whose config names none (the claude-code-tmux adapter's name). */
export const DEFAULT_HARNESS = "claude-code-tmux";

/** The contexts a harness's environment is asked with to find the variables it sets: every way a launch differs. */
export function probeContexts(agent: Pick<AgentAdapter, "defaultModel" | "home" | "settings" | "modelOptions" | "modes">): PetContext[] {
  const base: PetContext = { caCertPath: "/ca", eventsUrl: "http://relay/events", mcpUrl: "http://relay/mcp", instructions: "", model: agent.defaultModel };
  const settings = (agent.settings ?? []).flatMap((setting) => setting.options.map((option) => ({ [setting.key]: option.id })));
  const efforts = agent.modelOptions?.(agent.defaultModel).supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort) ?? [];
  return [
    base,
    { ...base, scout: true, home: agent.home, workspace: "/work" },
    { ...base, home: `${agent.home}/sideworker`, workspace: "/work/repo" },
    ...settings.map((each) => ({ ...base, settings: each })),
    ...(agent.modes?.options ?? []).map((option) => ({ ...base, mode: option.id })),
    ...efforts.map((reasoningEffort) => ({ ...base, reasoningEffort })),
  ];
}

/**
 * A built-in adapter with the variables its `env` sets (`AgentAdapter.envNames`), found once by asking its `env` (pure)
 * in every probe context: what daemonless code knows of them without its driver.
 */
export function withEnvNames<A extends Omit<AgentAdapter, "envNames">>(agent: A): A & { readonly envNames: readonly string[] } {
  const names = new Set<string>();
  for (const context of probeContexts(agent)) {
    try { for (const name of Object.keys(agent.env(context))) names.add(name); } catch { /* one context it can't make: the others say */ }
  }
  return { ...agent, envNames: [...names] };
}

/** Where a harness keeps its files in the guest: what skill and instruction links are made and retired for. */
export type HarnessLayout = Pick<HarnessFacts, "name" | "skillsDirectory" | "workspaceSkillsDirectory" | "workspaceInstructionsFile" | "formerInstructionsFiles">;

/** Harness `name`'s layout from its manifest's `files`. */
export const layoutOfFiles = (name: string, files: HarnessFiles): HarnessLayout => ({ name, ...(files.skills === undefined ? {} : { skillsDirectory: files.skills }), ...(files.workspaceSkills === undefined ? {} : { workspaceSkillsDirectory: files.workspaceSkills }), ...(files.instructions === undefined ? {} : { workspaceInstructionsFile: files.instructions }), ...(files.formerInstructions === undefined ? {} : { formerInstructionsFiles: files.formerInstructions }) });
