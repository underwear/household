#!/usr/bin/env bun
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { cliArgs, normalizeCommand, operands } from "./terminology";
import { OPTIONS } from "./options";
import { parseArgs } from "node:util";
import { runDaemon, type ApiAnswer, type ApiCall, type DashboardLink, type ReloadReport, type StatusReport } from "../app/daemon";
import { formatVersion, householdVersion } from "../app/version";
import { DEFAULT_AGENT, harnessVariableWords, keyKind, knownCredentialSources, knownSigninStores, LEGACY_SIGNIN_WORDS, shownKeyNote, takenProviders, typedKeyProblem, type HarnessMap } from "../app/agents";
import { shownName } from "../core/names";
import { unavailableWords } from "../app/channels";
import { ChannelRegistry, configCheck, householdConfig, knownChannelKinds } from "../app/kinds";
import { attachBundled, describedHarnesses, HarnessHolder, offBundled, type BundledRead } from "../app/bundled-kinds";
import { legacyBlocks } from "../app/plugin-inherited";
import { bundledManifest, bundledPlugins } from "../app/plugins";
import { channelChecks, checkFields } from "../app/channel-fields";
import { doctor } from "../app/doctor";
import { imageSources } from "../app/agent-images";
import { scoutImageSources } from "../app/scout-images";
import { images } from "./images";
import { exportHousehold } from "../app/export";
import { importHousehold } from "../app/import";
import { abandonImport, withBackupLocks } from "../app/backup-guard";
import { PARKED_USAGE, runParked } from "./parked";
import { backupRuntime } from "../app/backup-runtime";
import { askDaemonMicrosandbox, microvmRuntime } from "../app/runtime-services";
import { attachPet } from "../app/attach";
import { HouseholdError, OwnerError } from "../core/errors";
import { callerOwner, channelName, defaultPet, shownKind } from "../core/channels";
import { findHouse, petDisplay, type Household } from "../core/household";
import { formatEndpoint } from "../core/network-policy";
import { ConfigStore } from "../infra/config-store";
import { callControl, callControlOnce, UnknownOutcome } from "../infra/control-socket";
import { recordedSources } from "../infra/source-house-store";
import { openInBrowser, runCommand } from "../infra/process";
import { resolvePaths, type Paths } from "../infra/paths";
import { api, credentialDatesFor, filesChoice, MORE_USAGE, pausedLines, removalLines, removeChannelLine, runMore } from "./commands";
import { CHAT_USAGE, runChat } from "./chat";
import type { WriteView } from "../app/web-views";
import { approvalLines, pluginLines, channelLines, channelProblemLines, dataLines, degradedLines, keptLines, placementLines, pythonLines, queuedLine, signedOutLines, subjectLine, storageLines } from "./status";
import { keyRemove, keySignin, signInThroughDaemon, type KeyCommandDeps } from "./signin";
import type { SetupCatalog } from "../core/onboarding";
import { onboard, onboardingStart, runnableNow, setupRefusesBot, setupThroughDaemon, type OnboardDeps } from "./onboard";
import { canOpenBrowser, onboardInBrowser } from "./onboard-web";
import type { SetupBotProblem } from "../core/plugin";
import { update } from "./update";
import { offerUnlessYes, onboardingOffer, restartAfterUpdate, runService, SERVICE_USAGE, type ServiceCommandDeps } from "./service";
import { accountOf, machineLoginService } from "../app/login-service";
import { installedHouse } from "../infra/release";
import { consoleTerminal } from "./terminal";
import { daemonWatch } from "./telegram/setup-watch";
import { daemonLog, launchOf, takeBackgroundMark, daemonState, ensureDaemon, onboardingDaemon, startDetached } from "./background-daemon";
import { hostCapacity } from "../infra/host";
import { MICROSANDBOX_VERSION } from "../infra/microsandbox-runtime";
import { FEATURES_USAGE, SCOUT_USAGE, runScouts } from "./scouts";
import { ROUTINE_USAGE, runRoutines } from "./routines";
import { MIGRATE_USAGE, runMigrate } from "./migrate";
import { editOrRoute, type EditPlan } from "../app/config-writes";
import { changeStore, pluginFacts, readerWith, readingStore, type Facts } from "./stores";
import type { WriteGate } from "../infra/config-store";
import { restoreMarkerProblem } from "../app/migrate-restore";
import { holdInstanceLock, lockHolder, pidState } from "../infra/instance-lock";
import { askLaunch, askToStop, probeSocket, serviceCheck, STOP_USAGE, stopHousehold, type StopCommandDeps } from "./stop";
import { checkedInstalledServices, checkedSystemServices } from "../infra/service-units";
import { VOLUME_USAGE, runVolumes } from "./volumes";
import { ENDPOINT_USAGE, runEndpoints } from "./endpoints";
import { CONNECTOR_USAGE, runConnectors } from "./connectors";
import { addSecretFrom, runSecretSources, SOURCE_USAGE } from "./sources";
import { APPROVALS_USAGE, runApprovals } from "./approvals";
import { addPluginChannel, PLUGIN_USAGE, runPlugins } from "./plugins";
import { INBOX_USAGE, runInboxes } from "./inboxes";
import { formatHosts, hiddenFromBots, isSourceManaged, SECRET_HOSTS_MAX, type Secret } from "../core/secrets";
import { sourceMarker } from "../core/secret-sources";
import { credentialWords } from "../core/credentials";
import { describeCredential, keyCredentialKind } from "../app/credentials";
import { DEFAULT_LIFECYCLE } from "../core/lifecycle";
import { HISTORY_PROCESS_COMMAND, runHistoryProcess } from "../infra/history-process";
import { commandUsage, commandWord, noSuchForm, optionError, spokenCommand, UsageError } from "./usage";
import { escapeControls, printableLines } from "../infra/event-log";
import { inline, note, say, sayJson, warn } from "./print";
import { withStoppedState } from "../infra/sqlite-store";
import { Routines } from "../app/routines";
import { SCOUT_ACCESS_PREFIX, ScoutSecretAccess } from "../app/scout-secret-access";

