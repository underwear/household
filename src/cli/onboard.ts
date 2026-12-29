import { keyKind, knownAgents, setupCatalogOf, shownKeyNote, typedKeyProblem, type HarnessMap } from "../app/agents";
import { describedHarnesses, harnessWantedIn, readBundled } from "../app/bundled-kinds";
import { bundledPlugins, type BundledPlugin } from "../app/plugins";
import { roleOf } from "../core/agent-profile";
import { shownKind } from "../core/channels";
import { HouseholdError } from "../core/errors";
import { findHouse, type Household, type House } from "../core/household";
import { DEFAULT_LIFECYCLE } from "../core/lifecycle";
import { assertName, shownName } from "../core/names";
import type { Provider } from "../core/keys";
import { UnknownOutcome } from "../infra/control-socket";
import { CHANNELS, DEFAULT_BOT, SLACK_MEMBER_STEPS, botChoice, botModelOptions, effortPicks, modelPicks, type BotPick, TELEGRAM_GROUP_ID, TELEGRAM_USER_ID, defaultBotSize, guidePieces, noHarnessWords, offHarnessWords, runnableProviders, suggestedBudget, type ChannelOption, type Contact, type FoundGroup, type KeyMethod, type SetupCatalog, type WatchBot } from "../core/onboarding";
import { gib, petCpuSchema, petMemorySchema, workspaceBudget, type HostCapacity } from "../core/resources";
import type { AlsoChannel, ConfigStore } from "../infra/config-store";
import type { SetupBotProblem } from "../core/plugin";
import type { EditPlan, Routed } from "../app/config-writes";
import { askOr, bold, choose, confirm, dim, green, until, yellow, type Terminal } from "./terminal";
import type { LoginServiceOffer } from "./service";
import { inline } from "./print";
import type { Facts } from "./stores";

export interface OnboardDeps {
  terminal: Terminal;
  config: ConfigStore;
  /** A bot token checked as `house channel add|set` checks it for a channel of `kind` (`chat`: the channel it replaces the bot of). */
  checkBot(token: string, household: Household, house: string, kind: string, chat?: string): Promise<{ own: Record<string, string>; also: AlsoChannel[]; bot: string }>;
  /** A Slack app's two tokens checked, and the DM of member `member` with it (a channel of `kind`): the channel's chat and its owner. */
  checkSlack(tokens: { token: string; appToken: string }, member: string, household: Household, house: string, kind: string): Promise<{ own: Record<string, string>; also: AlsoChannel[]; chat: string; owner: string }>;
  /** A configured bot's @username (of workspace `house`'s channel of `kind`), when its messenger tells. */
  botName(token: string, house: string, kind: string): Promise<string | undefined>;
  /** Watches a new bot for its owner and, with `group`, its group, for a few minutes (or until `signal` aborts). */
  watch: WatchBot;
  /** What a group the bot is in still needs, as workspace `house`'s channel of `kind`. */
  checkGroup(token: string, chat: string, house: string, kind: string): Promise<FoundGroup>;
  /**
   * The group the running Household's wait for a bot (`listen`) found, checked again through that wait (the admin's
   * "check again"): what its setup then takes. None: as `checkGroup` (tests).
   */
  recheckWatched?(listen: string, kind: string): Promise<FoundGroup | undefined>;
  /** What setup offers for a model, from the harnesses' and credential sources' declarations (`setupCatalogOf`). */
  setup: SetupCatalog;
  /** The harnesses a typed key's placeholders are known by (the CLI's one read of the bundled plugins); core's by default. */
  agents?: HarnessMap;
  /**
   * Whether harness `name` runs bots now, asked afresh right before the workspace and the bot are made (`runnableNow`:
   * the running daemon's registry, else a fresh read of household.yaml): a plugin turned off meanwhile makes no bot.
   */
  runnable?: (name: string, locked?: Household) => Promise<boolean>;
  /** Key `name` signed in through source `source`, by the daemon (it makes every sign-in), at `terminal`. */
  signin(source: string, name: string, terminal: Terminal): Promise<void>;
  capacity: HostCapacity;
  /**
   * What keeps Household from reading a new bot of `kind` for workspace `house` that the owner may fix, once asked (its
   * messenger's words: a webhook set elsewhere, say); none when the messenger says nothing; "older": the running
   * Household is of a release that does not ask (restarted, it would).
   */
  botProblem?(token: string, house: string, kind: string): Promise<SetupBotProblem | undefined | "older">;
  /**
   * Whether the running Household's setup takes the bot's model and effort (one of an older release refuses them);
   * true with none running (setup is written here then). By default it does.
   */
  setupTakesBot?(): Promise<boolean>;
  /** Fixes it (by its id), after the owner said yes. */
  fixBotProblem?(token: string, house: string, kind: string, problem: string): Promise<void>;
  /** What this machine still lacks to run pets (said up front, not a stop). */
  missing(): Promise<string[]>;
  daemonUp(): Promise<boolean>;
  /** A Household that answers: the running one, else one started in the background and waited for (bounded); throws, in plain words, when it does not come. */
  ensureDaemon(): Promise<void>;
  notifyDaemon(): Promise<void>;
  /** Runs Household in this terminal: the last step only (it runs until stopped). */
  startDaemon(): Promise<void>;
  /** The login service offered at the end (`house service install`'s own path); none: not offered (`--yes`, tests). */
  loginService?: LoginServiceOffer;
  /**
   * A channel's fields checked as the web checks them (each field's check, one bot per workspace) against `household`,
   * read through `tx` (the one edit, with its ids), with the facts the change's own store `scope` was made with: at the
   * write, under the daemon's lock. By default, as given.
   */
  fields?(scope: ConfigStore, tx: ConfigStore, kind: string, given: Record<string, string>, household: Household, house: string, chat?: string): Promise<{ own: Record<string, string>; also: AlsoChannel[] }>;
  /**
   * The harnesses that run bots as the change's own store (`scope`, made inside its scope) was made with: the database
   * read too (an older Household's local copy of a plugin's id keeps its harness from starting). The bot is written only
   * on one of them. By default `agents`.
   */
  harnessesIn?(scope: ConfigStore): HarnessMap;
  /**
   * Writes what setup chose (`plan`): the daemon's lock first, then once through the running Household's own setup, or
   * here (`offline`, with the store bound to the lock). By default here, through `config` (tests).
   */
  commit?(plan: SetupPlan, offline: (config: ConfigStore) => Promise<Committed>): Promise<Committed>;
}

/**
 * Whether a running Household's answer to a setup asked with `{ bot: {} }` alone says its setup has no `bot` (an older
 * release's strict body names it as no key of its); a current one refuses that body for what is missing, never for it.
 */
