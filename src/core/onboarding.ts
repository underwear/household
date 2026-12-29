import type { AgentModel } from "./agent";
import type { Provider } from "./keys";
import { DEFAULT_PET_CPUS, DEFAULT_PET_MEMORY_MIB } from "./resources";

/**
 * What setup offers, the same in the web admin (/setup) and `house onboard`: the ways to give Household a model (a
 * provider, then how to sign in: drawn from what the harnesses and credential sources declare, `setupCatalog`) and
 * the channels to talk through, each with the steps to get what it needs, and the bot it makes. A step is a line of words with a little markup each front end draws its own way:
 * `code`, **bold** and [text](https://…).
 */

/** A key a harness takes pasted in, as setup offers it: what it is, its key's name, how to get one and what it looks like. */
export interface PastedKeySetup {
  /** Its id among setup's ways, unique in the Household. */
  id: string;
  label: string;
  description: string;
  /** A new key's name in Household. */
  name: string;
  /** What to do to get the credential, in order (guide lines: `code`, **bold**, [text](https://…)). */
  steps: readonly string[];
  /** The field it is pasted in: its label, placeholder, the prefix it must start with, and what a wrong one is told. */
  field: string;
  placeholder: string;
  prefix: string;
  wrong: string;
}

/** A provider a harness runs on, as setup offers it (`AgentAdapter.setup`): its name for people, and its pasted keys. */
export interface ProviderSetup {
  provider: Provider;
  /** The provider as people know it: «Claude». */
  label: string;
  /** What choosing it means: the harness bots run, the plans and keys that do. */
  description: string;
  keys: readonly PastedKeySetup[];
}

/** How setup offers a credential source's sign-in (`CredentialSource.setup`). */
export interface SigninSetup {
  /** What it is in a line: the plans it takes, what bots get with it, how often to sign in again. */
  description: string;
  /** A new key's name in Household. */
  keyName: string;
  /** The way to pick when unsure. */
  recommended?: true;
  /** Where its provider says what to allow when it refuses the sign-in (an https address). */
  help?: string;
  /**
   * What bots get of the account with it besides its model, in the product's own words («claude.ai connectors»):
   * another kind of key has none, and the admin says so in these words. Absent: nothing more.
   */
  connectors?: string;
}

/** A provider setup offers: by its id, as people know it, and the harness its keys run. */
export interface ProviderOption {
  id: Provider;
  label: string;
  description: string;
  /** The harness its keys run, and its name for people. */
  harness: string;
  harnessLabel: string;
  /**
   * Whether that harness runs bots now (its plugin on): a new bot is set up only on a key of a runnable one. False:
   * offered for its sign-ins alone (the Keys page lists every sign-in, whatever harness is on).
   */
  runnable: boolean;
  /** The plugin that provides that harness, when one does (to say how to turn it on). */
  plugin?: string;
  /**
   * Why that plugin can't run, when it is not merely off (its failure, as the plugin's own words say it: an older
   * Household's local copy of its id installed, say, with the way out). Turning it on would not help: these words do.
   */
  problem?: string;
}

/**
 * How a key gets in: pasted (with what it must look like), or signed in through a credential source by its flow kind
 * (`code`: a link, then the code its page shows; `device`: a code entered at a link), which Household runs.
 */
export type KeyInput =
  | { kind: "paste"; label: string; placeholder: string; prefix: string; wrong: string }
  | {
    kind: "signin"; source: string; service: string; flow: "code" | "device"; connectors?: string;
    /** Signing in again keeps the key's account: another one is refused (a stored source's, A5); absent: it may move. */
    keepsAccount?: true;
  };

export interface KeyMethod {
  id: string;
  provider: Provider;
  label: string;
  description: string;
  /** The key's name in Household. */
  name: string;
  /** What to do to get the credential, in order. */
  steps: string[];
  input: KeyInput;
  /** The one to pick when unsure. */
  recommended?: true;
}

/** What setup offers for a model: the providers, then the ways to give one a key, each with its provider. */
export interface SetupCatalog {
  providers: ProviderOption[];
  methods: KeyMethod[];
}

/** What a harness declares for setup (`AgentAdapter`). */
export interface SetupHarness {
  readonly name: string;
  readonly label: string;
  readonly setup?: readonly ProviderSetup[];
  readonly accepts?: readonly { readonly source: string }[];
}