/** Every command's entries: a line "  house <command> …" and the indented lines under it (`commandUsage`). */
const COMMANDS = `  house --version                Household's version (and the commit, from a git checkout)
  house onboard [--cli] [--yes]  set up a workspace: starts Household and opens its setup in the browser; --cli asks
                                 step by step in the terminal instead (a sign-in, a workspace, a channel, a bot), and at
                                 its end offers to run Household when you log in (house service install; --yes: not asked)
  house start                    run the daemon in the foreground (stops on Ctrl-C or SIGTERM)
${STOP_USAGE}
  house status                   daemon state, network subjects, bots, kept VMs and deletions
  house dashboard [--no-open]    sign in to the web UI: prints a one-time link (60 s) and opens it in the browser
  house reload                   check the config, then apply it to the running daemon
  house update [<tag>]           install the newest release (or that one) where install.sh put Household; restarts it
                                 through its login service when it runs as one (else restart it to run the release)
  house doctor                   check images, microsandbox, openssl, the config, the keys, bots and the daemon
  house images [pull]            each harness's image (pinned by digest in a release) and whether it is downloaded and
                                 verified, then each harness's standard scout image (what scouts boot) the same way;
                                 pull downloads and verifies them now (house update does, for a new release)
  house ls                       keys, secrets, workspaces and bots from the config: never a key's or secret's value,
                                 only its last four characters, length and sha256 fingerprint (values are write-only)
  house key add <name> --provider anthropic|openai [--value <value>] [--note <text>]
                                 a key the bots may run on (its value from stdin when --value is left out:
                                 a command line stays in the shell's history)
  house key signin <sign-in> <name> [--link | --code <code>] [--note <text>]
                                 sign key <name> in through one of Household's sign-ins (claude-signin, codex-chatgpt):
                                 its own login, made by Household (started in the background if it isn't running),
                                 as the admin's Keys page does. Again to sign in anew. A link for any browser, then
                                 the code it shows (without a terminal to answer in: --link prints the link, --code
                                 gives the code within 10 minutes); or a link and a code to enter there (--note: the
                                 new key's note)
  house key claude <name> [--link | --code <code>]
                                 the same as house key signin claude-signin <name>: sign in to Claude; bots on it
                                 can get the account's claude.ai connectors
  house key codex <name>         the same as house key signin codex-chatgpt <name>: sign in to ChatGPT
  house key rm <name>            remove a key (refused while a bot runs on it)
                                 key add and key set take --workspaces a,b: only those workspaces' bots may run on it
                                 ('*': every workspace, as a key added without it is)
  house key set <name> --allow-overage on|off
                                 a subscription key: whether its bots go on once its allowance is used up, spending
                                 what the provider bills apart (credits); off (the default) refuses them until it resets
  house secret add <workspace> <name> --host h1,h2 --env VAR [--header <name>] [--value <value>] [--note <text>]
                 [--hide-from-bots] [--scouts]
                                 your own secret (a GitHub token, …): bots get a placeholder in VAR; the gateway puts
                                 the value in its place only in that header (authorization by default) to those hosts
                                 (exact hosts; the value from stdin when --value is left out). --hide-from-bots: no
                                 bot or sideworker ever gets it; --scouts: scouts may use it from the start
  house secret set <workspace> <name> [--host …] [--env …] [--header …] [--value …] [--note …] [--yes]  ("" removes)
                                 a host added takes the value again (--value), or --keep-value to send the saved
                                 one there too; removing a host, or any other change, keeps it. With no option, the
                                 new value from stdin (piped in; nothing piped: nothing changes). A new --env for
                                 a secret an old scout is tied to needs --yes (going back to v0.28 may pause it)
  house secret rm <workspace> <name> [--yes]  remove a secret
  house secret bots <workspace> <name> show|hide [--yes]
                                 hide: no bot or sideworker gets it, not even as a placeholder (show: they all do).
                                 One an old scout used (inactive since v0.29) is shown or removed only with --yes:
                                 going back to v0.28 would pause its workspace until that is fixed
  house secret scouts <workspace> <name> on|off
                                 on: a bot may name it for a scout on a Run card you approve, and the scout gets its
                                 placeholder, filled in on its hosts; a change to its hosts, header or variable turns it
                                 off again (a new value keeps it on)
${SOURCE_USAGE}
  house workspace create <workspace>           add a workspace
  house workspace allow|disallow <workspace> <host>
                                 add or remove an allowlist entry: host, host:port (443 when left out),
                                 '*.example.com' (its subdomains at any depth, not example.com itself), or
                                 '*' / '*:*' (any public host on 443 / any port; never private addresses)
  house channel add <workspace> --kind telegram-dm|telegram-private|telegram-group|telegram-plain-group|slack-private|<a plugin's kind> [--app-token -] --chat <id> [--bots a,b] [--default a] [--name <name>] [--note <text>] [--setting <field>=<value>]...
                                 a chat of the workspace: a private chat with a bot (its token from @BotFather, pasted
                                 when asked or piped in, never on the command line; checked with Telegram as the web UI does; chat:
                                 your Telegram user id), its bots (default: who gets unaddressed messages, and General
                                 with --forward-general on; needed with two or more); a Slack DM takes --app-token -:
                                 both its tokens asked for (hidden), or piped in one per line
  house channel rm <workspace> <chat or id>  remove the workspace's channel of that chat, or of that id (house workspace show)
  house owner add|rm <workspace> <platform> <id> [--note <text>]
                                 an owner of the workspace on a platform, by the id it knows them by
                                 (telegram: a Telegram user id; the note is yours only, never told to a bot)
  house bot add <workspace> <bot> --key <key> [--title <title>] [--emoji <emoji>] [--aliases a,b] [--harness <harness>] [--model <model>] [--reasoning-effort <effort>] [--mode <mode>] [--setting k=v]...
                                 add a bot to a workspace (key: the key it runs on, one of its harness's provider; title:
                                 its name in the chat; emoji: one, before the title wherever people see it, 🤖 when
                                 left out; it is in no channel until one lists it; harness, model and mode: the
                                 defaults when left out; mode: how much it may do without asking, one of its
                                 harness's, e.g. bypassPermissions, acceptEdits, manual; reasoning-effort: optional,
                                 leave out for the harness's native default; setting: one of the harness's own, e.g.
                                 subagentModel=haiku for claude-code-tmux)
  house bot set <workspace> <bot> [--title <title>] [--emoji <emoji>] [--aliases a,b] [--harness <harness>] [--model <model>] [--reasoning-effort <effort>] [--mode <mode>] [--setting k=v]... [--key <key>] [--cpus <n>] [--memory <GiB>] [--home <chat|web|default>]
                                 change a bot ("" removes a setting, --setting k= removes that one); a new harness,
                                 model, reasoning effort, mode or harness setting restarts it;
                                 CPUs (1 up to this host's, 2 by default) and memory in GiB (0.5 up to this host's, in
                                 0.125 steps, 1 by default) apply on its next restart
  house bot rm|remove <workspace> <bot> --keep-files|--delete-files
                                 delete a bot, also from its channels: its VM, Docker disk, memory, scheduled tasks,
                                 queued messages and pending approvals go; its home folder is archived with its memory
                                 (--keep-files) or deleted (--delete-files); asked on a terminal when neither is given;
                                 also deletes a bot taken out of the config by hand whose VM is kept
  house bot attach <workspace> <bot> open the bot's harness session (detach: Ctrl-b d)
  house bot send <workspace> <bot> <text>  queue a message for the bot (delivered when no dialog is open)
${CHAT_USAGE}
  house export [file]            back up the config (keys and tokens in it), the database and the bots' homes into one .tar.gz
  house import <file> [--force]  restore a backup (daemon stopped); --force moves the config and the database
                                 aside and replaces the bots' homes
  house import --abandon [--yes] after a restore cut off midway: put back what it moved aside
${PARKED_USAGE}
${SERVICE_USAGE}
${MORE_USAGE}
${ENDPOINT_USAGE}
${CONNECTOR_USAGE}
${APPROVALS_USAGE}
${PLUGIN_USAGE}
${INBOX_USAGE}
${VOLUME_USAGE}
${FEATURES_USAGE}
${SCOUT_USAGE}
${ROUTINE_USAGE}
${MIGRATE_USAGE}`;

const USAGE = `usage:
${COMMANDS}
  --json on features and scout commands and house skills cat: what the daemon answered, as JSON: a
                                 file's or a screen's exact text, which the plain form shows with its controls as codes
  house <command> --help (or house help <command>): that command's lines only`;

async function notifyDaemon(paths: Paths): Promise<void> {
  const report = await callControl<ReloadReport>(paths.socket, "/reload");
  if (!report) return say("daemon not running; changes apply on next `house start`");
  say("daemon reloaded");
  for (const warning of report.warnings) say(warning);
}

/** The link is the running daemon's: a sign-in token only it knows. */
async function dashboard(paths: Paths, open: boolean): Promise<void> {
  const link = await callControl<DashboardLink>(paths.socket, "/dashboard");
  if (!link) throw new HouseholdError("daemon not running; start it with `house start`");
  if ("off" in link) throw new HouseholdError(`web UI off: ${link.off}`);
  say(`sign-in link (works once, for 60 s):\n${link.url}`);
  if (open && !(await openInBrowser(link.url))) say("could not open a browser: open the link yourself");
}

/**
 * "Scouts may use" brought in line with a config this command wrote with Household stopped (`ScoutSecretAccess.follow`).
 * Not done when the database can't be opened: said, so the owner checks those switches once Household runs.
 */
function followScoutAccess(paths: Paths, household: Household, followed: ScoutAccessFollowed): void {
  try {
    withStoppedState(paths.database, (state) => {
      followed.voided.push(...new ScoutSecretAccess(state).follow(household.houses, state.keysWithPrefix(SCOUT_ACCESS_PREFIX)));
      // And the routines: a workspace this edit removed takes its routines and drafts with it (no workspace revision is
      // read here: one whose revision moved is reconciled by the daemon as it starts).
      stoppedRoutines(state, household).follow(household.houses);
    });
  }
  catch (error) {
    followed.unchecked = true;
    note(`warning: what scouts may use could not be checked against this change (${error instanceof Error ? inline(error.message) : "unknown"}): check Secrets → Scouts may use once Household runs`);
  }
}

/** The routines' records as a command run with Household stopped sees them: no workspace revision is read there. */
const stoppedRoutines = (state: Parameters<Parameters<typeof withStoppedState>[1]>[0], household?: Household) =>
  new Routines({ store: { ...state, transaction: (work) => work() }, workspace: () => { throw new Error("not read with Household stopped"); }, incarnation: () => undefined, configured: async () => household ?? { daemon: {}, keys: [], houses: [] }, log: () => {} });

/**
 * A workspace created here with Household stopped: whatever routines or drafts its name still holds are an earlier
 * workspace's (its revision can't move here), so they go before it is written. Not done when the database can't be
 * opened: the creation is refused, so nothing of an earlier workspace is inherited.
 */
function forgetStoppedRoutines(paths: Paths, name: string): void {
  try { withStoppedState(paths.database, (state) => stoppedRoutines(state).forget(name)); }
  catch (error) { throw new HouseholdError(`whether a workspace named ${name} left routines behind can't be told (${error instanceof Error ? inline(error.message) : "unknown"}): start Household first (house start), then create it`); }
}

/** What the edits made here did to "Scouts may use" (`followScoutAccess`): the opt-ins they voided, or that it can't be told. */
interface ScoutAccessFollowed { voided: { house: string; name: string }[]; unchecked?: true }

/**
 * A new workspace's name refused, offline (no daemon to ask), while the database's records say a workspace of that
 * name was deleted keeping its credential source accounts; and when they can't be read: start Household first.
 */
function refuseOrphanedName(paths: Paths, name: string): void {
  const recorded = recordedSources(paths.database, name);
  if ("unknown" in recorded) throw new HouseholdError(`whether a workspace named ${name} left credential source accounts behind can't be told (${recorded.unknown}): start Household first (house start), then create it`);
  if (recorded.sources.length) throw new HouseholdError(`a workspace named ${name} was deleted keeping its accounts of ${recorded.sources.join(", ")}: prune them first (start Household, then house secret source prune ${name}), or add the workspace back to household.yaml by hand to keep them`);
}