export function setupRefusesBot(status: number, body: unknown): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  return status >= 400 && typeof error === "string" && /Unrecognized key/.test(error) && error.includes('"bot"');
}

/** A run's deps, with what it learned on the way: a running Household of an older release (its setup asks less). */
type RunDeps = OnboardDeps & { olderDaemon?: boolean };

/**
 * What setup chose, every answer, written at the end in one go (`OnboardDeps.commit`): nothing of it is written while
 * the questions are asked, so what is checked at the write (under the daemon's lock, or by the running Household) is the
 * config as it is then; a choice of something that changed meanwhile is refused, never written over.
 */
export interface SetupPlan {
  provider: Provider;
  /** A saved key (`kept`), one a sign-in saved (by the daemon, as it signed in), or one typed here, written with the rest. */
  key: { name: string; kept: true; shown: string; saw: KeySeen } | { name: string; kept: false; saw: KeySeen } | { name: string; kept: false; typed: { provider: Provider; value: string; note: string } };
  /** A workspace there is (`shown`: as it was when it was chosen), or a new one with its budget. */
  house: { name: string; kept: true; shown: string } | { name: string; kept: false; cpus: number; memoryMiB: number };
  channel?: PlannedChannel;
  /** Its bot's model and reasoning effort, as chosen (setup writes only what is not a default); absent: the defaults. */
  bot?: { model?: string; reasoningEffort?: string };
  /**
   * The config's revision as the workspace was chosen (its write count and digest): changed by the time setup writes,
   * what was chosen of it (a key, a workspace, a channel there) can't be told to be the same (one deleted and made again
   * reads the same), so it is refused.
   */
  revision: { count: number; digest: string };
}

/** A saved key as the owner chose it: its provider and kind (setup refuses one changed since under its name). */
export interface KeySeen { provider: string; kind: string | null }

/**
 * The channel setup chose: the one there (kept, a workspace there), a new bot's channel with its owner (found by
 * watching it), or a member's chat with an app (its owner, by member ID).
 */
export type PlannedChannel =
  | { how: "keep"; label: string; kind: string; chat: string; bot?: string; shown: string }
  | { how: "bot"; label: string; kind: string; chat: string; bot: string; token: string; platform: string; owner: string; group: boolean; listen?: string; unread?: string }
  | { how: "member"; label: string; kind: string; chat: string; tokens: { token: string; appToken: string }; platform: string; member: string; owner: string; own: Record<string, string> };

/** What setup wrote: the workspace's bot, whether the workspace is new, where (`via`), and whether it was still applying. */
export interface Committed { pet: string; created: boolean; via: "daemon" | "here"; applying?: boolean }

const STEPS = 4;
const step = (terminal: Terminal, n: number, title: string) => terminal.say(`${bold(`${n}/${STEPS}  ${title}`)}`);

/** A guide line for the terminal: `code` and **bold** in bold, a link as its words and then its address. */
const line = (text: string) => guidePieces(text).map((piece) => piece.kind === "code" || piece.kind === "bold" ? bold(piece.text) : piece.kind === "link" ? `${piece.text} ${dim(`(${piece.href})`)}` : piece.text).join("");
/** What to do, in order: numbered lines of the catalog. */
function guide(t: Terminal, steps: string[]): void {
  steps.forEach((each, index) => t.say(`  ${index + 1}. ${line(each)}`));
}
/** An option's label: its words, its marks, and a dim line on what it is. */
const option = (label: string, description: string, marks: string[] = []) => `${label}${marks.map((mark) => ` ${yellow(`[${mark}]`)}`).join("")} ${dim(`— ${description}`)}`;

/** The terminal with a blank line after every answer, so each exchange stands apart, and never two blank lines in a row. */
function spaced(t: Terminal): Terminal {
  let blank = false;
  const say = (text = "") => {
    if (!text && blank) return;
    blank = !text;
    t.say(text);
  };
  return {
    say,
    ask: async (question, signal) => { blank = false; const answer = await t.ask(question, signal); say(); return answer; },
    secret: async (question) => { blank = false; const answer = await t.secret(question); say(); return answer; },
  };
}

/** A step done: one ✓ line in the users' words, a blank line before it and one before what comes next. */
function done(t: Terminal, text: string): void {
  t.say();
  t.say(`${green("✓")} ${text}`);
  t.say();
}

/** What a run found and left as it was, for the summary at the end (what it adds, each step's ✓ says). */
interface Outcome { kept: string[] }
/** The channel a run ends with: what to call it, its chat, and its bot for Telegram. */
interface Connected { label: string; kind: string; chat: string; bot?: string }

/**
 * `house onboard`: from nothing to a bot in a messenger, asking one thing at a time, as the web admin's setup does
 * (both draw on core/onboarding.ts): a key (a saved one, or a provider and a way to sign in), a workspace and its
 * budget, a channel and who owns it (and its group, found by itself); then the workspace's bot, setup's own. Run
 * again, it shows what there is, offers it at every step and adds only what is chosen anew; nothing is removed.
 * Nothing is saved while it asks: everything is written at the end, in one go (`OnboardDeps.commit`).
 */