/** What a credential source declares for setup (`CredentialSource`). */
export interface SetupSource {
  readonly id: string;
  /** Its sign-ins are stored by core for its plugin (a key keeps its account when signed in again, A5). */
  readonly stored?: true;
  /** The harness its sign-ins reach. */
  readonly harness: string;
  readonly provider: Provider;
  readonly service: string;
  readonly connect?: "code" | "device";
  readonly setup?: SigninSetup;
}

/**
 * What to do when `service` refuses a device sign-in, with where it says how (`help`, an https address): in setup's
 * steps (the admin) and said by the terminal only when a sign-in failed. Undefined without a usable address.
 */
export function deviceCodeRefusal(service: string, help: string | undefined): { words: string; help: string } | undefined {
  return help && /^https:\/\/[^\s)]+$/.test(help) ? { words: `If ${service} refuses device codes, allow them in its security settings`, help } : undefined;
}

/** A sign-in's steps, in core's words, by its flow kind: the same for every source of that kind. */
function signinSteps(flow: "code" | "device", service: string, harness: string, help: string | undefined): string[] {
  if (flow === "code") {
    return [
      `Household starts ${harness}'s own sign-in for you and shows its link.`,
      "Open the link on any device, your phone too, and sign in to the account your bots should use.",
      `Paste the code ${service} shows. Household keeps the sign-in fresh, and asks you to sign in again when ${service} ends it.`,
    ];
  }
  const refusal = deviceCodeRefusal(service, help);
  const allow = refusal ? ` ${refusal.words} ([help](${refusal.help})).` : "";
  return [
    "Start the sign-in: Household shows a link and a one-time code.",
    `Open the link, sign in to ${service} and enter the code.${allow}`,
    "Setup goes on by itself once you are signed in.",
  ];
}

/**
 * What setup offers, from the declarations: each harness's providers (the first harness of a provider runs its keys),
 * and for each, the sign-ins of the sources the harness accepts (recommended first, as declared), then its pasted keys.
 * Every other source's sign-in comes after, whatever harness is on (p6-design.md A.2.5), under its provider: offered as
 * its source's service when no harness given offers it, never under a provider another harness offers; its steps name
 * its harness by `label`.
 */
export function setupCatalog(harnesses: Iterable<SetupHarness>, sources: readonly SetupSource[], label: (harness: string) => string = (harness) => harness, plugin: (harness: string) => string | undefined = () => undefined, problem: (harness: string) => string | undefined = () => undefined): SetupCatalog {
  const providers: ProviderOption[] = [];
  const methods: KeyMethod[] = [];
  const signin = (source: SetupSource & { setup: SigninSetup; connect: "code" | "device" }, harnessLabel: string): KeyMethod => ({
    id: source.id, provider: source.provider, name: source.setup.keyName,
    label: `Sign in to ${source.service}`, description: source.setup.description,
    steps: signinSteps(source.connect, source.service, harnessLabel, source.setup.help),
    input: { kind: "signin", source: source.id, service: source.service, flow: source.connect, ...(source.setup.connectors ? { connectors: source.setup.connectors } : {}), ...(source.stored ? { keepsAccount: true as const } : {}) },
    ...(source.setup.recommended ? { recommended: true as const } : {}),
  });
  const withPlugin = (harness: string) => {
    const id = plugin(harness);
    if (id === undefined) return {};
    const why = problem(harness);
    return why === undefined ? { plugin: id } : { plugin: id, problem: why };
  };
  const offersSignin = (source: SetupSource): source is SetupSource & { setup: SigninSetup; connect: "code" | "device" } => !!source.setup && !!source.connect;
  for (const harness of harnesses) {
    for (const offered of harness.setup ?? []) {
      if (providers.some((each) => each.id === offered.provider)) continue;
      providers.push({ id: offered.provider, label: offered.label, description: offered.description, harness: harness.name, harnessLabel: harness.label, runnable: true, ...withPlugin(harness.name) });
      for (const use of harness.accepts ?? []) {
        const source = sources.find((each) => each.id === use.source);
        if (!source || !offersSignin(source) || source.provider !== offered.provider) continue;
        methods.push(signin(source, harness.label));
      }
      for (const key of offered.keys) {
        methods.push({
          id: key.id, provider: offered.provider, name: key.name, label: key.label, description: key.description, steps: [...key.steps],
          input: { kind: "paste", label: key.field, placeholder: key.placeholder, prefix: key.prefix, wrong: key.wrong },
        });
      }
    }
  }
  for (const source of sources) {
    if (!offersSignin(source) || methods.some((method) => method.id === source.id)) continue;
    // Under a provider another harness offers, it would read as that harness's: offered only under its own harness's.
    const offered = providers.find((each) => each.id === source.provider);
    if (offered && offered.harness !== source.harness) continue;
    if (!offered) providers.push({ id: source.provider, label: source.service, description: source.setup.description, harness: source.harness, harnessLabel: label(source.harness), runnable: false, ...withPlugin(source.harness) });
    methods.push(signin(source, label(source.harness)));
  }
  return { providers, methods };
}