/** The bundled plugins' facts one read of household.yaml (and maybe the database) gave: kinds and platforms, harnesses. */
async function startOnboarding(paths: Paths, { display, setup }: { display: Facts; setup: SetupCatalog }, factsIn: (store: ConfigStore) => Facts, edit: <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>, yes?: boolean): Promise<void> {
  const loginService = offerUnlessYes(yes, () => onboardingOffer(serviceCommands(paths)));
  const { registry, read } = display;
  const agents = display.harnesses.agents;
  // What onboarding reads and shows, parsed with the kinds it offers (household.yaml's plugins): as the change's own store
  // parses it, so a workspace read here and there is the same one.
  const config = readerWith(paths.configFile, display);
  const daemonUp = async () => (await callControl(paths.socket, "/status")) !== undefined;
  // What onboarding asks of a running Household (a plugin's setup, a Claude sign-in's VM): one started in the background
  // when none answers, never in this process, which onboarding still needs.
  const { ensure, setupPath } = onboardingDaemon({
    plugins: read, up: () => daemonState(paths.socket), log: daemonLog(paths.stateDir), say,
    start: () => startDetached({ execPath: process.execPath, argv: process.argv, env: process.env, stateDir: paths.stateDir }),
  });
  // Core's kinds' checks and the plugins' as they describe them (a token's shape): the daemon asks the service.
  const checks = () => new Map([...channelChecks(), ...registry.checks()]);
  const ref = (household: Household, house: string, index: number) => config.channelRef(household, house, index);
  await onboard({
    terminal: consoleTerminal(), config, capacity: hostCapacity(),
    // What setup chose, written at the end: the daemon's lock first, then once through the running Household's own
    // setup (a choice it can't take refused, in words), or here with the store bound to the lock.
    commit: async (plan, offline) => (await edit({ daemon: setupThroughDaemon(plan), here: offline })).value,
    // A channel's fields checked at the write, as the web checks them, against the config read through that store.
    fields: async (scope, tx, kind, given, household, house, chat) => {
      // With the facts read inside the change's scope (its own store's), the ids of the edit under way.
      const fresh = factsIn(scope).registry;
      return checkFields(fresh.kinds(), new Map([...channelChecks(), ...fresh.checks()]), kind, given, { household, house, ...(chat ? { chat } : {}), ref: (shown, at, index) => tx.channelRef(shown, at, index), platforms: fresh.platforms() });
    },
    harnessesIn: (scope) => factsIn(scope).harnesses.agents,
    // The group the running Household's wait for the bot found, checked again through that wait (what its setup takes).
    recheckWatched: async (listen, kind) => (await api<{ group?: Awaited<ReturnType<OnboardDeps["checkGroup"]>> }>(paths, "POST", `${await setupPath(kind, "watch")}/${encodeURIComponent(listen)}/check`)).group,
    async checkBot(token, household, house, kind, chat) {
      // Whose bot it is and the workspace's other channels on it, from the config; then the daemon asks the messenger
      // (the bot, its Threaded Mode) and says its name.
      const checked = await checkFields(registry.kinds(), checks(), kind, { token }, { household, house, ...(chat ? { chat } : {}), ref, platforms: registry.platforms() });
      const { name } = await api<{ name: string }>(paths, "POST", await setupPath(kind, "bot-name"), { house, kind, token: checked.own.token ?? token });
      return { ...checked, bot: name };
    },
    // A configured bot's name, from the daemon when it runs (nothing is started for it).
    botName: async (token, house, kind) => {
      if (!(await daemonUp())) return undefined;
      return (await api<{ name: string }>(paths, "POST", await setupPath(kind, "bot-name"), { house, kind, token })).name;
    },
    // A Slack app's tokens, checked from the config (their shapes, whose bot); then the daemon's plugin setup asks Slack
    // for the member's DM with the app.
    async checkSlack(tokens, member, household, house, kind) {
      const checked = await checkFields(registry.kinds(), checks(), kind, tokens, { household, house, ref, platforms: registry.platforms() });
      const found = await api<{ chat: string; owner: string }>(paths, "POST", await setupPath(kind, "resolve-chat"), { house, kind, fields: checked.own, member });
      return { ...checked, chat: found.chat, owner: found.owner };
    },
    // The daemon's own setup wait watches the bot (one reader per bot), under its plugin's setup.
    watch: async (token, options) => daemonWatch(paths, { path: (kind) => setupPath(kind, "watch") })(token, options),
    checkGroup: async (token, chat, house, kind) => api(paths, "POST", await setupPath(kind, "check-chat"), { house, kind, token, chat }),
    // What keeps a new bot from being read that its messenger's setup can fix, and the fix on a yes: the daemon asks it.
    botProblem: async (token, house, kind) => {
      const answer = await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "POST", path: await setupPath(kind, "bot-problem"), body: { house, kind, token } });
      if (!answer) throw new HouseholdError("daemon not running; start it with `house start`");
      // No such route: a running Household of a release before it (restarted, it asks).
      if (answer.status === 404 || answer.status === 405) return "older";
      if (answer.status >= 400) throw new HouseholdError((answer.body as { error?: string } | null)?.error ?? `daemon: HTTP ${answer.status}`);
      return (answer.body as { problem?: SetupBotProblem | null } | null)?.problem ?? undefined;
    },
    // Whether the running Household's setup takes a bot's model and effort: asked with a body no setup makes anything of
    // (no key, no workspace: refused before anything is read), one of an older release naming `bot` as no key of its.
    setupTakesBot: async () => {
      if (!(await daemonUp())) return true;
      const answer = await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "POST", path: "/api/onboarding/setup", body: { bot: {} } });
      return !(answer && setupRefusesBot(answer.status, answer.body));
    },
    fixBotProblem: async (token, house, kind, problem) => { await api(paths, "POST", await setupPath(kind, "fix-bot-problem"), { house, kind, token, problem }); },
    // Every sign-in through the daemon, which onboarding brings up first: nothing of a source runs here.
    // As Household decides it (the running one's, or read under its lock with the database): never offered, a harness
    // that can't start.
    setup,
    agents,
    // Asked afresh right before the workspace and the bot are made: the running daemon's registry, else the config.
    runnable: runnableNow({
      daemonUp,
      liveHarnesses: async () => (await api<{ agents: { name: string }[] }>(paths, "GET", "/api/me")).agents.map((each) => each.name),
      sections: async () => (await householdConfig(paths.configFile).load()).plugins,
    }),
    signin: (source, name, terminal) => signInThroughDaemon(paths, terminal, source, name, { brief: true }),
    async missing() {
      const problems: string[] = [];
      // msb run as Household runs it (`MicrosandboxRuntime.invoke`): a refusal (no executable outside the shares,
      // folders bots can reach not known, isolation) stops setup with its reason.
      const msb = await microvmRuntime(paths).invoke(["--version"]).catch((error: Error) => error);
      if (msb instanceof Error) problems.push(msb.message);
      else if (msb.stdout.trim() !== `msb ${MICROSANDBOX_VERSION}`) problems.push(`microsandbox ${MICROSANDBOX_VERSION} is not installed: bots cannot start until it is (https://microsandbox.dev)`);
      for (const tool of ["python3", "openssl"]) if (!(await runCommand([tool, "--version"])).ok && !(await runCommand([tool, "version"])).ok) problems.push(`${tool} is not installed: Household needs it to run`);
      return problems;
    },
    daemonUp: async () => (await callControl(paths.socket, "/status")) !== undefined,
    ensureDaemon: ensure,
    notifyDaemon: () => notifyDaemon(paths),
    // The end of `house onboard --cli` in its terminal (it runs only in one): Ctrl-C stops it.
    startDaemon: () => runDaemon(paths, undefined, { launch: "terminal" }),
    // Run when the owner logs in, offered at the end (`house service install`'s own path); never with --yes.
    ...(loginService ? { loginService } : {}),
  });
}

/** What `house service` and `house update` run with: this machine's login service, its daemon, this terminal. */
function serviceCommands(paths: Paths): ServiceCommandDeps {
  let local: ReturnType<typeof machineLoginService> | undefined;
  return {
    call: async (method, path, body, timeoutMs) => {
      const answer = await callControlOnce<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) } satisfies ApiCall, { timeoutMs });
      return "absent" in answer ? "absent" : { status: answer.result.status, body: answer.result.body };
    },
    // Its answer is not waited on for good: the lock is what tells the stop is done.
    stopDaemon: async (identity) => { await callControlOnce(paths.socket, "/stop", identity, { timeoutMs: 10_000 }).catch((error: unknown) => { if (!(error instanceof UnknownOutcome)) throw error; }); },
    startInBackground: () => startDetached({ execPath: process.execPath, argv: process.argv, env: process.env, stateDir: paths.stateDir }),
    local: () => (local ??= machineLoginService({ platform: process.platform, uid: process.getuid?.() ?? 0, paths, house: installedHouse(), fallbackHome: homedir(), say, answers: async () => (await daemonState(paths.socket).catch(() => undefined)) === "running" })),
    // Bounded: a Household that takes the connection and never answers is no answer.
    state: () => Promise.race([daemonState(paths.socket).catch(() => undefined), Bun.sleep(5_000).then(() => undefined)]),
    asking: { interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY), ask: (question) => consoleTerminal().ask(question) },
    say, note, sayJson,
    exitCode: (code) => { process.exitCode = code; },
  };
}