export async function onboard(given: OnboardDeps): Promise<void> {
  const deps = { ...given, terminal: spaced(given.terminal) };
  const { terminal: t, config } = deps;
  const outcome: Outcome = { kept: [] };
  const before = await config.load();
  t.say(bold("Household setup"));
  if (before.keys.length || before.houses.length) {
    t.say("You have Household set up already:");
    for (const each of await present(deps, before)) t.say(`  ${each}`);
    t.say(dim("Every step offers what you have, or adds something new next to it; nothing is removed. With Household running, a new workspace is made (finish one you have in the admin)."));
  } else {
    t.say("A model, a workspace and a messenger to talk in; then your bot. Ctrl-C stops at any point.");
  }
  t.say(dim("Nothing is saved until the end, but for a sign-in made on the way: that key stays."));
  for (const problem of await deps.missing()) t.say(yellow(`  ! ${problem}`));
  t.say();

  step(t, 1, "Account");
  t.say(dim("Bots never see the key: Household's gateway adds it to their requests."));
  const { key, provider } = await modelKey(deps, outcome);

  step(t, 2, "Workspace");
  t.say(dim("A workspace is a trust zone: its own bots, network allowlist, secrets, channels and owners."));
  // The config's revision as the workspace is chosen (each choice of what is there is bound to it: `SetupPlan.revision`).
  const revision = await config.revisionNow();
  const house = await houseOf(deps, outcome, provider);

  step(t, 3, "Channel");
  t.say(dim("Where you talk to your bots. More channels can be added later in the admin."));
  const channel = await channelOf(deps, house, outcome);

  step(t, 4, "Bot");
  const bot = await botStep(deps, house, provider);

  t.say(`${green("✓")} Got everything. Setting it up, please wait…`);
  const plan: SetupPlan = { provider, key, house, revision, ...(channel ? { channel } : {}), ...(bot ? { bot } : {}) };
  const commit = deps.commit ?? ((_plan, offline) => offline(config));
  const { pet, via, applying } = await commit(plan, (store) => commitHere(deps, store, plan, outcome));
  // Written through the running Household (its setup applies it itself, said as it answered), or here with it stopped.
  const up = via === "daemon";
  // A bot left unread (its webhook kept): what is to be done first, not a message to it that nobody reads.
  const unread = channel?.how === "bot" ? channel.unread : undefined;
  const where = unread ? undefined : whereToWrite(channel);
  const shown = `workspace ${bold(house.name)}, bot ${bold(pet)}${channel ? ` in ${("bot" in channel ? channel.bot : undefined) ?? channel.label}` : ", no channel yet"}`;
  // One block: what there is now, and whether the running Household has it; then what to do next, first.
  done(t, `Done: ${shown}${up ? (applying ? dim(" (Household is still applying it)") : dim(" (Household is running it)")) : ""}`);
  if (outcome.kept.length) t.say(dim(`Kept as it was: ${outcome.kept.join(", ")}.`));
  // Run when the owner logs in, offered once, only where nothing else runs Household: the yes confirms stopping the
  // Household that runs now (started for this setup) to start it under the service. Onboarding finishes either way.
  const serviced = await offerService(deps);
  const next = [
    ...(where ? [`${where} ${dim("Its first answer can take a minute or two, while the bot's image downloads.")}`] : []),
    // Not a slow first start: the channel can't hear anyone until what keeps it unread is dealt with.
    ...(unread ? [`${yellow("!")} ${channel && "bot" in channel ? channel.bot : "The bot"} may not hear you yet. ${inline(unread)}`] : []),
    `${bold("house dashboard")}   open the web admin`,
    `${bold("house status")}      see when it is ready`,
  ];
  const tip = () => {
    t.say();
    t.say(dim("Tip: the household plugin lets your coding assistant run Household for you:"));
    t.say(dim("  claude plugin marketplace add underwear/household && claude plugin install household@household"));
    t.say(dim("  codex plugin marketplace add underwear/household && codex plugin add household@household"));
  };
  if (up || serviced) {
    t.say("Next:");
    for (const line of next) t.say(`  ${line}`);
    return tip();
  }
  // Not running (written here, with Household stopped): starting it is the next step, offered here.
  if (await confirm(t, `Start Household now (in this terminal, Ctrl-C stops it)?`)) {
    t.say("Then:");
    for (const line of next) t.say(`  ${line}`);
    tip();
    await deps.startDaemon();
    return;
  }
  t.say("Next:");
  t.say(`  ${bold("house start")}       run Household`);
  for (const line of next) t.say(`  ${line}`);
  tip();
}

/** Asks "Run Household when you log in?" when there is one to offer, and installs it on yes; whether it runs under it now. */
async function offerService(deps: OnboardDeps): Promise<boolean> {
  const t = deps.terminal;
  const offer = await deps.loginService?.offer().catch(() => undefined);
  if (!offer || !deps.loginService || !(await confirm(t, "Run Household when you log in?"))) return false;
  t.say(dim("Setting up its login service (a running Household restarts under it: a minute or two)…"));
  const result = await deps.loginService.install(offer.running);
  if (result.ok) { done(t, "Household starts when you log in"); return true; }
  for (const words of result.words) t.say(`${yellow("!")} ${inline(words)}`);
  t.say(dim("Turn it on later with house service install."));
  return false;
}

/** Where to say hi, by the channel's kind; undefined for none. */
function whereToWrite(planned: PlannedChannel | undefined): string | undefined {
  const channel: Connected | undefined = planned && { label: planned.label, kind: planned.kind, chat: planned.chat, ...("bot" in planned && planned.bot ? { bot: planned.bot } : {}) };
  if (!channel) return undefined;
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  if (channel.kind === "telegram-group") return "Write in your Telegram group: each bot has its own topic there.";
  // plugin-ids: house onboard offers Slack's DM from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  if (channel.kind === "slack-private") return "Write to it in your DM with the Slack app.";
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return `Write to ${channel.bot ?? "your bot"} in Telegram${channel.kind === "telegram-private" ? ": it answers in its own thread." : "."}`;
}

/** What the config has, a line each: its keys, then each house with its channels and pets. */
async function present(deps: OnboardDeps, household: Household): Promise<string[]> {
  const lines = household.keys.length ? [`keys: ${household.keys.map((key) => `${key.name} (${key.provider})`).join(", ")}`] : [];
  for (const house of household.houses) {
    const channels = await Promise.all(house.channels.map((channel) => channelName(deps, house.name, channel)));
    const pets = house.pets.map((pet) => pet.name).join(", ") || "no bots";
    lines.push(`workspace ${house.name}: ${channels.length ? `${channels.join(", ")}, ` : ""}${pets}`);
  }
  return lines;
}

/** A channel in a word or two: a Telegram one by its bot's @username, when Telegram tells; else its kind's label. */
async function channelName(deps: OnboardDeps, house: string, channel: House["channels"][number]): Promise<string> {
  // One this build cannot read: its token is only what the file holds there, and is never sent to Telegram.
  const token = channel.unavailable ? undefined : (channel as { token?: string }).token;
  const bot = channel.kind.startsWith("telegram") && token ? await deps.botName(token, house, channel.kind).catch(() => undefined) : undefined;
  return bot ?? CHANNELS.find((each) => each.kind === channel.kind)?.label ?? shownKind(channel.kind);
}

// ── 1. Model ────────────────────────────────────────────────────────────────────────────────────────────────