/**
 * The words for a setup that can make no bot: no harness runs now. Each installed one that is merely off is named with
 * how to turn it on (its plugin: Settings → Plugins, or `house plugin enable <id>`); one that can't run, with its own
 * words (`ProviderOption.problem`: its way out, never "turn it on").
 */
export function noHarnessWords(setup: SetupCatalog): string {
  const unrunnable = setup.providers.filter((each) => !each.runnable && each.plugin);
  const off = [...new Map(unrunnable.filter((each) => each.problem === undefined).map((each) => [each.plugin!, each.harnessLabel])).entries()];
  const blocked = [...new Set(unrunnable.flatMap((each) => (each.problem === undefined ? [] : [each.problem])))];
  if (!off.length && !blocked.length) return "No harness runs bots now: turn one on in Settings → Plugins first.";
  const turnOn = off.length ? `turn ${off.map(([, label]) => label).join(" or ")} on in Settings → Plugins (${off.map(([id]) => `\`house plugin enable ${id}\``).join(" or ")}) first` : "";
  return `No harness runs bots now: ${[turnOn, ...blocked].filter(Boolean).join("; or: ")}.`;
}

/**
 * The words for a key whose harness runs no bots now, when a bot would be made on it: how to turn it on when it is
 * merely off; its plugin's own words (the way out) when it can't run (`ProviderOption.problem`).
 */
export const offHarnessWords = (offered: ProviderOption): string => offered.problem !== undefined
  ? `${offered.harnessLabel} does not run bots now: ${offered.problem}; then set up the bot.`
  : `${offered.harnessLabel} does not run bots now: turn it on in Settings → Plugins${offered.plugin ? ` (\`house plugin enable ${offered.plugin}\`)` : ""}, then set up the bot.`;

/** A setup's providers whose keys can run a new bot now (`ProviderOption.runnable`). */
export const runnableProviders = (setup: SetupCatalog): ProviderOption[] => setup.providers.filter((each) => each.runnable);

export type SetupChannelKind = "telegram-group" | "telegram-private" | "telegram-dm" | "slack-private";

/** A channel setup connects: its kind, what to get ready, and how its owner is found. The first is the one Enter takes. */
export interface ChannelOption {
  kind: SetupChannelKind;
  label: string;
  description: string;
  steps: string[];
  /**
   * What Household finds by itself once it reads the bot (a group it is in): said beside the steps where it does, never
   * where it can't (a webhook kept: nothing is read, the ids are typed).
   */
  found?: string;
}

const BOTFATHER = "In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, choose a name and a username. It gives you a token.";

export const CHANNELS: ChannelOption[] = [
  {
    // plugin-ids: setup's catalog (the admin's /setup, house onboard) offers Telegram's kinds until plugins bring their own setup (step 5)
    kind: "telegram-dm",
    label: "Telegram, Bot DM Basic",
    description: "Your private chat with a bot of yours. Every bot answers there: call one by name, or reply to it.",
    steps: [BOTFATHER, "Paste the token here."],
  },
  {
    // plugin-ids: setup's catalog (the admin's /setup, house onboard) offers Telegram's kinds until plugins bring their own setup (step 5)
    kind: "telegram-private",
    label: "Telegram, Bot DM Threaded",
    description: "Your private chat with a bot of yours, a thread per bot. Needs Threaded Mode on in BotFather.",
    steps: [
      BOTFATHER,
      "In BotFather's Mini App (the menu button), open your bot → **Bot Settings → Threads Settings**.",
      "Turn **Threaded Mode** on, and stop users from creating threads: Household creates them.",
      "Paste the token here.",
    ],
  },
  {
    // plugin-ids: setup's catalog (the admin's /setup, house onboard) offers Telegram's kinds until plugins bring their own setup (step 5)
    kind: "telegram-group",
    label: "Telegram, Groups with topics",
    description: "A group of yours with Topics on, a topic per bot. People you add can talk to the bots as guests.",
    steps: [
      BOTFATHER,
      "Create a group (or open yours) and turn on **Topics** in its settings.",
      "Add your bot to the group and make it an admin with **Manage topics** and **Delete messages**.",
      "Paste the token here.",
    ],
    found: "Household finds the group by itself and checks it.",
  },
  {
    // plugin-ids: setup's catalog (the admin's /setup, house onboard) offers Slack's DM until plugins bring their own setup (step 5)
    kind: "slack-private",
    label: "Slack DM",
    description: "A direct message with a Slack app of yours. Bots answer in threads.",
    steps: [
      "Create a Slack app from the Household manifest and install it in your workspace ([guide](https://agents-household.dev/docs/channels/#slack)).",
      "In the app's settings, copy the **Bot User OAuth Token** (OAuth & Permissions, `xoxb-…`).",
      "Under **Basic Information → App-Level Tokens**, make one with `connections:write` (`xapp-…`).",
      "Paste both here.",
    ],
  },
];

/** Who wrote to a new bot in a private chat while it was set up: its owner, found by the messenger's watch. */
export interface Contact {
  id: string;
  name: string;
  username?: string;
}

/** A group the new bot is in, and what keeps it from being a channel with a topic per bot (none: it is ready). */
export interface FoundGroup {
  id: string;
  title: string;
  problems: string[];
}

/**
 * Watches a new bot for its owner (the first to write in private) and, with `group`, its group, until `timeoutMs`
 * (the messenger's own default when absent) or `signal`: whether it found what it watched for.
 */
export type WatchBot = (token: string, options: {
  group: boolean; signal: AbortSignal; timeoutMs?: number; onContact: (contact: Contact) => void; onGroup: (group: FoundGroup) => void;
  /** The workspace the bot is for and its channel's kind: what a watch the daemon runs for it is asked with. */
  house?: string; kind?: string;
  /**
   * Told the id of the wait a running Household keeps for the bot: kept once the watch ends (not interrupted), for setup
   * to hand the bot over to it by that id (`POST /api/onboarding/setup`); none when the watch runs no such wait.
   */
  onListen?: (id: string) => void;
  /** False: the wait kept for setup, but the bot not read (it can't be: a webhook the owner keeps); the ids are typed. */
  read?: boolean;
}) => Promise<"done" | "timeout">;

/** How a Slack member finds their member ID, for the owner's step. */
export const SLACK_MEMBER_STEPS = ["In Slack, open your profile → **More** (⋯) → **Copy member ID**.", "Paste it here."];

/** A Telegram group's id: a negative number starting with -100. */
export const TELEGRAM_GROUP_ID = /^-100\d{5,16}$/;
/** A Telegram user's id. */
export const TELEGRAM_USER_ID = /^[1-9]\d{0,15}$/;

/** The bot setup makes in a new workspace: an assistant, of the default size as far as the budget allows. */
export const DEFAULT_BOT = { name: "assistant", title: "Assistant" };
export function defaultBotSize(budget: { cpus: number; memoryMiB: number }): { cpus: number; memoryMiB: number } {
  return { cpus: Math.max(1, Math.min(DEFAULT_PET_CPUS, budget.cpus)), memoryMiB: Math.max(512, Math.min(DEFAULT_PET_MEMORY_MIB, budget.memoryMiB)) };
}

/** A model setup offers its bot: its id and label, its reasoning efforts (none: it takes none) and the one it uses unless told. */
export interface BotModelOption { id: string; label: string; efforts: string[]; defaultEffort?: string }

/** A harness as setup offers its bot's model and effort: what it declares (`AgentAdapter` / `HarnessFacts`). */
export interface BotHarness {
  readonly label: string;
  readonly models: readonly string[];
  readonly defaultModel: string;
  acceptsModel?(id: string): boolean;
  modelOptions?(model: string): AgentModel;
  acceptsReasoningEffort?(model: string, effort: string): boolean;
}

/** The models setup offers for its bot, as the harness declares them (in its order), each with its reasoning efforts. */
export function botModelOptions(models: readonly string[], option: (id: string) => AgentModel | undefined): BotModelOption[] {
  return models.map((id) => {
    const declared = option(id);
    const efforts = declared?.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort) ?? [];
    const defaultEffort = declared?.defaultReasoningEffort;
    return { id, label: declared?.label ?? id, efforts, ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}) };
  });
}

/**
 * The bot's model and reasoning effort as setup writes them: each only when it is not the default (the harness's model,
 * the model's own effort), so a bot left on the defaults follows them; or why they are refused (a model the harness
 * does not take, an effort its model does not).
 */
export function botChoice(harness: BotHarness, given: { model?: string | null; reasoningEffort?: string | null }): { model?: string; reasoningEffort?: string } | { refused: string } {
  const model = given.model || harness.defaultModel;
  if (!harness.models.includes(model) && !harness.acceptsModel?.(model)) return { refused: `${harness.label} has no model '${model}': choose one of ${harness.models.join(", ")}` };
  const effort = given.reasoningEffort || undefined;
  const declared = harness.modelOptions?.(model);
  if (effort !== undefined && !harness.acceptsReasoningEffort?.(model, effort)) {
    const efforts = declared?.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort) ?? [];
    return { refused: efforts.length ? `model '${model}' of ${harness.label} takes no reasoning effort '${effort}': choose one of ${efforts.join(", ")}` : `model '${model}' of ${harness.label} takes no reasoning effort: leave it out` };
  }
  // An effort of its own is written with the model it was chosen for: the harness's default model may change later.
  const ownEffort = effort !== undefined && effort !== declared?.defaultReasoningEffort;
  return {
    ...(model === harness.defaultModel && !ownEffort ? {} : { model }),
    ...(ownEffort ? { reasoningEffort: effort } : {}),
  };
}

/** One choice of setup's bot pickers: what it writes (undefined: nothing, the harness's own default), its words, and whether Enter takes it. */
export interface BotPick { value: string | undefined; label: string; isDefault: boolean }

/** The words of the choice that follows the harness: its default, named when known. */
const harnessDefault = (name?: string): string => `Harness default${name ? ` (${name})` : ""}`;

/**
 * The model picker: the harness's models, its default marked; when its default is none of them (a model it picks
 * itself, `auto`, say), a first choice that follows it and writes nothing. Enter takes the marked one.
 */
export function modelPicks(defaultModel: string, models: readonly BotModelOption[]): BotPick[] {
  const listed = models.some((each) => each.id === defaultModel);
  return [
    ...(listed ? [] : [{ value: undefined, label: harnessDefault(defaultModel), isDefault: true }]),
    ...models.map((each) => ({ value: each.id, label: each.label, isDefault: listed && each.id === defaultModel })),
  ];
}

/**
 * The effort picker for a model: its efforts, the one it uses unless told marked; with none declared as its own, a first
 * choice that follows the harness and writes nothing. Empty for a model that takes no effort.
 */
export function effortPicks(model: BotModelOption | undefined): BotPick[] {
  const efforts = model?.efforts ?? [];
  if (!efforts.length) return [];
  const declared = model?.defaultEffort;
  return [
    ...(declared ? [] : [{ value: undefined, label: harnessDefault(), isDefault: true }]),
    ...efforts.map((each) => ({ value: each, label: each, isDefault: each === declared })),
  ];
}

/** A guide line's pieces: words, `code`, **bold** and [text](url) links, in order. */
export type GuidePiece = { kind: "text" | "code" | "bold"; text: string } | { kind: "link"; text: string; href: string };

export function guidePieces(line: string): GuidePiece[] {
  const pieces: GuidePiece[] = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g;
  let at = 0;
  for (const match of line.matchAll(pattern)) {
    if (match.index > at) pieces.push({ kind: "text", text: line.slice(at, match.index) });
    if (match[1] !== undefined) pieces.push({ kind: "code", text: match[1] });
    else if (match[2] !== undefined) pieces.push({ kind: "bold", text: match[2] });
    else pieces.push({ kind: "link", text: match[3]!, href: match[4]! });
    at = match.index + match[0].length;
  }
  if (at < line.length) pieces.push({ kind: "text", text: line.slice(at) });
  return pieces;
}

/** A sensible first budget for a workspace on this machine: half of it, at most 8 vCPU and 16 GiB. */
export function suggestedBudget(host: { cpus: number; memoryMiB: number }): { cpus: number; memoryMiB: number } {
  return { cpus: Math.max(1, Math.min(8, Math.floor(host.cpus / 2))), memoryMiB: Math.max(1, Math.min(16, Math.floor(host.memoryMiB / 1024 / 2))) * 1024 };
}