/** What `house stop` runs with: this state folder's lock and control socket, this machine's login service (read only). */
function stopCommands(paths: Paths): StopCommandDeps {
  const service = serviceCommands(paths);
  return {
    paths: { configFile: resolve(paths.configFile), stateDir: resolve(paths.stateDir) },
    holder: () => lockHolder(paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    probe: () => probeSocket(paths.socket),
    launch: () => askLaunch(paths.socket),
    // The login service's own discovery, as `house service status` reads it: its status, the user's and the system's
    // service folders. Read only.
    services: () => serviceCheck(resolve(paths.stateDir), {
      home: async () => (await accountOf(process.platform, process.getuid?.() ?? 0))?.home,
      status: async () => (await service.local()).status(),
      installed: (home) => checkedInstalledServices(home, process.platform),
      system: () => checkedSystemServices(process.platform),
    }),
    ask: (request) => askToStop(paths.socket, request),
    say,
    exitCode: (code) => { process.exitCode = code; },
  };
}

async function checkUp(paths: Paths, config: ConfigStore): Promise<void> {
  const findings = await doctor({
    paths, config, run: runCommand,
    // Where launchd and systemd look: the user database's home, whatever HOME says.
    images: imageSources(), scoutImages: scoutImageSources(), systemTmp: tmpdir(), services: { home: (await accountOf(process.platform, process.getuid?.() ?? 0))?.home ?? homedir(), platform: process.platform },
    which: (command) => Bun.which(command) ?? undefined, socketPlatform: process.platform,
  });
  for (const { ok, text, warning } of findings) say(`${warning ? "!" : ok ? "✓" : "✗"} ${text}`);
  process.exitCode = findings.every((finding) => finding.ok) ? 0 : 1;
}

/** A key's value: `--value`, or stdin (a command line ends up in the shell's history). */
async function keyValue(given: string | undefined): Promise<string> {
  if (given !== undefined && !given.trim()) throw new UsageError("--value is empty: give the value, or leave --value out to give it on stdin");
  const value = (given ?? (await readStdin())).trim();
  if (!value) throw new HouseholdError("no value given (--value, or on stdin); nothing saved");
  return value;
}

/** All of stdin; typed on a terminal, without echo. */
async function readStdin(): Promise<string> {
  if (!process.stdin.isTTY) return Bun.stdin.text();
  const stty = (mode: string) => Bun.spawnSync(["stty", mode], { stdin: "inherit" });
  const restore = () => {
    stty("echo");
    process.exit(130);
  };
  note("paste the value (it is not shown), then Enter and Ctrl-D");
  stty("-echo");
  process.once("SIGINT", restore);
  try {
    return await Bun.stdin.text();
  } finally {
    process.off("SIGINT", restore);
    stty("echo");
  }
}


/**
 * Runs an export or import so that Ctrl-C or SIGTERM (once or more) stops it at its next step and kills the docker
 * call running: a paused pet is unpaused, the staging dir (secrets in plain form) removed.
 */
async function interruptible<T>(paths: Paths, run: (runtime: ReturnType<typeof backupRuntime>, signal: AbortSignal) => Promise<T>, { outside = false } = {}): Promise<T> {
  // With a daemon running, its validated msb storage; refused while it is fenced or cannot say.
  const daemon = await askDaemonMicrosandbox(paths);
  const runtime = backupRuntime(paths, daemon.running ? { pinned: daemon.pin } : { outside });
  const stop = new AbortController();
  const interrupt = () => {
    if (stop.signal.aborted) return; // cleaning up already
    stop.abort();
    runtime.cancel();
  };
  process.on("SIGINT", interrupt).on("SIGTERM", interrupt);
  try {
    return await run(runtime, stop.signal);
  } finally {
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
    runtime.close();
  }
}

async function backUp(paths: Paths, file: string | undefined): Promise<void> {
  // Its locks, before anything asks whether a daemon runs: the daemon's (with Household stopped: no start meanwhile),
  // then the backup lock (`withBackupLocks`); a daemon holding its lock is gone through.
  const { file: archive, bytes } = await withBackupLocks(paths.stateDir, "export", (lock) =>
    interruptible(paths, (runtime, signal) => exportHousehold({ paths, runtime, log: say, lock }, file, signal)), { throughDaemon: true });
  say(`exported to ${archive} (${(bytes / 1024 / 1024).toFixed(1)} MB, mode 600; CONTAINS SECRETS — keep it private)`);
}

async function restore(paths: Paths, file: string, force: boolean): Promise<void> {
  // Both locks, the daemon's first (no daemon starts beside it, nor another import), then the backup lock; given up as
  // it ends, with the state dir made for them when nothing else went in (a refused import leaves nothing). A restore's
  // backup lock that is committing (cut off midway) stays, for `--abandon` or a rerun.
  await withBackupLocks(paths.stateDir, "import", async (lock) => {
    if ((await callControl(paths.socket, "/status")) !== undefined) {
      throw new HouseholdError("the daemon is running: stop it first (Ctrl-C where it runs, or house stop for one Household started in the background), then import");
    }
    // Nothing else goes in the state dir before the import has checked everything (a refusal leaves it as it was).
    await interruptible(paths, (runtime, signal) => importHousehold({ paths, runtime, log: say, lock }, file, { force, signal }), { outside: true });
  });
}

/** `house import --abandon`: puts back what a restore cut off midway moved aside (the daemon stopped). */
async function abandon(paths: Paths, yes: boolean): Promise<void> {
  if ((await callControl(paths.socket, "/status")) !== undefined) {
    throw new HouseholdError("the daemon is running: stop it first (Ctrl-C where it runs, or house stop for one Household started in the background), then abandon");
  }
  // The daemon's lock first (no start while it puts things back), then the backup lock, which `abandonImport` takes.
  const instance = await holdInstanceLock(paths.stateDir, { holder: "import", makeDir: true });
  try {
    abandonImport(paths.stateDir, say, { yes });
  } finally {
    instance.release();
  }
}

async function list(paths: Paths, registry: ChannelRegistry, agents: HarnessMap): Promise<void> {
  const household = await householdConfig(paths.configFile, undefined, undefined, registry.kinds).load();
  const { houses } = household;
  // When each was added and replaced: the running Household's (what the admin shows); none while it is stopped.
  const dates = await credentialDatesFor(paths, houses.filter((house) => house.secrets?.length).map((house) => house.name));
  const dated = (scope: string) => (dates.get(scope) ? `  ${dates.get(scope)}` : "");
  // Values are write-only: each shows only what tells it apart (last four, length, fingerprint).
  // One of a provider no harness takes: nothing of its value described, its provider by name only when that is a plain name.
  const taken = new Set(takenProviders(agents));
  for (const key of household.keys) {
    const usable = taken.has(key.provider);
    // An older release's generated note of a sign-in shows as its fixed note (M4); an owner's as written.
    const note = shownKeyNote(key);
    say(`key ${key.name}  ${usable ? key.provider : shownName(key.provider, "provider")}  ${keyKind(agents, key) ?? "unknown kind"}  ${credentialWords(describeCredential(key.value, usable ? keyCredentialKind(key.value) : "opaque"))}${dated(`key:${key.name}`)}${key.houses ? `  workspaces: ${key.houses.join(", ")}` : ""}${note ? `  (${note})` : ""}${dated(`signin:${key.name}`)}${usable ? "" : "  ! no harness of this Household takes its provider: no bot runs on it"}`);
  }
  // A source's secret: which source and account give its value (its marker is no credential to describe).
  const valueWords = (value: string) => { const marker = sourceMarker(value); return marker ? `from ${marker.source} account ${marker.account}` : isSourceManaged(value) ? "from a credential source (unreadable)" : credentialWords(describeCredential(value, "opaque")); };
  // Its two switches (as the admin's Secrets shows them): hidden from bots (household.yaml), and whether scouts may use
  // it (the running Household's record; not said while it is stopped).
  const switches = (house: string, secret: Secret) => {
    const scouts = dates.get(`scouts:${house}/${secret.name}`);
    return [hiddenFromBots(secret) ? "hidden from bots" : "bots get it", ...(scouts === "on" ? ["scouts may use it"] : scouts === "off" ? ["scouts may not use it"] : [])].join(", ");
  };
  for (const house of household.houses) for (const secret of house.secrets ?? []) say(`secret ${house.name}/${secret.name}  ${secret.env}  ${formatHosts(secret.hosts).join(", ")}${secret.header === "authorization" ? "" : `  header ${secret.header}`}  ${valueWords(secret.value)}  ${switches(house.name, secret)}${dated(`secret:${house.name}/${secret.name}`)}${secret.note ? `  (${secret.note})` : ""}`);
  if (houses.length === 0) say("no workspaces");
  for (const house of houses) {
    const allow = house.network.allow.map((entry) => `${formatEndpoint(entry)}${entry.reach ? " (granted in chat)" : ""}`).join(", ");
    const pets = house.pets.map((pet) => `${pet.name} (${pet.agent ?? DEFAULT_AGENT}${pet.model ? ` ${pet.model}` : ""}${pet.key ? `, key ${pet.key}` : ""}, "${petDisplay(pet)}")`).join(", ");
    say(`${house.name}  allow: ${allow || "-"}  bots: ${pets || "-"}  owners: ${house.people.owners.map(({ platform, id }) => `${shownName(platform, "platform")} ${id}`).join(", ") || "-"}`);
    house.channels.forEach((channel, index) => {
      const first = defaultPet(channel);
      const placed = channel.pets.map((pet) => (pet === first && channel.pets.length > 1 ? `${pet} (default)` : pet)).join(", ");
      // One this build cannot read: nothing of what its fields hold (its chat included), only its kind and why.
      const what = channel.unavailable ? `${shownKind(channel.kind)}  bots: ${placed || "-"}  ! ${unavailableWords(channel, registry.needs)}` : `${channel.kind}  chat ${channel.chat}  bots: ${placed || "-"}`;
      say(`  ${index + 1}. ${channelName(registry.kinds(), channel)}  ${what}`);
    });
    for (const volume of house.volumes ?? []) say(`  volume ${volume.name}  ${volume.path} → /volumes/${volume.name}  ${volume.access === "write" ? "read-write" : "read-only"}  bots: ${volume.bots.join(", ") || "-"}`);
  }
}

async function status(paths: Paths): Promise<void> {
  const report = await callControl<StatusReport>(paths.socket, "/status");
  if (!report) {
    say("daemon: down");
    // A migration restore not finished: said here too, since nothing starts until it is.
    const marked = restoreMarkerProblem(paths.stateDir);
    if (marked) say(`restore: ${marked}`);
    return;
  }
  say(`daemon: ${report.state}`);
  for (const operation of report.operations ?? []) say(`waiting: ${operation.house && operation.pet ? `${operation.house}/${operation.pet}: ` : ""}${operation.phase} (${Math.floor(operation.elapsedMs / 1000)}s)`);
  for (const line of storageLines(report)) say(line);
  for (const line of dataLines(report)) say(line);
  for (const line of approvalLines(report)) say(line);
  for (const line of degradedLines(report)) say(line);
  for (const line of pluginLines(report)) say(line);
  for (const line of pythonLines(report)) say(line);
  for (const line of signedOutLines(report)) say(line);
  if (report.petStatusUnavailable) say("bot statuses: unavailable; could not read runtime status");
  if (report.petStatusAgeMs !== undefined) say(`bot statuses: cached (${Math.floor(report.petStatusAgeMs / 1000)}s old); could not refresh runtime status`);
  if (report.web) say("url" in report.web ? `web UI: ${report.web.url} (sign in: house dashboard)` : `web UI off: ${report.web.off}`);
  for (const { subject, policy } of report.subjects) {
    const allow = policy.allow.map(formatEndpoint).join(", ") || "-";
    say(`${subjectLine(subject)}  allow: ${allow}`);
  }
  for (const pet of report.pets) say(`bot ${pet.house}/${pet.pet}  ${pet.agent}  ${pet.container}  ${pet.state}`);
  for (const line of placementLines(report)) say(line);
  for (const line of channelLines(report)) say(line);
  for (const line of channelProblemLines(report)) say(line);
  for (const line of keptLines(report)) say(line);
}

async function main(argv: string[]): Promise<void> {
  let parsed, cli!: ReturnType<typeof cliArgs>;
  try {
    cli = cliArgs(argv, OPTIONS);
    parsed = parseArgs({ args: cli.args, allowPositionals: true, options: OPTIONS, tokens: true });
  } catch (error) {
    throw optionError(error, OPTIONS);
  }
  const { values, tokens } = parsed;
  const positionals = operands(cli, tokens);
  // `house`, `house help [<command>]`, `house <command> help` and `house [<command>] --help`: the usage asked for, on
  // stdout; the usage of a command that is none is the unknown command's answer. `help` asks only right after `house`,
  // or as the one word after a command, with nothing else given; past `--`, and among a command's operands, it is a
  // word like any other (`house import -- help`, `house features help --json`).
  const end = tokens.find((token) => token.kind === "option-terminator")?.index ?? Number.POSITIVE_INFINITY;
  const at = tokens.flatMap((token) => (token.kind === "positional" ? [token.index] : []));
  const helpWord = (index: number) => positionals[index] === "help" && at[index]! < end;
  const helpFirst = helpWord(0) && at[0] === 0; // the first word after house, not one after an option
  const helpAfter = positionals.length === 2 && helpWord(1) && Object.keys(values).length === 0 && commandUsage(COMMANDS, positionals[0]) !== undefined;
  if (values.help || helpAfter || helpFirst || (positionals.length === 0 && !values.version)) {
    const asked = helpFirst ? positionals[1] : positionals[0];
    if (asked === undefined) return say(USAGE);
    const own = commandUsage(COMMANDS, asked);
    return own ? say(own) : unknownCommand(asked);
  }
  if (values.version) return say(`household ${formatVersion(await householdVersion())}`);
  const paths = resolvePaths();
  // The kinds this process reads household.yaml with: core's, and (`withPlugins`, for what reads channels with no daemon
  // to ask) those of the bundled plugins the config wants on, as the daemon knows them.
  const registry = new ChannelRegistry();
  // The harnesses it judges bots with: core's, and what the bundled plugins the config wants on describe (their facts:
  // no driver), as the daemon knows them; their names, providers and variables on or off (p6-design.md A.2.3).
  const harnesses = new HarnessHolder();
  // The one read of the config's `plugins` sections per process: the channel registry and the harnesses from it.
  let read: Promise<BundledRead[]> | undefined;
  // One an older Household's local copy of its id keeps from starting is not working, as the daemon decides (read-only).
  const withPlugins = () => (read ??= attachBundled(registry, async () => (await householdConfig(paths.configFile).load()).plugins, undefined, () => legacyBlocks(paths.database, bundledPlugins(), bundledManifest)).then((bundled) => {
    harnesses.fill(describedHarnesses(bundled));
    return bundled;
  }));
  // Its platforms too: an owner on a platform of a bundled plugin on is checked as the daemon checks it. Every edit
  // awaits the read first (`prepare`): the check never judges before it.
  // This process's own reads of household.yaml: a store that writes nothing. Every change goes through `edit` (the
  // daemon's lock first: through the running Household, or here with a store bound to that lock; app/config-writes.ts).
  const checkConfig = configCheck(harnesses.agents, undefined, registry.platforms, registry.kinds);
  const config = readingStore(paths.configFile, checkConfig, registry.kinds, withPlugins, registry);
  /**
   * The bundled plugins' facts as household.yaml asks for them now (kinds, platforms, harnesses), read afresh: with
   * `withDatabase`, also whether an older Household's local copy of a plugin's id keeps it from starting, read from the
   * database: only inside a change's scope (the daemon's lock held, no restore marked, no backup running).
   */
  const readFacts = (withDatabase: boolean): Promise<Facts> => pluginFacts(paths.configFile, withDatabase ? paths.database : undefined);
  /** What a change shows and asks before its lock: household.yaml's plugins alone, nothing read of the database. */
  let shown: Promise<Facts> | undefined;
  const displayFacts = () => (shown ??= readFacts(false));
  /** The facts each change's own store was made with, read inside its scope (`writable`). */
  const factsOf = new WeakMap<ConfigStore, Facts>();
  const factsIn = (store: ConfigStore) => factsOf.get(store) ?? (() => { throw new Error("a store made outside a change's scope"); })();
  /** What this command's edits made here did to "Scouts may use" (`followScoutAccess`). */
  const scoutAccessFollowed: ScoutAccessFollowed = { voided: [] };
  const writable = async (gate: WriteGate) => {
    // Read here, inside the scope: what the change is checked with is what is there now, with no restore or import between.
    const fresh = await readFacts(true);
    const store = changeStore(paths.configFile, fresh, gate);
    // A new workspace's name, under the lock, checked against the database as it is (G2): every creation here asks it.
    store.onCreate((name) => { refuseOrphanedName(paths, name); forgetStoppedRoutines(paths, name); });
    // "Scouts may use" follows each edit made here (Household stopped, its lock held), as the daemon's own do: a
    // secret rebound, even back, loses it; a workspace deleted takes its record.
    store.onWrite((household) => followScoutAccess(paths, household, scoutAccessFollowed));
    factsOf.set(store, fresh);
    return store;
  };
  const edit = <T,>(plan: EditPlan<T>) => editOrRoute({ paths, store: writable }, plan);
  const facts = async () => { await withPlugins(); return harnesses.agents; };
  // The key commands: no credential source is ever started here. The daemon makes every sign-in (`signin.ts`): one not
  // running is started in the background first, as `house onboard` starts it.
  const keys: KeyCommandDeps = {
    paths, config, edit, sources: () => knownCredentialSources(), stores: () => knownSigninStores(), io: { say, ask: (question) => consoleTerminal().ask(question) },
    ensureDaemon: () => ensureDaemon({
      up: () => daemonState(paths.socket), log: daemonLog(paths.stateDir), say, again: "run this again",
      start: () => startDetached({ execPath: process.execPath, argv: process.argv, env: process.env, stateDir: paths.stateDir }),
    }),
  };
  const [givenCommand, ...givenArgs] = positionals;
  const { command, args } = normalizeCommand(givenCommand, givenArgs);

  if (command === "start" && args.length === 0) {
    // The mark read (and its descriptor closed) whatever else: a terminal start is one in a terminal.
    const marked = takeBackgroundMark();
    return runDaemon(paths, undefined, { launch: launchOf(Boolean(process.stdout.isTTY || process.stdin.isTTY), marked) });
  }
  if (command === "stop" && args.length === 0) return stopHousehold(stopCommands(paths));
  if (command === "onboard" && args.length === 0) {
    // In the browser: Household started when it is not, then its setup opened with a one-time sign-in link.
    if (!values.cli) {
      return onboardInBrowser({
        ensureDaemon: () => ensureDaemon({
          up: () => daemonState(paths.socket), log: daemonLog(paths.stateDir), say, again: "run house onboard again",
          start: () => startDetached({ execPath: process.execPath, argv: process.argv, env: process.env, stateDir: paths.stateDir }),
        }),
        link: () => callControl<DashboardLink>(paths.socket, "/dashboard"),
        setUp: async () => (await config.load()).houses.length > 0,
        canOpen: canOpenBrowser(process.env, process.platform),
        open: openInBrowser,
        say,
      });
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new HouseholdError("house onboard --cli asks questions: run it in a terminal");
    // The way decided first, then what is read (Household's own, or one read under its lock): never household.yaml before.
    const start = await onboardingStart(edit, (store) => factsIn(store), () => displayFacts(), async () => (await api<{ setup: SetupCatalog }>(paths, "GET", "/api/me")).setup);
    return startOnboarding(paths, start, (store) => factsIn(store), edit, values.yes);
  }
  if (command === "update" && args.length <= 1) {
    const commands = serviceCommands(paths);
    await update({ tag: args[0], restartService: (house) => restartAfterUpdate(house, {
      installed: async () => (await (await commands.local()).status()).kind !== "missing",
      run: async (each) => Bun.spawn(each, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
      local: commands.local, say, commands,
    }) });
    return;
  }
  if (await runService(command, args, values, serviceCommands(paths))) return;
  if (command === "status" && args.length === 0) return status(paths);
  if (command === "dashboard" && args.length === 0) return dashboard(paths, !values["no-open"]);
  if (command === "doctor" && args.length === 0) return checkUp(paths, config);
  if (command === "images" && (args.length === 0 || (args.length === 1 && args[0] === "pull"))) return images(paths, args[0] === "pull");
  // A bot that cannot run holds up nothing else: the daemon's reload says which, and why (its warnings).
  if (command === "reload" && args.length === 0) return notifyDaemon(paths);
  // The old secret files: an agent's key and a bot's token moved into household.yaml.
  if (command === "secret" && args.length > 0 && !["add", "set", "rm", "source", "bots", "scouts"].includes(args[0]!)) throw new UsageError("`house secret add|set|rm` is for your own secrets; a harness's key is `house key add`, a bot's token goes with `house channel add`");
  if (command === "key" && args[0] === "add" && args.length === 2 && values.provider) {
    const houses = keyWorkspaces(values.houses);
    const value = await keyValue(values.value);
    // A value only Household writes (a sign-in's reference, a bot's placeholder): refused now, never failing later.
    const problem = typedKeyProblem((await displayFacts()).harnesses.agents, value);
    if (problem) throw new HouseholdError(problem);
    const provider = values.provider;
    const { via, value: after } = await edit({
      daemon: async (send) => (await send({ method: "POST", path: "/api/keys", body: { name: args[1]!, provider, value, ...(values.note === undefined ? {} : { note: values.note }), ...(houses ? { houses } : {}) }, expects: "keys" }), undefined),
      here: (store) => {
        // Again with what is there now (inside the scope).
        const again = typedKeyProblem(factsIn(store).harnesses.agents, value);
        if (again) throw new HouseholdError(again);
        return store.addKey(args[1]!, { provider, value, note: values.note, houses });
      },
    });
    const workspaces = after?.houses ?? (await config.load()).houses;
    // Said every time: a key for every workspace is easy to put a bot of the wrong account on.
    say(`key '${args[1]}' added: ${houses ? `only bots in ${houses.join(", ")} may run on it` : workspaces.length > 1 ? `every workspace's bots may run on it (${workspaces.map(({ name }) => name).join(", ")}); limit it with --workspaces a,b` : "every workspace's bots may run on it"}`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  // A sign-in, by its source's id (`house key signin`), or by its old word (`house key claude|codex <name>`): the
  // daemon makes it and reloads by itself.
  if (command === "key" && (args[0] === "signin" ? args.length === 3 : LEGACY_SIGNIN_WORDS.has(args[0] ?? "") && args.length === 2)) {
    if (values.local) throw new UsageError("Household no longer copies this machine's login: `house key signin <sign-in> <name>` signs it in on its own");
    const [source, name] = args[0] === "signin" ? [args[1]!, args[2]!] : [LEGACY_SIGNIN_WORDS.get(args[0]!)!, args[1]!];
    return keySignin(keys, source, name, { ...(values.link ? { link: true } : {}), ...(values.code === undefined ? {} : { code: values.code }), ...(values.note === undefined ? {} : { note: values.note }) });
  }
  // A key's allowance and its workspaces, given together or apart: what is given changed in one edit (never one dropped).
  if (command === "key" && args[0] === "set" && args.length === 2 && (values["allow-overage"] !== undefined || (values.houses !== undefined && values.note === undefined && values.value === undefined))) {
    const allowOverage = values["allow-overage"] === undefined ? undefined : { on: true, off: false }[values["allow-overage"]];
    if (values["allow-overage"] !== undefined && allowOverage === undefined) throw new UsageError("--allow-overage on|off");
    const houses = values.houses === undefined ? undefined : keyWorkspaces(values.houses) ?? null;
    const patch = { ...(allowOverage === undefined ? {} : { allowOverage }), ...(houses === undefined ? {} : { houses }) };
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "PATCH", path: `/api/keys/${encodeURIComponent(args[1]!)}`, body: patch, expects: "keys" }); },
      here: async (store) => { await store.updateKey(args[1]!, patch); },
    });
    if (allowOverage !== undefined) say(`key '${args[1]}': ${allowOverage ? "its bots go on past its allowance, billed apart" : "its bots stop at its allowance until it resets"}`);
    if (houses !== undefined) say(`key '${args[1]}' ${houses ? `is for ${houses.join(", ")} only` : "is for every workspace"}`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "secret" && values.houses !== undefined) throw new UsageError("Secrets belong to one workspace: use house secret add|set|rm <workspace> <name>, without --workspaces");
  // From a plugin's credential source (a GitHub App): through the daemon's routes, which reload by themselves.
  if (command === "secret" && args[0] === "add" && args.length === 3 && values.from !== undefined) {
    for (const line of await addSecretFrom(paths, args[1]!, args[2]!, { from: values.from, account: values.account, hosts: values.hosts ?? values.host, env: values.env, header: values.header, note: values.note, value: values.value, set: values.set, ...(values["hide-from-bots"] ? { hidden: true } : {}), ...(values.scouts ? { scouts: true } : {}) })) say(line);
    return;
  }
  if (command === "secret" && args[0] === "source" && await runSecretSources(paths, args.slice(1))) return;
  if (command === "secret" && args[0] === "add" && args.length === 3 && values.host && values.env) {
    // A variable a harness sets itself, or under a prefix one keeps: refused in the words bots get, naming the harness.
    const value = await keyValue(values.value);
    if (listOf(values.host)!.length > SECRET_HOSTS_MAX) throw new HouseholdError(`a secret goes to at most ${SECRET_HOSTS_MAX} hosts`);
    const fields = { value, hosts: listOf(values.host)!, env: values.env, ...(values.header === undefined ? {} : { header: values.header }), ...(values.note === undefined ? {} : { note: values.note }), ...(values["hide-from-bots"] ? { hidden: true } : {}) };
    // "Scouts may use" is Household's record, in its database: set with the secret only through the running daemon.
    let scoutsSaved = true;
    const { via } = await edit({
      daemon: async (send) => {
        const answer = await send({ method: "POST", path: `/api/houses/${encodeURIComponent(args[1]!)}/secrets`, body: { name: args[2]!, ...fields, ...(values.scouts ? { scouts: true } : {}) }, expects: "secrets" });
        // Saved, but "Scouts may use" was not: said, as the admin says it.
        if (typeof answer.warning === "string") { warn(`warning: ${answer.warning}`); scoutsSaved = false; }
      },
      here: async (store) => {
        if (values.scouts) throw new HouseholdError("--scouts is saved by Household itself: start Household, then run this again (or add the secret without it, and later: house secret scouts <workspace> <name> on)");
        await store.addSecret(args[1]!, args[2]!, { ...fields, header: values.header, note: values.note }, { variableProblem: (env) => harnessVariableWords(factsIn(store).harnesses.agents, env) });
      },
    });
    say(`secret '${args[1]}/${args[2]}' added: ${values["hide-from-bots"] ? "hidden from bots and sideworkers" : `bots get a placeholder in ${values.env} from their next VM`}${values.scouts && scoutsSaved ? "; scouts may use it, filled in on its hosts" : ""}`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "secret" && args[0] === "set" && args.length === 3) {
    const blank = (text: string | undefined) => (text === "" ? null : text);
    if (values["keep-value"] && values.value !== undefined) throw new UsageError("--keep-value keeps the saved value: leave out --value, or --keep-value");
    // Nothing given: the new value comes on stdin, as `secret add` and `key set` take it; never read from a terminal
    // here, and never "changed" for nothing.
    const asked = [values.value, values.host, values.env, values.header, values.note, values["keep-value"]].some((given) => given !== undefined);
    let value = values.value;
    if (!asked) {
      if (process.stdin.isTTY) throw new UsageError("nothing to change: give --value, --host, --env, --header or --note, or pipe the new value in");
      value = (await Bun.stdin.text()).trim();
      if (!value) throw new HouseholdError("nothing to change: no option given and no value on stdin; nothing saved");
    }
    // A host added takes the value again (--value), or the owner's word that the saved one goes there too (--keep-value):
    // a word only this command takes (the admin asks for the value again), so with Household running a host added to a
    // value typed in is refused. Hosts only narrowed, or added to a value a credential source gives (no word needed for
    // it), go through as the admin's change does.
    const change = { value, hosts: listOf(values.host), env: values.env, header: blank(values.header), note: blank(values.note) };
    if (change.hosts && change.hosts.length > SECRET_HOSTS_MAX) throw new HouseholdError(`a secret goes to at most ${SECRET_HOSTS_MAX} hosts`);
    const savedSecret = findHouse(await config.load(), args[1]!)?.secrets?.find((each) => each.name === args[2]);
    const savedHosts = new Set(formatHosts(savedSecret?.hosts ?? []).map((host) => host.toLowerCase()));
    const adds = (change.hosts ?? []).some((host) => !savedHosts.has(host.trim().toLowerCase()));
    const consent = values["keep-value"] === true && adds && !(savedSecret && isSourceManaged(savedSecret.value));
    // Whether "Scouts may use" went off with it (its hosts, header or variable changed): the running Household says so.
    let scoutsOff = false;
    const { via } = await edit({
      daemon: consent
        ? "--keep-value for a host the secret did not go to is taken only with Household stopped (its admin asks for the value again when a secret goes to another host): give the value again with --value, or stop Household and run this again"
        : async (send) => { const answer = await send({ method: "PATCH", path: `/api/houses/${encodeURIComponent(args[1]!)}/secrets/${encodeURIComponent(args[2]!)}`, body: { ...Object.fromEntries(Object.entries(change).filter(([, given]) => given !== undefined)), ...(values.yes ? { confirm: "old-scouts" } : {}) }, expects: "secrets" }); scoutsOff = answer.scoutsOff === true; },
      // --yes: its variable changed even though an old scout is tied to it (said when refused).
      here: async (store) => { await store.updateSecret(args[1]!, args[2]!, change, { ...(values["keep-value"] ? { keptFor: "command line" as const } : {}), variableProblem: (env) => harnessVariableWords(factsIn(store).harnesses.agents, env), confirmed: values.yes === true }); },
    });
    say(`secret '${args[1]}/${args[2]}' changed`);
    const scoutsAgain = `house secret scouts ${args[1]} ${args[2]} on`;
    // With Household stopped: what this edit's own write voided (its hosts, header or variable bound otherwise now), never
    // guessed from the flags given (the same variable, or a header written otherwise, binds it as before).
    if (via === "here" && scoutAccessFollowed.voided.some((each) => each.house === args[1] && each.name === args[2])) scoutsOff = true;
    if (scoutsOff) say(`scouts may no longer use it: its hosts, header or variable changed, which turns "Scouts may use" off; allow it again with ${scoutsAgain}`);
    // Household stopped: its record can't be read here, so a change that would turn it off is said as such.
    else if (via === "here" && scoutAccessFollowed.unchecked) say(`whether scouts may still use it could not be checked (said above): a change of its hosts, header or variable turns "Scouts may use" off; once Household runs, see Secrets, or allow it again with ${scoutsAgain}`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  // The two switches, each on its own (amendment 5): hidden from bots (household.yaml, also without a daemon), and
  // "Scouts may use" (the owner's record in Household's database: through the running daemon).
  if (command === "secret" && args[0] === "bots" && args.length === 4) {
    if (args[3] !== "show" && args[3] !== "hide") throw new UsageError("house secret bots <workspace> <name> show|hide");
    const visible = args[3] === "show";
    // --yes: shown even though an old scout used it (going back to v0.28 would pause its workspace: said when refused).
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "PUT", path: `/api/houses/${encodeURIComponent(args[1]!)}/secrets/${encodeURIComponent(args[2]!)}/bots`, body: { visible, ...(values.yes ? { confirm: "old-scouts" } : {}) }, expects: "secrets" }); },
      here: async (store) => { await store.setSecretHidden(args[1]!, args[2]!, !visible, { confirmed: values.yes === true }); },
    });
    say(visible ? `secret '${args[1]}/${args[2]}' goes to every bot again (a placeholder, from their next VM)` : `secret '${args[1]}/${args[2]}' is hidden from bots and sideworkers`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "secret" && args[0] === "scouts" && args.length === 4) {
    if (args[3] !== "on" && args[3] !== "off") throw new UsageError("house secret scouts <workspace> <name> on|off");
    const on = args[3] === "on";
    await api(paths, "PUT", `/api/houses/${encodeURIComponent(args[1]!)}/secrets/${encodeURIComponent(args[2]!)}/scouts`, { on });
    say(on ? `scouts may use '${args[1]}/${args[2]}': a bot may name it on a Run card, filled in on its hosts` : `scouts may no longer use '${args[1]}/${args[2]}': a run using it no longer gets it filled in`);
    return;
  }
  if (command === "secret" && args[0] === "rm" && args.length === 3) {
    // --yes: deleted even though an old scout used it (going back to v0.28 would pause its workspace: said when refused).
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "DELETE", path: `/api/houses/${encodeURIComponent(args[1]!)}/secrets/${encodeURIComponent(args[2]!)}${values.yes ? "?confirm=old-scouts" : ""}`, expects: "secrets" }); },
      here: async (store) => { await store.removeSecret(args[1]!, args[2]!, undefined, { confirmed: values.yes === true }); },
    });
    say(`secret '${args[1]}/${args[2]}' removed`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "key" && args[0] === "rm" && args.length === 2) {
    const where = await keyRemove(keys, args[1]!);
    say(where === "pending" ? `key '${args[1]}' removed; its sign-in could not all be deleted now (said above): the next start of Household finishes it`
      : typeof where === "object" ? `key '${args[1]}' removed; its sign-in is still being deleted: ${where.deleting} (house status shows it until it is done)`
      : `key '${args[1]}' removed`);
    return where === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "ls" && args.length === 0) return list(paths, registry, await facts());
  if (command === "export" && args.length <= 1) return backUp(paths, args[0]);
  if (command === "import" && values.abandon && args.length === 0) return abandon(paths, values.yes ?? false);
  if (command === "import" && args.length === 1 && !values.abandon) return restore(paths, args[0]!, values.force ?? false);
  if (command === "create" && args.length === 1) {
    // Through the daemon when it runs (refused there, under the config's lock, while orphans of the name exist); else
    // here under the daemon's lock, checked against its database read as it is (refused when that can't tell).
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "POST", path: "/api/houses", body: { name: args[0] }, expects: "house", of: args[0] }); },
      here: async (store) => { await store.createHouse(args[0]!); },
    });
    say(`workspace '${args[0]}' created`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if ((command === "allow" || command === "disallow") && args.length === 2) {
    const [house, host] = args as [string, string];
    const enc = encodeURIComponent;
    const { via, value } = await edit({
      daemon: async (send) => {
        const answer = await send(command === "allow" ? { method: "POST", path: `/api/houses/${enc(house)}/allow`, body: { host }, expects: "entry" } : { method: "DELETE", path: `/api/houses/${enc(house)}/allow/${enc(host)}`, expects: "entry" });
        if (typeof answer.entry !== "string" || typeof answer.changed !== "boolean") throw new UnknownOutcome("its answer does not say what became of the entry");
        return { entry: answer.entry, changed: answer.changed };
      },
      here: (store) => (command === "allow" ? store.allowHost(house, host) : store.disallowHost(house, host)),
    });
    // What became of that one entry, as the config normalised it (through Household too: its answer says): never more
    // (a removed entry may leave a broader one that still lets the host through).
    const { entry, changed } = value;
    if (command === "allow") say(changed ? `workspace '${house}' allows ${entry}` : `workspace '${house}' already allows ${entry}`);
    else say(changed ? `workspace '${house}' no longer has the allowlist entry ${entry}` : `workspace '${house}' has no allowlist entry ${entry}`);
    return changed && via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "channel" && args[0] === "add" && args.length === 2 && values.kind && values.chat) {
    const pets = values.pets?.split(",").map((pet) => pet.trim()).filter(Boolean);
    const { kind, chat, default: first, name } = values;
    // A kind whose callers may be owners (an HTTP endpoint, a bundled plugin's) is added by its own commands, which ask
    // whom they speak as: said before anything is asked or sent, with or without a daemon.
    const spec = (await displayFacts()).registry.kinds().get(kind);
    if (spec?.callerOwner !== undefined) throw new UsageError(`a channel of kind ${kind} (${spec.label}) has its own commands, which ask whom its callers speak as: house endpoint add`);
    // The shell's history and the process list keep a command line: a bot token is pasted (hidden) or piped in, whatever
    // the kind, said before anything is asked of a daemon.
    if (values.token !== undefined) throw new UsageError("a bot token never goes on the command line, where the shell's history and the process list keep it: leave --token out, and paste it when asked (hidden) or pipe it in");
    // A kind whose app also has an app-level token (Slack's Socket Mode) takes both as secrets: `--app-token -` says so,
    // and both are asked for (hidden) or piped in, one per line, as every secret field of a kind is.
    const twoTokens = spec?.fields.some((field) => field.key === "appToken" && field.secret) === true;
    if (values["app-token"] !== undefined && (values["app-token"] !== "-" || !twoTokens)) throw new UsageError(twoTokens ? "an app-level token never goes on the command line, where the shell's history and the process list keep it: give --app-token - and paste it when asked (hidden), or pipe both tokens in, one per line" : `--app-token is not one of ${kind}'s`);
    // A kind a plugin brings is known only to the running Household: added through its API, its plugin's checks run
    // there (and a plugin that is off or failed is said so). Its fields are given with --setting <field>=<value>.
    if (!knownChannelKinds().has(kind)) {
      say(await addPluginChannel(paths, args[1]!, { kind, chat, ...(pets ? { pets } : {}), ...(first ? { default: first } : {}), ...(name ? { name } : {}), ...(values.note ? { note: values.note } : {}), ...(values.setting ? { setting: values.setting } : {}) }));
      return;
    }
    if (!findHouse(await config.load(), args[1]!)) throw new HouseholdError(`unknown workspace '${args[1]}'`);
    // Asked before the lock (a prompt waits for the person); everything it is checked against is read again inside it.
    const given = { token: await readStdin() };
    const extra = { ...(pets ? { pets } : {}), ...(first ? { default: first } : {}), ...(name ? { name } : {}), ...(values.note?.trim() ? { note: values.note.trim() } : {}) };
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "POST", path: `/api/houses/${encodeURIComponent(args[1]!)}/channels`, body: { kind, chat: chat.trim(), ...given, ...extra }, expects: "house", of: args[1] }); },
      here: async (store) => {
        // The web's checks: each field's check, one bot per workspace, against the config as it is under the lock.
        const household = await store.load();
        if (!findHouse(household, args[1]!)) throw new HouseholdError(`unknown workspace '${args[1]}'`);
        const { own, also } = await checkFields(knownChannelKinds(), channelChecks(), kind, given, { household, house: args[1]!, ref: (read, house, index) => store.channelRef(read, house, index) });
        await store.addChannel(args[1]!, { kind, ...own, chat: chat.trim(), pets, default: first, name, note: values.note?.trim() || undefined }, also);
      },
    });
    say(`workspace '${args[1]}' is in chat ${chat} (bots: ${pets?.join(", ") || "none yet"})`);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "channel" && args[0] === "rm" && args.length === 3) {
    const { via, value: line } = await removeChannelLine(edit, async (config) => {
      // With no daemon: an HTTP endpoint read as the daemon reads it, so its callers' owner goes with it.
      const { registry } = factsIn(config);
      // One of a bundled plugin's kind while it is off (or not working) is kept, as the API keeps it: who its callers'
      // owner is (an endpoint's) is known only while it is on. Asked of the channel the removal resolved, before it writes.
      let asked = false;
      const { removed, index, ownerRemoved } = await config.removeChannel(args[1]!, args[2]!, (channel) => {
        if (!asked) {
          asked = true;
          const plugin = registry.needs(channel.kind);
          if (plugin) throw new HouseholdError(`channel kind ${shownKind(channel.kind)} is plugin ${plugin.label}'s, which is ${plugin.failed ? "not working (\`house plugin ls\` says why)" : "off"}: turn it on first (\`house plugin enable ${plugin.id}\`), then remove the channel: what it brings with it (an endpoint's callers' owner) is known only while it is on`);
        }
        return callerOwner(registry.kinds(), channel);
      });
      // By its kind and place: a channel this build cannot read has as its chat only what the file holds there.
      return `channel ${index + 1} (${channelName(registry.kinds(), removed)}) removed from workspace '${args[1]}'${ownerRemoved ? `, and its caller's owner ${ownerRemoved.platform} ${ownerRemoved.id} with it` : ""}`;
    }, args[1]!, args[2]!);
    say(line);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "owner" && args[0] === "rm" && values.note !== undefined) throw new UsageError("--note is for `owner add`");
  if (command === "owner" && (args[0] === "add" || args[0] === "rm") && args.length === 4) {
    const [change, house, platform, id] = args as [string, string, string, string];
    const done = change === "add" ? `${platform} ${id} is an owner of workspace '${house}'` : `${platform} ${id} is no owner of workspace '${house}'`;
    // Through the running Household when it is up: its platforms are the ones it knows now (the plugins on among them).
    const enc = encodeURIComponent;
    const { via } = await edit({
      daemon: async (send) => {
        await send(change === "add"
          ? { method: "POST", path: `/api/houses/${enc(house)}/owners`, body: { platform, id, ...(values.note === undefined ? {} : { note: values.note }) }, expects: "house", of: house }
          : { method: "DELETE", path: `/api/houses/${enc(house)}/owners/${enc(platform)}/${enc(id)}`, expects: "house", of: house });
      },
      here: async (store) => {
        // Household stopped: household.yaml read with the bundled plugins it wants on, as the daemon would read it.
        const { read, registry } = factsIn(store);
        const off = change === "add" && !registry.platforms().has(platform) ? offBundled(read, "platform", platform) : undefined;
        if (off) throw new HouseholdError(`platform '${platform}' is plugin ${off.label}'s, which is ${off.failed ? "not working (\`house plugin ls\` says why)" : `off: turn it on first (\`house plugin enable ${off.id}\`)`}, then add the owner`);
        await (change === "add" ? store.addOwner(house, platform, id, values.note) : store.removeOwner(house, platform, id));
      },
    });
    say(done);
    return via === "here" ? notifyDaemon(paths) : undefined;
  }
  if (command === "pet" && (args[0] === "add" || args[0] === "set") && args.length === 3) {
    const [change, house, pet] = args as [string, string, string];
    const aliases = values.aliases?.split(",").map((alias) => alias.trim()).filter(Boolean);
    if (change === "add" && values.home !== undefined) throw new UsageError("--home is for `house bot set`: a new bot is in no channel yet");
    // Its home: `web`, a channel's chat, or `default` (none set); the daemon checks it is one of the bot's two-way channels.
    const home = values.home === undefined ? {} : { home: values.home === "default" ? null : values.home };
    const fields = { title: values.title, emoji: values.emoji, aliases, agent: values.agent, model: values.model, reasoningEffort: values["reasoning-effort"], mode: values.mode, settings: settingsOf(values.setting), key: values.key, ...resources(values.cpus, values.memory), ...home };
    const { via, value: answered } = await edit({
      daemon: async (send) => (await send({
        method: change === "add" ? "POST" : "PATCH",
        path: `/api/houses/${encodeURIComponent(house)}/pets${change === "add" ? "" : `/${encodeURIComponent(pet)}`}`,
        body: change === "add" ? { name: pet, ...fields } : fields,
        expects: "house",
        of: house,
      })) as { warning?: string },
      here: async (store) => {
        if (values.home !== undefined) throw new HouseholdError("daemon not running; start it with `house start` (a home is checked against the bot's channels there)");
        await (change === "add" ? store.addPet(house, pet, { lifecycle: DEFAULT_LIFECYCLE, ...fields }) : store.updatePet(house, pet, fields));
        return undefined;
      },
    });
    if (via === "daemon") {
      say(`bot '${pet}' of workspace '${house}' ${change === "add" ? "added" : "changed"}`);
      if (answered?.warning) warn(answered.warning);
      for (const line of pausedLines(answered)) warn(line);
      return;
    }
    say(change === "add" ? `bot '${pet}' added to workspace '${house}'; it is in no channel yet: list it in a channel's bots` : `bot '${pet}' of workspace '${house}' changed`);
    return notifyDaemon(paths);
  }
  // The daemon's: the bot leaves the config, and its VM and Docker disk are deleted (also one kept since it left by hand).
  if (command === "pet" && (args[0] === "rm" || args[0] === "remove") && args.length === 3) {
    const files = await filesChoice(values, "its");
    const answer = await api<WriteView>(paths, "DELETE", `/api/houses/${encodeURIComponent(args[1]!)}/pets/${encodeURIComponent(args[2]!)}?files=${files}`);
    for (const line of removalLines(`bot '${args[2]}' removed from workspace '${args[1]}'`, args[1]!, answer)) say(line);
    return;
  }
  if (command === "pet" && args[0] === "send" && args.length >= 4) {
    const [, house, pet, ...words] = args as [string, string, string, ...string[]];
    const result = await callControl<{ activity: string; queued?: number; waiting?: true }>(paths.socket, "/send", {
      house,
      pet,
      text: words.join(" "),
    });
    if (!result) throw new HouseholdError("daemon not running; start it with `house start`");
    say(queuedLine(`${house}/${pet}`, result, "bot"));
    return;
  }
  if (command === "pet" && args[0] === "attach" && args.length === 3) {
    process.exitCode = await attachPet(paths, args[1]!, args[2]!);
    return;
  }
  if (command === "volume" && await runVolumes(paths, config, edit, () => notifyDaemon(paths), args, values)) return;
  if (await runEndpoints(paths, command, args, values)) return;
  if (await runConnectors(paths, command, args, values)) return;
  if (await runApprovals(paths, command, args, values)) return;
  if (await runPlugins(paths, config, command, args, values, undefined, undefined, edit)) return;
  if (await runInboxes(paths, command, args)) return;
  if (await runScouts(paths, command, args, values)) return;
  if (await runRoutines(paths, command, args, values)) return;
  if (await runMigrate(paths, command, args, values, { agents: harnesses.agents, prepare: withPlugins })) return;
  if (await runParked(paths, command, args, values)) return;
  if (await runChat(paths, command, args, values)) return;
  if (await runMore(paths, command, args, values, undefined, facts)) return;
  // None of the above. A command alone shows its own usage (`house bot`); one that is none at all is said in a line.
  const own = commandUsage(COMMANDS, givenCommand);
  if (!own) return unknownCommand(givenCommand!);
  // Alone means no options either: `house import --force` is an import without its archive.
  if (givenArgs.length === 0 && Object.keys(values).length === 0) return say(own);
  throw noSuchForm(commandWord(givenCommand!), givenArgs, COMMANDS);
}

/** A command that is none: one line saying so (exit 2), never the usage. */
function unknownCommand(command: string): void {
  note(`unknown command ${spokenCommand(command)} — run \`house --help\``);
  process.exitCode = 2;
}

/** The `--help` a usage error points to: its command's own, when it has one. */
function helpFor(argv: string[]): string {
  let command: string | undefined;
  try {
    const cli = cliArgs(argv, OPTIONS);
    command = operands(cli, parseArgs({ args: cli.args, allowPositionals: true, strict: false, options: OPTIONS, tokens: true }).tokens)[0];
  } catch {
    command = undefined;
  }
  return command && commandUsage(COMMANDS, command) ? `house ${commandWord(command)} --help` : "house --help";
}

/**
 * A key's `--workspaces`: names (a,b), or `*` for every workspace, said so; empty is refused, never taken as every
 * workspace without a word.
 */
function keyWorkspaces(text: string | undefined): string[] | null | undefined {
  if (text === undefined) return undefined;
  if (text.trim() === "*") return null;
  const names = listOf(text);
  if (!names) throw new UsageError("--workspaces takes workspace names (a,b), or '*' for every workspace");
  return names;
}

/** A comma list (`--houses a,b`); undefined when not given or empty. */
function listOf(text: string | undefined): string[] | undefined {
  const items = text?.split(",").map((item) => item.trim()).filter(Boolean);
  return items?.length ? items : undefined;
}

/** `--cpus` and `--memory` (GiB) as a pet's fields; "" puts back the default. */
/** `--setting k=v` entries as a pet's settings: `k=` removes one; none given: untouched. */
function settingsOf(given: string[] | undefined): Record<string, string | null> | undefined {
  if (given === undefined) return undefined;
  const settings: Record<string, string | null> = {};
  for (const entry of given) {
    const at = entry.indexOf("=");
    if (at <= 0) throw new UsageError("--setting takes key=value");
    settings[entry.slice(0, at).trim()] = entry.slice(at + 1).trim() || null;
  }
  return settings;
}

function resources(cpus: string | undefined, memory: string | undefined): { cpus?: number | null; memoryMiB?: number | null } {
  const number = (flag: string, text: string) => {
    const value = Number(text);
    if (!text.trim() || !Number.isFinite(value)) throw new UsageError(`${flag} takes a number`);
    return value;
  };
  return {
    ...(cpus === undefined ? {} : { cpus: cpus === "" ? null : number("--cpus", cpus) }),
    ...(memory === undefined ? {} : { memoryMiB: memory === "" ? null : Math.round(number("--memory", memory) * 1024) }),
  };
}

// A compiled house is also its own history process (infra/history-runner.ts).
if (Bun.argv[2] === HISTORY_PROCESS_COMMAND) runHistoryProcess(Bun.argv[3]!);
else main(Bun.argv.slice(2)).catch((error) => {
  // A command line that is none: what is wrong, and where its usage is (exit 2); anything else failed running (1).
  if (error instanceof UsageError) {
    // One line each, whatever a message carries.
    note(`${escapeControls(error.message)}\nsee \`${helpFor(Bun.argv.slice(2))}\``);
    process.exit(2);
  }
  // Whatever it says (a path from an archive, an OS error's), nothing in it steers the terminal.
  note(printableLines(error instanceof HouseholdError || error instanceof OwnerError ? error.message : String((error as Error)?.stack ?? error)));
  process.exit(1);
});