/** The key bots run on: a saved one, or a new one by a provider and a way to sign in. */
async function modelKey(deps: OnboardDeps, outcome: Outcome): Promise<{ key: SetupPlan["key"]; provider: Provider }> {
  const { terminal: t, config } = deps;
  const household = await config.load();
  const { methods: offered } = deps.setup;
  // Only harnesses that run bots now: a saved key or a provider of one whose plugin is off would make a bot that waits.
  const providers = runnableProviders(deps.setup);
  if (!providers.length) throw new HouseholdError(noHarnessWords(deps.setup));
  const saved = household.keys.filter((key) => providers.some((each) => each.id === key.provider));
  const picked = await choose<string>(t, "Which account will your bots run on?", [
    ...saved.map((key, index) => ({
      value: `key:${key.name}`,
      // Its note as the owner is shown it (M4): an older release's generated note of a sign-in as the fixed note.
      label: `${key.name} ${dim(`— ${providers.find((each) => each.id === key.provider)!.label}${shownKeyNote(key) ? `, ${shownKeyNote(key)}` : ""}`)}`,
      ...(index === 0 ? { heading: "Saved keys" } : {}),
    })),
    ...providers.map((each, index) => ({ value: each.id, label: option(each.label, each.description), ...(index === 0 && saved.length ? { heading: "Add a new key" } : {}) })),
  ]);
  const known = saved.find((key) => `key:${key.name}` === picked);
  if (known) {
    outcome.kept.push(`key ${known.name}`);
    done(t, `Your bots will use key ${known.name}`);
    return { key: { name: known.name, kept: true, shown: JSON.stringify(known), saw: { provider: known.provider, kind: keyKind(deps.agents ?? knownAgents(), known) ?? null } }, provider: known.provider as Provider };
  }
  const provider = picked as Provider;
  const methods = offered.filter((method) => method.provider === provider);
  const harness = providers.find((each) => each.id === provider)?.harnessLabel ?? "your bots";
  const methodId = await choose(t, `How will ${harness} sign in?`, methods.map((method) => ({
    value: method.id,
    label: option(method.label, method.description, method.recommended ? ["recommended"] : []),
  })));
  const method = methods.find((each) => each.id === methodId)!;
  const name = freeName(household.keys.map((key) => key.name), method.name);
  const typed = await connectKey(deps, method, name);
  done(t, typed ? `Got your ${method.label}` : `Signed in to ${method.input.kind === "signin" ? method.input.service : method.label}`);
  if (typed) return { key: { name, kept: false, typed }, provider };
  // Signed in (the daemon saved it): as it is now, what setup is bound to.
  const signed = (await config.load()).keys.find((each) => each.name === name);
  if (!signed) throw new HouseholdError(`the sign-in did not save key ${name}: run house onboard --cli again`);
  return { key: { name, kept: false, saw: { provider: signed.provider, kind: keyKind(deps.agents ?? knownAgents(), signed) ?? null } }, provider };
}

/**
 * Key `name` by `method`: its guide, then what it takes: a sign-in through its source, by the daemon (which saves the key
 * as it signs in), or a paste, checked here and resolved to (written with the rest of setup).
 */
async function connectKey(deps: OnboardDeps, method: KeyMethod, name: string): Promise<{ provider: Provider; value: string; note: string } | undefined> {
  const { terminal: t } = deps;
  const input = method.input;
  if (input.kind === "signin") {
    // Only what to do: the sign-in says its link and code as it goes (and what to allow, should it fail); no steps first.
    // Every sign-in is the daemon's (a code sign-in's VM, a device sign-in's store): it runs first, started in the
    // background (quietly) when it does not run yet; nothing of the sign-in runs in this process.
    await deps.ensureDaemon();
    for (;;) {
      try {
        await deps.signin(input.source, name, t);
        return undefined;
      } catch (error) {
        t.say(yellow(`  ${inline((error as Error).message)}`));
        if (!(await confirm(t, "Try again?"))) throw new HouseholdError(`no key, so no bot: run \`house onboard\` again when ${input.service} can sign in, or choose another way to give it a key`);
      }
    }
  }
  // What to run or open to get the key is the guide's to say: nothing is run here.
  t.say(bold(method.label));
  guide(t, method.steps);
  const value = await until(t, () => t.secret(`${input.label} (hidden): `), async (value) => {
    if (!value.startsWith(input.prefix)) throw new Error(input.wrong);
    // A value only Household writes (a bot's placeholder in a key's shape): refused, asked again.
    const problem = typedKeyProblem(deps.agents ?? knownAgents(), value);
    if (problem) throw new Error(problem);
    return value;
  });
  return { provider: method.provider as Provider, value, note: method.label };
}

// ── 2. Workspace ────────────────────────────────────────────────────────────────────────────────────────────

/** One of the houses there are, or a new one with its name and budget. */
async function houseOf(deps: OnboardDeps, outcome: Outcome, provider: Provider): Promise<SetupPlan["house"]> {
  const { terminal: t, config } = deps;
  const houses = (await config.load()).houses;
  // With Household running, its setup makes a new workspace: one there is finished in the admin, said here, not at the end.
  const running = houses.length > 0 && await deps.daemonUp();
  if (running) t.say(dim(`Household is running: this makes a new workspace. To change ${houses.length === 1 ? `'${houses[0]!.name}'` : "one you have"}, use the admin (house dashboard).`));
  if (houses.length && !running) {
    const picked = await choose(t, "Which workspace?", [
      ...houses.map((house, index) => ({ value: house.name, label: `${house.name} ${dim(`— ${house.pets.map((pet) => pet.name).join(", ") || "no bots yet"}`)}`, ...(index === 0 ? { heading: "Your workspaces" } : {}) })),
      { value: "", label: "A new workspace", heading: "Or" },
    ]);
    if (picked) {
      outcome.kept.push(`workspace ${picked}`);
      done(t, `Workspace ${picked}`);
      return { name: picked, kept: true, shown: JSON.stringify(houses.find((each) => each.name === picked)) };
    }
  }
  const house = await until(t, () => askOr(t, "Name", freeName(houses.map((each) => each.name), "home")), async (name) => {
    assertName("house", name);
    if (findHouse(await config.load(), name)) throw new Error(running ? `'${name}' is taken: choose another name (to change '${name}', use the admin)` : `'${name}' is taken: pick it from the list instead, or another name`);
    return name;
  });
  const host = deps.capacity;
  const suggested = suggestedBudget(host);
  t.say(dim(`How much of this machine (${host.cpus} vCPU, ${gib(host.memoryMiB)}) the workspace may use. Each bot reserves its own`));
  t.say(dim("share of it. Change it later on its Resources page."));
  const cpus = await until(t, () => askOr(t, "CPUs", String(suggested.cpus)), (answer) => {
    const value = Number(answer);
    if (!petCpuSchema.safeParse(value).success || value > host.cpus) throw new Error(`a whole number from 1 to ${host.cpus}`);
    return value;
  });
  const memoryMiB = await until(t, () => askOr(t, "Memory, GiB", String(suggested.memoryMiB / 1024)), (answer) => {
    const value = Number(answer) * 1024;
    if (!petMemorySchema.safeParse(value).success || value > host.memoryMiB) throw new Error(`from 0.5 to ${gib(host.memoryMiB)}, in steps of 0.125`);
    return value;
  });
  await ensureRunnable(deps, provider);
  done(t, `Workspace ${house}: ${cpus} vCPU, ${gib(memoryMiB)}`);
  return { name: house, kept: false, cpus, memoryMiB };
}

// ── 3. Channel ──────────────────────────────────────────────────────────────────────────────────────────────

/** The house's channel: the one it has (or the same chat with a new bot), a new one, or none for now. */
async function channelOf(deps: OnboardDeps, planned: SetupPlan["house"], outcome: Outcome): Promise<PlannedChannel | undefined> {
  const { terminal: t, config } = deps;
  const house = planned.name;
  if (planned.kept) {
    // A workspace there is: its channel kept as it is (the first this build reads, bound as shown). A new bot or another
    // channel is checked through Household (which a check starts), whose setup makes new workspaces only: the admin's.
    const shownFrom = await config.load();
    const there = findHouse(shownFrom, house)!;
    const present = there.channels.find((channel) => !channel.unavailable);
    if (!present) {
      t.say(dim(`'${house}' has no channel yet: add one in the admin (house dashboard), where Household checks its bot.`));
      return undefined;
    }
    const shown = await channelName(deps, house, present);
    const label = CHANNELS.find((each) => each.kind === present.kind)?.label ?? shownKind(present.kind);
    t.say(dim("To change its channel or add another, use the admin (house dashboard)."));
    outcome.kept.push(shown);
    done(t, `${house} talks through ${shown}`);
    return { how: "keep", label, kind: present.kind, chat: present.chat, ...(present.kind.startsWith("telegram") ? { bot: shown } : {}), shown: JSON.stringify(present) };
  }
  const kind = await choose(t, "Where will you talk to your bots?", [
    ...CHANNELS.map((each) => ({ value: each.kind as string, label: option(each.label, each.description) })),
    { value: "", label: `Skip for now ${dim("— add a channel later in the admin")}` },
  ]);
  if (!kind) {
    done(t, "No channel yet: add one later in the admin");
    return undefined;
  }
  const chosen = CHANNELS.find((each) => each.kind === kind)!;
  t.say(bold(chosen.label));
  guide(t, chosen.steps);
  // plugin-ids: house onboard offers Slack's DM from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return chosen.kind === "slack-private" ? slack(deps, house, chosen) : telegram(deps, house, chosen);
}

/**
 * What keeps Household from reading a new bot (its messenger's words: a webhook set elsewhere), asked about before the
 * bot is waited for, and fixed only on a yes; asked again when the fix finds what it was asked about changed. A check
 * that fails is said, and tried again if wanted; else, as one kept, the ids are typed. Resolves to why the bot stays
 * unread (what its final words say instead of writing to it), or false when it can be read (or a running Household of
 * an older release could not tell: the wait then says what it meets).
 */
async function botProblemAsked(deps: OnboardDeps, token: string, house: string, kind: string): Promise<string | false> {
  const { terminal: t } = deps;
  if (!deps.botProblem) return false;
  for (;;) {
    let problem: Awaited<ReturnType<NonNullable<OnboardDeps["botProblem"]>>>;
    try {
      problem = await deps.botProblem(token, house, kind);
    } catch (error) {
      t.say(yellow(`  Household could not check the bot (${inline((error as Error).message)}).`));
      if (await confirm(t, "Check again?")) continue;
      t.say(dim("Going on without it: you type your ids instead."));
      return "Household could not check whether a webhook keeps it from being read: if it does not answer, remove the bot's webhook (deleteWebhook for this bot), and the channel resumes by itself.";
    }
    if (problem === "older") {
      t.say(dim("The running Household is older: restart it to use this setup. Going on without its check for a webhook."));
      (deps as RunDeps).olderDaemon = true;
      return false;
    }
    if (!problem) return false;
    t.say(problem.says);
    if (!(await confirm(t, problem.ask, false))) {
      t.say(dim(problem.declined));
      return problem.declined;
    }
    try {
      await deps.fixBotProblem!(token, house, kind, problem.id);
      t.say(`${green("✓")} Done.`);
      return false;
    } catch (error) {
      t.say(yellow(`  ${inline((error as Error).message)}`));
    }
  }
}

/**
 * A Telegram channel: its bot, then its owner (the first to write to the bot in private) and, for a group, the
 * group the bot is in, both found by watching the bot, the group checked until it has what it needs. A bot
 * Household runs already is not watched (its updates are the daemon's): the ids are asked for instead.
 */
async function telegram(deps: OnboardDeps, house: string, chosen: ChannelOption): Promise<PlannedChannel> {
  const { terminal: t, config } = deps;
  const { token, bot } = await until(t, () => t.secret("Bot token (hidden): "), async (value) => ({ token: value, ...(await deps.checkBot(value, await config.load(), house, chosen.kind)) }));
  t.say(`${green("✓")} ${bot}.`);
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  const needsGroup = chosen.kind === "telegram-group";
  const identity = token.split(":")[0];
  const running = (await config.load()).houses.some((each) => each.channels.some((channel) => !channel.unavailable && (channel as { token?: string }).token?.split(":")[0] === identity));
  let contact: Contact | undefined;
  let group: FoundGroup | undefined;
  let listen: string | undefined;
  // What keeps Household from reading the bot (a webhook set elsewhere), asked about before it is waited for: fixed only on a yes.
  const kept = running ? false : await botProblemAsked(deps, token, house, chosen.kind);
  if (running) {
    t.say(dim(`Household already runs ${bot}, so it cannot watch it here.`));
  } else if (kept) {
    // Not read, but the wait kept for setup (a running Household hands the bot over by it): the ids are asked for below.
    await deps.watch(token, { group: needsGroup, house, kind: chosen.kind, signal: AbortSignal.timeout(30_000), read: false, onListen: (found) => { listen = found; }, onContact: () => {}, onGroup: () => {} }).catch(() => "timeout" as const);
    // Nothing found by itself: what the group needs, and its id asked for below.
    if (needsGroup) t.say(`Add ${bot} to your group as an admin (Manage topics, Delete messages), and type the group's id below.`);
  } else {
    const groupHow = `Add ${bot} to your group as an admin (Manage topics, Delete messages); if it is in the group already, send ${bold(`/start@${bot.slice(1)}`)} there.`;
    t.say(`Now open ${bold(`https://t.me/${bot.slice(1)}`)} and send the bot any message in a private chat (Start works): you become the workspace's owner.`);
    if (needsGroup) t.say(`Household finds the group by itself: ${groupHow}`);
    const said = new Set<string>();
    const stop = new AbortController();
    const watching = deps.watch(token, {
      group: needsGroup, house, kind: chosen.kind,
      signal: stop.signal,
      onListen: (found) => { listen = found; },
      // Whoever writes to the bot first, under any name they like: shown with its controls as their codes.
      onContact: (found) => { contact = found; t.say(`${green("✓")} message from ${inline(found.name)}${found.username ? ` (@${inline(found.username)})` : ""}`); },
      onGroup: (found) => {
        group = found;
        const text = found.problems.length ? `${yellow("!")} group ${inline(found.title)} still needs: ${inline(found.problems.join("; "))}` : `${green("✓")} group ${inline(found.title)}`;
        if (!said.has(text)) { said.add(text); t.say(text); }
      },
    }).catch((error) => { t.say(yellow(`  could not watch the bot (${inline((error as Error).message)})`)); return "timeout" as const; })
      .finally(() => stop.abort());
    // While it waits (up to 3 minutes), Enter says again what it is waiting for; the watch's end takes the question back.
    const left = () => [
      ...(contact ? [] : [`your private message to ${bot}: open ${bold(`https://t.me/${bot.slice(1)}`)} and send it anything (Start works)`]),
      ...(!needsGroup || (group && group.problems.length === 0) ? [] : group
        ? [`the group ${inline(group.title)}, which still needs: ${inline(group.problems.join("; "))}`]
        : [`the group: ${groupHow}`]),
    ];
    while (!stop.signal.aborted) {
      await t.ask(`${dim("Waiting up to 3 minutes…")}\n`, stop.signal);
      if (stop.signal.aborted) break;
      for (const each of left()) t.say(`Waiting for ${each}`);
    }
    await watching;
  }
  if (contact && !(await confirm(t, `Is ${inline(contact.name)} you?`))) contact = undefined;
  const id = contact?.id ?? await until(t, () => t.ask(`Your numeric Telegram id ${dim("(@userinfobot tells it)")}: `), (value) => {
    if (!TELEGRAM_USER_ID.test(value)) throw new Error("a number, like 123456789");
    return value;
  });
  let chat = id;
  if (needsGroup) {
    // The group the running Household watched for (its wait, `listen`) is the one its setup takes: checked again through
    // that wait, so what is said here is what setup finds. Another group can't be handed over by it: refused here.
    const watched = listen !== undefined && group !== undefined ? group.id : undefined;
    const check = async (id: string): Promise<FoundGroup> => {
      if (watched !== undefined && id !== watched) throw new HouseholdError(`Household watched ${bot} in group ${inline(group!.title)}, and its setup takes that group only: fix that group, or add the bot to the other group in the admin (house dashboard) afterwards`);
      if (listen !== undefined && watched !== undefined && deps.recheckWatched) return (await deps.recheckWatched(listen, chosen.kind)) ?? group!;
      return deps.checkGroup(token, id, house, chosen.kind);
    };
    if (!group) {
      const typed = await until(t, () => t.ask(`Group id ${dim("(-100…: in Telegram Web, the part of the group's address after #)")}: `), (value) => {
        if (!TELEGRAM_GROUP_ID.test(value)) throw new Error("a negative number starting with -100, like -1001234567890");
        return value;
      });
      group = await check(typed);
    }
    // Asked again until the group has what it needs, or another group's id is typed; Ctrl-C leaves, nothing saved.
    while (group.problems.length) {
      t.say(`${yellow("!")} group ${inline(group.title)} still needs: ${inline(group.problems.join("; "))}`);
      const other = await until(t, () => t.ask(dim("Press Enter to check again, or type the group's id (-100…) ")), (value) => {
        if (value && !TELEGRAM_GROUP_ID.test(value)) throw new Error("a negative number starting with -100, like -1001234567890");
        return value;
      });
      group = await check(other || group.id);
    }
    chat = group.id;
  }
  done(t, group ? `${bot} is ready in group ${inline(group.title)}` : `${bot} is ready`);
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return { how: "bot", label: chosen.label, kind: chosen.kind, chat, bot, token, platform: "telegram", owner: id, group: needsGroup, ...(listen ? { listen } : {}), ...(kept ? { unread: kept } : {}) };
}

/** A Slack DM: the app's two tokens, then the owner's member ID, from which their DM with the app is found. */
async function slack(deps: OnboardDeps, house: string, chosen: ChannelOption): Promise<PlannedChannel> {
  const { terminal: t, config } = deps;
  const token = await until(t, () => t.secret(`Bot token ${dim("(xoxb-…, hidden)")}: `), (value) => {
    if (!/^xoxb-[A-Za-z0-9-]{20,}$/.test(value)) throw new Error("paste the Bot User OAuth Token (xoxb-…)");
    return value;
  });
  const appToken = await until(t, () => t.secret(`App-level token ${dim("(xapp-…, hidden)")}: `), (value) => {
    if (!/^xapp-[A-Za-z0-9-]{20,}$/.test(value)) throw new Error("paste the app-level token (xapp-…)");
    return value;
  });
  t.say(bold("Your Slack account") + dim(" — it becomes the workspace's owner"));
  guide(t, SLACK_MEMBER_STEPS);
  const found = await until(t, () => t.ask("Member ID: "), async (member) => ({ member, ...(await deps.checkSlack({ token, appToken }, member, await config.load(), house, chosen.kind)) }));
  done(t, "Found your DM with the app");
  // plugin-ids: house onboard's Slack step (its owner on Slack's platform) until plugins bring their own setup (step 5)
  return { how: "member", label: chosen.label, kind: chosen.kind, chat: found.chat, tokens: { token, appToken }, platform: "slack", member: found.member, owner: found.owner, own: found.own };
}

// ── The bot ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The new bot's model, then its reasoning effort, from what its harness declares; Enter keeps each default (marked).
 * None asked when the workspace keeps the bot it has; no effort asked of a model that takes none.
 */
async function botStep(deps: OnboardDeps, house: SetupPlan["house"], provider: Provider): Promise<SetupPlan["bot"]> {
  const { terminal: t } = deps;
  const kept = house.kept ? findHouse(await deps.config.load(), house.name)?.pets.find((pet) => roleOf(pet) === "bot") : undefined;
  if (kept) {
    done(t, `Bot ${kept.title ?? kept.name}, as it is`);
    return undefined;
  }
  // A running Household of an older release refuses a model or effort in its setup: none offered, the defaults made.
  if ((deps as RunDeps).olderDaemon || (deps.setupTakesBot && !(await deps.setupTakesBot()))) {
    t.say(dim("The running Household is older: restart it to choose a model here; continuing with the defaults."));
    return undefined;
  }
  const offered = deps.setup.providers.find((each) => each.id === provider);
  const harness = offered && (deps.agents ?? knownAgents()).get(offered.harness);
  if (!offered || !harness) return undefined;
  const models = botModelOptions(harness.models, (id) => harness.modelOptions?.(id));
  /** One of `picks` (Enter: the marked one); asked only when there is a choice. */
  const pick = async (question: string, picks: BotPick[]): Promise<BotPick | undefined> => {
    if (picks.length < 2) return picks[0];
    const at = Math.max(0, picks.findIndex((each) => each.isDefault));
    const index = await choose(t, question, picks.map((each, n) => ({ value: String(n), label: each.isDefault ? `${each.label} ${yellow("[default]")}` : each.label })), at);
    return picks[Number(index)];
  };
  // A default picked is written as nothing: the bot follows its harness's.
  const chose = (picked: BotPick | undefined) => (picked?.isDefault ? undefined : picked?.value);
  const model = chose(await pick(`Which model will ${DEFAULT_BOT.title} run on?`, modelPicks(harness.defaultModel, models)));
  const declared = models.find((each) => each.id === (model ?? harness.defaultModel));
  const effort = chose(await pick("How hard should it think (reasoning effort)?", effortPicks(declared)));
  const shownEffort = effort ?? declared?.defaultEffort;
  done(t, `Bot ${DEFAULT_BOT.title}: ${offered.harnessLabel} · ${declared?.label ?? model ?? harness.defaultModel}${shownEffort ? ` · effort ${shownEffort}` : ""}`);
  // As chosen: both defaults, nothing; an effort of its own with the model it was chosen for, as shown (so what is made
  // is what was asked, should the harness's default change before setup writes).
  const chosen = effort === undefined ? (model === undefined ? {} : { model }) : { model: model ?? declared?.id ?? harness.defaultModel, reasoningEffort: effort };
  return Object.keys(chosen).length ? chosen : undefined;
}

/** The house's bot: the one it has, or setup's own (DEFAULT_BOT) on the key chosen, sized within the budget left. */
async function botOf(deps: OnboardDeps, config: ConfigStore, house: string, provider: Provider, key: string, chat: string | undefined, outcome: Outcome, scoped?: HarnessMap, given: SetupPlan["bot"] = {}): Promise<string> {
  const found = findHouse(await config.load(), house)!;
  const own = found.pets.filter((pet) => roleOf(pet) === "bot");
  if (own.length) {
    outcome.kept.push(`bots ${own.map((pet) => pet.name).join(", ")}`);
    return own[0]!.name;
  }
  const free = workspaceBudget(found).available;
  if (free.cpus < 1 || free.memoryMiB < 512) throw new HouseholdError(`'${house}' has no room for a bot (${free.cpus} vCPU, ${gib(free.memoryMiB)} free): raise its budget on its Resources page, then run house onboard --cli again`);
  const pet = freeName(found.pets.map((each) => each.name), DEFAULT_BOT.name);
  const offered = deps.setup.providers.find((each) => each.id === provider);
  if (offered === undefined) throw new HouseholdError(`no harness of this Household runs keys of ${shownName(provider, "provider")}`);
  const agent = offered.harness;
  // Checked again as the bot is made: its harness runs bots now, asked afresh under the config's lock with the config
  // the bot is written into (`addPet`'s precondition): an off committed first counts.
  if (!offered.runnable || (deps.agents && !deps.agents.has(agent))) throw new HouseholdError(offHarnessWords(offered));
  // Its model and effort as the admin's setup checks them: of what the harness declares, only what is not a default.
  // A harness the store does not have is refused by the precondition below, in its words.
  const facts = (scoped ?? deps.agents ?? knownAgents()).get(agent) ?? deps.agents?.get(agent);
  const chosen = facts ? botChoice(facts, given) : {};
  if ("refused" in chosen) throw new HouseholdError(chosen.refused);
  const runnable = deps.runnable;
  await config.addPet(house, pet, { agent, key, title: DEFAULT_BOT.title, ...defaultBotSize(free), lifecycle: DEFAULT_LIFECYCLE, ...chosen }, chat ? [chat] : [], {
    // `scoped`: written here, its harness one of those the change's store was made with (the database read too).
    precondition: async (locked) => ((scoped === undefined || (scoped.has(agent) && harnessWantedIn(locked.plugins, agent))) && (!runnable || (await runnable(agent, locked))) ? undefined : offHarnessWords(offered)),
  });
  return pet;
}

/** A choice of something that changed while the questions were asked: refused, nothing written over. */
const changedMeanwhile = (what: string) => new HouseholdError(`${what} changed while you were answering: nothing more was written; run house onboard --cli again (it offers what there is now)`);

/**
 * What setup chose, written through `config` (the store bound to the daemon's lock) as ONE edit of the config: first
 * every choice checked against the config as it is now (nothing of what was chosen there may have changed: the config's
 * revision as it was chosen, or, for what is new, its name still free), then the key, the workspace and its budget, the
 * channel and its owner, the bot and setup's helpers, all in that one edit, written once (or nothing, if any is refused).
 */
async function commitHere(deps: OnboardDeps, config: ConfigStore, plan: SetupPlan, outcome: Outcome): Promise<Committed> {
  const { key, house, channel } = plan;
  // Its harness asked afresh before the edit (it reads the config itself); asked again under the lock as the bot is written.
  if (!house.kept) await ensureRunnable(deps, plan.provider);
  return config.inOneEdit(async (tx) => {
    const now = await tx.load();
    // What was chosen of what is there is bound to the config's revision as it was chosen: one written since (even back
    // to the same text, a workspace deleted and made again) can't be told to be the same, so it is refused.
    const there = key.kept || !("typed" in key) || house.kept || channel?.how === "keep";
    const revision = await tx.revisionNow();
    if (there && (revision.count !== plan.revision.count || revision.digest !== plan.revision.digest)) throw changedMeanwhile("the config");
    if (key.kept && JSON.stringify(now.keys.find((each) => each.name === key.name)) !== key.shown) throw changedMeanwhile(`key ${key.name}`);
    if (!("typed" in key)) {
      // A saved key (kept, or one a sign-in made): as it was when chosen, its provider and kind.
      const saved = now.keys.find((each) => each.name === key.name);
      if (!saved || saved.provider !== key.saw.provider || (keyKind(deps.agents ?? knownAgents(), saved) ?? null) !== key.saw.kind) throw changedMeanwhile(`key ${key.name}`);
    } else if (now.keys.some((each) => each.name === key.name)) throw changedMeanwhile(`the key name ${key.name} (another key took it)`);
    if (house.kept && JSON.stringify(findHouse(now, house.name)) !== house.shown) throw changedMeanwhile(`workspace ${house.name}`);
    if (!house.kept && findHouse(now, house.name)) throw changedMeanwhile(`the workspace name ${house.name} (a workspace took it)`);
    if (channel?.how === "keep") {
      const at = findHouse(now, house.name)?.channels.find((each) => !each.unavailable && each.kind === channel.kind && each.chat === channel.chat);
      if (!at || JSON.stringify(at) !== channel.shown) throw changedMeanwhile(`the channel of '${house.name}' in chat ${channel.chat}`);
    }
    // Everything checked: the changes, in this one edit.
    if ("typed" in key) await tx.addKey(key.name, key.typed);
    if (!house.kept) {
      await tx.createHouse(house.name);
      await tx.setWorkspaceResources(house.name, { cpus: house.cpus, memoryMiB: house.memoryMiB });
    }
    if (channel && channel.how !== "keep") {
      const fields = deps.fields ?? (async (_scope, _tx, _kind, given) => ({ own: given, also: [] as AlsoChannel[] }));
      const read = await tx.load();
      const given = channel.how === "bot" ? { token: channel.token } : channel.own;
      // The facts of the change's own store (`config`), the ids of this edit (`tx`).
      const { own, also } = await fields(config, tx, channel.kind, given, read, house.name);
      await tx.addChannel(house.name, { kind: channel.kind, ...own, chat: channel.chat }, also, { platform: channel.platform, id: channel.owner });
    }
    const pet = await botOf(deps, tx, house.name, plan.provider, key.name, channel?.chat, outcome, deps.harnessesIn?.(config) ?? deps.agents, plan.bot);
    // A new workspace's features as it has them: setup turns none on (scouts, sideworkers) and asks about none.
    return { pet, created: !house.kept, via: "here" as const };
  });
}

/**
 * What a running Household is asked for `plan`: its own setup (`POST /api/onboarding/setup`, the admin's: the key as it
 * was chosen, the workspace, the channel and its owner, the bot, as one edit), once; or, when setup there can't do what
 * was chosen, the words to refuse it with (`EditPlan.daemon`).
 */
export function setupThroughDaemon(plan: SetupPlan): ((send: (call: Routed) => Promise<Record<string, unknown>>) => Promise<Committed>) | string {
  const elsewhere = "finish it in the admin (house dashboard), where what there is can be kept, or stop Household and run house onboard --cli again; nothing was saved (but a sign-in made on the way, which stays as a key)";
  if (plan.house.kept) return `Household is running: its setup makes a new workspace, and you chose to keep '${plan.house.name}': ${elsewhere}`;
  if (plan.channel?.how === "keep") return `Household is running: its setup adds a new channel, and you chose to keep one there is: ${elsewhere}`;
  if (plan.channel?.how === "bot" && plan.channel.listen === undefined) return `Household is running and was not watching ${plan.channel.bot} for this setup, so it can't take the bot over from here: ${elsewhere}`;
  const { key, house, channel } = plan;
  const body = {
    // A saved key as the owner chose it (its provider and kind: setup refuses one changed since), or the one typed.
    key: "typed" in key ? { name: key.name, ...key.typed } : { name: key.name, saw: key.saw },
    workspace: { name: house.name, cpus: house.cpus, memoryMiB: house.memoryMiB },
    // plugin-ids: house onboard hands Telegram's and Slack's channel steps to the running Household's setup until plugins bring their own setup (step 5)
    channel: channel?.how === "bot" ? { [channel.platform]: { listen: channel.listen!, owner: channel.owner, ...(channel.group ? { chat: channel.chat } : {}) } }
      : channel?.how === "member" ? { [channel.platform]: { ...channel.tokens, member: channel.member } } : null,
    ...(plan.bot ? { bot: plan.bot } : {}),
  };
  return async (send) => {
    const answer = await send({ method: "POST", path: "/api/onboarding/setup", body, expects: "house", of: house.name }) as { house: { pets: { name: string }[] }; applying?: unknown };
    // The bot setup made, as it says (never one guessed): an answer with none is not one of setup's.
    const pet = answer.house.pets[0]?.name;
    if (pet === undefined) throw new UnknownOutcome("its answer names no bot");
    return { pet, created: true, via: "daemon", ...(answer.applying === true ? { applying: true } : {}) };
  };
}

/**
 * What onboarding starts from, as Household decides it, never from household.yaml read on its own: the way first (the
 * daemon's lock: a restore not finished refuses before anything is read), then
 * - with Household running: its own setup catalog (`me`: its `/api/me`), and household.yaml's plugins for what is shown
 *   (`readDisplay`);
 * - with it stopped: one read under the lock, of the store made there (`factsIn`: the database read too, so a harness an
 *   older Household's local copy of its plugin's id keeps from starting is not offered), both the facts onboarding reads
 *   and checks with and the catalog from them, so what is offered is what the bot is checked against.
 * Nothing is written; the lock is let go before any question (the commit checks again, under it).
 */
export async function onboardingStart(edit: <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>, factsIn: (scope: ConfigStore) => Facts, readDisplay: () => Promise<Facts>, me: () => Promise<SetupCatalog>): Promise<{ display: Facts; setup: SetupCatalog }> {
  const { value } = await edit<Facts | undefined>({ daemon: async () => undefined, here: async (scope) => factsIn(scope) });
  if (value) return { display: value, setup: setupCatalogOf(value.harnesses.agents) };
  return { display: await readDisplay(), setup: await me() };
}

/** Refuses, in words, when the harness of `provider`'s keys runs no bots now, as asked afresh (`OnboardDeps.runnable`). */
async function ensureRunnable(deps: OnboardDeps, provider: Provider): Promise<void> {
  const offered = deps.setup.providers.find((each) => each.id === provider);
  if (offered && deps.runnable && !(await deps.runnable(offered.harness))) throw new HouseholdError(offHarnessWords(offered));
}

/**
 * Whether a harness runs bots now, read afresh at each ask: with the daemon running, its live registry (`/api/me`'s
 * harnesses: a plugin off or failed there runs none); otherwise household.yaml read again and the bundled plugins it
 * wants on described (`describedHarnesses`).
 */
export function runnableNow(given: { daemonUp(): Promise<boolean>; liveHarnesses(): Promise<readonly string[]>; sections(): Promise<Readonly<Record<string, unknown>> | undefined>; bundled?: readonly BundledPlugin[] }): (name: string, locked?: Household) => Promise<boolean> {
  return async (name, locked) => {
    const bundled = given.bundled ?? bundledPlugins();
    // `locked`: the config an edit is about to write, read under its lock; its plugins' sections are the ones that count.
    const sections = locked ? locked.plugins : await given.sections();
    if (await given.daemonUp()) return (await given.liveHarnesses()).includes(name) && harnessWantedIn(sections, name, bundled);
    return describedHarnesses(await readBundled(sections, bundled), bundled).has(name);
  };
}

function freeName(taken: string[], base: string): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}
