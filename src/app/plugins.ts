/*
 * The sixth registry: the plugins Household ships (`src/plugins/<id>/`, p3-design.md §3.1). Each is named here by a
 * literal JSON import of its manifest and a literal `import()` thunk of its daemon entry: a plugin turned off never
 * has its top-level code run, and the bundler sees every file. Only this module imports a plugin (AGENTS.md, Layers).
 */
import claudeCode from "../plugins/claude-code/package.json" with { type: "json" };
import claudeSignin from "../plugins/claude-signin/package.json" with { type: "json" };
import { CLAUDE_SIGNIN } from "../plugins/claude-signin/facts.ts";
import codex from "../plugins/codex/package.json" with { type: "json" };
import codexChatgpt from "../plugins/codex-chatgpt/package.json" with { type: "json" };
import { CODEX_CHATGPT } from "../plugins/codex-chatgpt/facts.ts";
import cron from "../plugins/cron/package.json" with { type: "json" };
import githubApp from "../plugins/github-app/package.json" with { type: "json" };
import google from "../plugins/google/package.json" with { type: "json" };
import httpChannel from "../plugins/http-channel/package.json" with { type: "json" };
import inbox from "../plugins/inbox/package.json" with { type: "json" };
import mail from "../plugins/mail/package.json" with { type: "json" };
import memory from "../plugins/memory/package.json" with { type: "json" };
import microsoft from "../plugins/microsoft/package.json" with { type: "json" };
import preview from "../plugins/preview/package.json" with { type: "json" };
import slack from "../plugins/slack/package.json" with { type: "json" };
import slackConnector from "../plugins/slack-connector/package.json" with { type: "json" };
import telegram from "../plugins/telegram/package.json" with { type: "json" };

import { join } from "node:path";
import { validateManifest, type PluginManifest } from "../core/plugin-manifest";
import { digestPluginFolder } from "../infra/plugin-sources";
import { COMPILED, releaseShare } from "../infra/release";
import type { InstalledHarness } from "./agents";
import type { LegacyBotRows } from "../infra/legacy-bot-rows";
import { legacyContext, type LegacyGrant } from "./plugin-host";
import type { SigninFacts } from "../core/signin-facts";
import { VERSION } from "./version";

/** The digests of the bundled plugins' files, by id, as the release build computed them (`--define`); none from source. */
declare const HOUSEHOLD_BUNDLED_PLUGIN_FILES: string;

/**
 * The digest of bundled plugin `id`'s files: the release build's (it has no source folder), else its folder's here
 * (running from a checkout); "unknown" when neither can be had.
 */
export function bundledFiles(id: string): string {
  if (typeof HOUSEHOLD_BUNDLED_PLUGIN_FILES === "string") {
    const known: unknown = JSON.parse(HOUSEHOLD_BUNDLED_PLUGIN_FILES);
    const digest = known && typeof known === "object" ? (known as Record<string, unknown>)[id] : undefined;
    return typeof digest === "string" ? digest : "unknown";
  }
  try { return digestPluginFolder(join(import.meta.dir, "..", "plugins", id)); } catch { return "unknown"; }
}

/**
 * Bundled plugin `id`'s folder (`src/plugins/<id>/`), where its harness's image context is: a checkout's; none in a
 * release (`compiled`), whose binary holds no such folder and whose images are pinned by the lock, by name.
 */
export const bundledFolder = (id: string, compiled = COMPILED): (() => string) | undefined => (compiled ? undefined : () => join(import.meta.dir, "..", "plugins", id));

/** Where bundled plugin `id`'s skills' paths are read from (`BundledPlugin.guestRoot`): the release's share, or its folder here. */
export const bundledGuestRoot = (id: string, compiled = COMPILED): string => (compiled ? join(releaseShare(), "plugins", id) : join(import.meta.dir, "..", "plugins", id));

/** A plugin Household ships: its manifest (package.json's value) and how to load its daemon entry. */
export interface BundledPlugin {
  manifest: unknown;
  load: () => Promise<unknown>;
  /**
   * The digest of its files (`src/plugins/<id>/`, sorted): with the version, its build (p4-design.md §3.7), so two dev
   * builds of one version are told apart. None: unknown.
   */
  files?: () => string;
  /**
   * Its folder (`src/plugins/<id>/`), where a harness's image context is (`provides.harnesses[].image.context`): a
   * checkout builds the image there, a release pulls it by the digest its lock pins. None: it has no harness.
   */
  folder?: () => string;
  /**
   * The folder its skills' paths (`household.guest.skills`) are inside: its own (`src/plugins/<id>/`) in a checkout, the
   * release's copy of them (`share/plugins/<id>/`, scripts/build-release.ts) in a release (a mount needs real files).
   */
  guestRoot?: () => string;
  /**
   * Its programs' scripts (`household.processes`), by program id: each a literal text import
   * (`() => import("../plugins/<id>/driver.py", { with: { type: "text" } })`), so a release's binary carries it and it is
   * never transpiled (D-69). Read once as it is turned on.
   */
  scripts?: Readonly<Record<string, () => Promise<unknown>>>;
  /**
   * The release it first shipped in, when its id was free for local plugins before (Claude Code's: 0.25.0): while a local
   * plugin of its id from an older Household is still installed, it can't start (app/plugin-inherited.ts).
   */
  since?: string;
}

/**
 * The plugins Household ships. Their messengers' kinds and platforms are offered in this order, before core's (Telegram's
 * first, then the HTTP endpoint's and Slack's, as before they were plugins: a new channel's kind and an owner's platform
 * default to Telegram's); the rest by id.
 */
export const bundledPlugins = (): readonly BundledPlugin[] => [
  { manifest: telegram, load: () => import("../plugins/telegram/daemon.ts"), files: () => bundledFiles("telegram"), guestRoot: () => bundledGuestRoot("telegram") },
  { manifest: httpChannel, load: () => import("../plugins/http-channel/daemon.ts"), files: () => bundledFiles("http-channel"), guestRoot: () => bundledGuestRoot("http-channel") },
  { manifest: slack, load: () => import("../plugins/slack/daemon.ts"), files: () => bundledFiles("slack"), guestRoot: () => bundledGuestRoot("slack") },
  { manifest: google, load: () => import("../plugins/google/daemon.ts"), files: () => bundledFiles("google"), guestRoot: () => bundledGuestRoot("google") },
  { manifest: microsoft, load: () => import("../plugins/microsoft/daemon.ts"), files: () => bundledFiles("microsoft"), guestRoot: () => bundledGuestRoot("microsoft") },
  { manifest: memory, load: () => import("../plugins/memory/daemon.ts"), files: () => bundledFiles("memory"), guestRoot: () => bundledGuestRoot("memory") },
  { manifest: cron, load: () => import("../plugins/cron/daemon.ts"), files: () => bundledFiles("cron"), guestRoot: () => bundledGuestRoot("cron") },
  { manifest: inbox, load: () => import("../plugins/inbox/daemon.ts"), files: () => bundledFiles("inbox"), guestRoot: () => bundledGuestRoot("inbox") },
  // Its program `inbox` (inbox-mail.py) a literal text import: the release's binary carries it, never transpiled. Plugin
  // `mail` from the release that ships it: a local plugin of that id from an older Household left its section behind.
  { manifest: mail, load: () => import("../plugins/mail/daemon.ts"), files: () => bundledFiles("mail"), guestRoot: () => bundledGuestRoot("mail"), since: "0.26.0", scripts: { inbox: () => import("../plugins/mail/inbox-mail.py", { with: { type: "text" } }) } },
  { manifest: slackConnector, load: () => import("../plugins/slack-connector/daemon.ts"), files: () => bundledFiles("slack-connector"), guestRoot: () => bundledGuestRoot("slack-connector") },
  { manifest: preview, load: () => import("../plugins/preview/daemon.ts"), files: () => bundledFiles("preview"), guestRoot: () => bundledGuestRoot("preview") },
  // Off by default (p4-design.md §5.3): its accounts hold GitHub App private keys, so it is the owner's to turn on.
  { manifest: githubApp, load: () => import("../plugins/github-app/daemon.ts"), files: () => bundledFiles("github-app"), guestRoot: () => bundledGuestRoot("github-app") },
  // A harness: its image's folder in a checkout (built there, or checked against the release tag); a release pulls it
  // by the lock's digest, by its name, with no folder at all (app/harness-images.ts `harnessImageOf`).
  { manifest: claudeCode, load: () => import("../plugins/claude-code/daemon.ts"), files: () => bundledFiles("claude-code"), guestRoot: () => bundledGuestRoot("claude-code"), since: "0.25.0", ...withFolder("claude-code") },
  // Plugin `codex` from the same release: a v0.23.1 local plugin of that id left its section behind (`since`).
  { manifest: codex, load: () => import("../plugins/codex/daemon.ts"), files: () => bundledFiles("codex"), guestRoot: () => bundledGuestRoot("codex"), since: "0.25.0", ...withFolder("codex") },
  // Household's Claude sign-ins (P6.8): their store and facts are core's (`LEGACY_GRANTS["claude-signin"]`), its VMs boot
  // Claude Code's image whatever that harness's state.
  // Bundled from the release that ships P6.8 (`since`): a local plugin of this id an older Household allowed blocks it.
  { manifest: claudeSignin, load: () => import("../plugins/claude-signin/daemon.ts"), files: () => bundledFiles("claude-signin"), guestRoot: () => bundledGuestRoot("claude-signin"), since: "0.28.0" },
  // Household's ChatGPT sign-ins (P6.9): their store and facts are core's (`LEGACY_GRANTS["codex-chatgpt"]`), its VMs boot
  // Codex's image whatever that harness's state. Bundled from the same release (`since`).
  { manifest: codexChatgpt, load: () => import("../plugins/codex-chatgpt/daemon.ts"), files: () => bundledFiles("codex-chatgpt"), guestRoot: () => bundledGuestRoot("codex-chatgpt"), since: "0.28.0" },
];

/** `folder` of bundled plugin `id`, when this Household has its folder (a checkout). */
function withFolder(id: string): Pick<BundledPlugin, "folder"> {
  const folder = bundledFolder(id);
  return folder ? { folder } : {};
}

/**
 * What a plugin keeps from before it was one, by its id: tables it may name though they are not `p_<id>__*` (when its
 * manifest lists them), other schema objects of those (their triggers, indexes), and workspace features it may describe.
 * Granted here only, never by a manifest. Once granted, core never writes those tables again (P3.6): a trigger the plugin
 * hangs on one would run inside core's statement, where the storage guard judges nothing (infra/plugin-sql.ts).
 */
export const LEGACY_GRANTS: Readonly<Record<string, LegacyGrant>> = {
  // The HTTP channel's workspace switch, named as household.yaml has always had it (p3-design.md §5.3: no migration).
  "http-channel": { features: ["httpChannels"] },
  // Bots' memory, as Household kept it before it was a plugin (p3-design.md §6): its tables (their names kept, D7), the
  // triggers that keep its search index, its context tag (Household's own, `MEMORY_TAG`, which stays reserved), and the
  // owner's API paths it had, answered by its routes for one more release.
  memory: {
    tables: ["pet_memory", "pet_memory_history", "pet_memory_search"],
    objects: ["memory_insert", "memory_update", "memory_delete"],
    tag: "household-memory",
    // TODO(v0.22.0): drop this alias of the old /memory paths: they answer for the one release memory became a plugin
    // in (v0.21.0, p3-design.md §12), the web and the CLI using the plugin's paths already.
    botRoutes: [{ from: "memory", to: "plugins/memory/entries" }],
  },
  // Scheduled tasks, as Household kept them before they were a plugin (p5-design.md §4.2, §5.2): their tables (their names
  // kept) with their indexes, the household's timezone they were last planned in, their skill's name, the origin of the
  // turns they start (`cron`: held while the plugin is off, and the scheduled turns it may start, registry grant
  // `bot-turns`), where their rows from before turn targets are (`adoptFrom`), and the owner's API paths they had,
  // answered by its routes for one more release.
  cron: {
    tables: ["cron_jobs", "cron_runs", "cron_events"],
    objects: ["cron_due", "cron_pet", "cron_runs_job", "cron_events_job"],
    kv: { keys: ["cron.timezone"] },
    skills: ["household-schedule"],
    origins: ["cron"],
    grants: ["bot-turns"],
    adoptFrom: { table: "cron_jobs", house: "house", bot: "pet", target: "target" },
    // A bot's tasks with their runs and events: releases through v0.24.0 read them by name, so core deletes them at the
    // bot's deletion, the plugin on or off, and counts them among what a deletion leaves (P5.4 review, H1, H2).
    botRows: [{ table: "cron_jobs", house: "house", bot: "pet", key: "id", dependents: [{ table: "cron_runs", column: "job" }, { table: "cron_events", column: "job" }] }],
    // Runs releases through v0.24.0 take as still running. Only an active plugin brings them in line (as it is turned
    // off, and at a stop); one whose message ended while it was off or failed stays unfinished, so while it is not on,
    // status and doctor say to turn it on, and check it activated, before a downgrade (re-review M7).
    unfinished: { table: "cron_runs", column: "status", values: ["received", "dispatching", "delivered"] },
    // TODO(v0.26.0): drop this alias of the old /crons paths: they answer for the one release scheduled tasks became a
    // plugin in (v0.25.0), the web and the CLI using the plugin's paths already.
    botRoutes: [{ from: "crons", to: "plugins/cron/tasks" }],
  },
  // Inboxes, as Household kept them before they were a plugin (p5-design.md §4.3, §5.2): the events' journal (its tables,
  // their names kept, with their indexes and the triggers that keep its search index), each inbox's polling state (read
  // and listed, written only through `ctx.inbox.save`, bound to the inbox's incarnation) and the former names bots may
  // still use (read only: a state migration writes them), the workspace switch household.yaml has always had (`inboxes`: core still reads it for what it decides of
  // inbox events, so it is kept listed and writable while the plugin is off; it gates the plugin's tools, a workspace's
  // bots only, and its section of the instructions), the origin of the messages it queues for bots (`inbox`: held while
  // the plugin is off or failed, released as one catch-up digest per place), and the registry grant to be the inboxes'
  // one consumer (`inbox-delivery`), and the http family of source kinds, reserved for it. A deleted bot's audience rows
  // go at its deletion, core's (`SqliteStore.forgetBot`): releases through v0.25 read them by name.
  inbox: {
    tables: ["inbox_events", "inbox_event_pets", "inbox_event_search"],
    objects: ["inbox_events_received", "inbox_events_occurred", "inbox_events_source", "inbox_event_pet", "inbox_event_insert", "inbox_event_delete"],
    kv: { prefixes: ["house.inboxes.v1."], keys: ["inboxes.renames.v1"], readOnly: ["house.inboxes.v1.", "inboxes.renames.v1"] },
    features: ["inboxes"],
    toolSwitch: "inboxes",
    promptSwitch: "inboxes",
    // Its section where Household's Inbox section stood, before the other plugins': the instructions as they were.
    promptFirst: true,
    origins: ["inbox"],
    grants: ["inbox-delivery"],
    // The http family of source kinds household.yaml has always held: core read them until P5.6; no other id provides one.
    inboxSources: ["rss", "health", "json-watch", "http", "grafana", "datadog"],
  },
  // Telegram, as Household kept it before it was a plugin (p4-design.md §4.10, §7.1): its records of each bot's offset
  // and each chat's threads, topics and widgets (`telegram.<bot>.…`), adopted in place; and the inbox source kind core
  // read until P5.7 (a bot's updates, `telegram-bot`), reserved for it (p5-design.md §5.4).
  // TODO(v0.23.0): drop HOUSEHOLD_TELEGRAM_API (a test server for the Bot API) and the old setup paths: the variable stands
  // for its outbound override, and /api/onboarding/telegram… for its setup's wait, for the one release Telegram became a
  // plugin in (v0.22.0, p4-design.md §2.2, §4.1), the web and the CLI using the plugin's paths already.
  telegram: {
    kv: { prefixes: ["telegram."] },
    originEnv: [{ name: "HOUSEHOLD_TELEGRAM_API", host: "api.telegram.org" }],
    ownRoutes: [{ from: "onboarding/telegram", to: "plugins/telegram/setup/watch" }],
    inboxSources: ["telegram-bot"],
  },
  // Slack's messenger, as Household kept it before it was a plugin (p4-design.md §4.11, §7.1): its records of each chat's
  // threads, cards and reactions (`slack.<team>.<chat>.…`) and of each bot's events seen (`slack.<team>.<bot>.seen`),
  // adopted in place. Not the Slack connector's record (`house.connectors.slack.v1`): that is plugin slack-connector's.
  slack: { kv: { prefixes: ["slack."] } },
  // The harnesses' names that were core's, reserved for the plugins they became (p6-design.md §2.1, D1): no other id may
  // provide one. Claude Code's plugin provides its own (P6.6), Codex's its own (P6.7).
  "claude-code": { harnesses: ["claude-code-tmux"] },
  codex: { harnesses: ["codex-app-server"] },
  // Claude sign-ins (p68-design.md §2.1, P6.8): the shipped facts of its key source, which core stores and checks whatever
  // plugin is installed, on, off, failed or overridden: its folder and files with their schemas, its marker, code, pinned
  // link, commands and words (plugins/claude-signin/facts.ts). Only the bundled plugin of this id runs the source.
  // Its provider and where its tokens may go (Claude Code's wire and its connectors' proxy) are said here.
  "claude-signin": { signinSource: { ...CLAUDE_SIGNIN, provider: "anthropic", hosts: Object.freeze(["api.anthropic.com", "mcp-proxy.anthropic.com"]) } satisfies SigninFacts },
  // ChatGPT sign-ins (p68-design.md §5, P6.9): the shipped facts of its key source, which core stores and checks whatever
  // plugin is installed, on, off, failed or overridden: its folder and file with its strict reading, its marker, device
  // page and code, exchange command, what older releases left, and words (plugins/codex-chatgpt/facts.ts). Only the
  // bundled plugin of this id runs the source. Its provider and where its tokens may go (Codex's wire) are said here.
  "codex-chatgpt": { signinSource: { ...CODEX_CHATGPT, provider: "openai", hosts: Object.freeze(["chatgpt.com"]) } satisfies SigninFacts },
  // Microsoft To Do, as Household kept it before it was a plugin (p4-design.md §3.4, §7.1): its connections' list (its
  // tokens, adopted in place; their bots and access are Household's records'), and the variable that names another OAuth
  // client (a source build's). No lock keys: none of its changes holds one. Its bots' tools keep their names: they are
  // made from its kind.
  microsoft: {
    kv: { keys: ["house.connectors.microsoft.v1"] },
    env: ["HOUSEHOLD_MICROSOFT_CLIENT_ID"],
  },
  // Google, as Household kept it before it was a plugin (p4-design.md §3.4, §3.7, §7.1): its connections' list (its
  // tokens, adopted in place; their bots and access are Household's records'), the variables that name another OAuth
  // client (a source build's), and its drafts' lock keys (`gmail-draft:<account>/<draft>`), kept byte for byte so a draft
  // waiting since before still blocks a second card. Its bots' tools keep their names: they are made from its kind.
  google: {
    kv: { keys: ["house.connectors.google.v1"] },
    env: ["HOUSEHOLD_GOOGLE_CLIENT_ID", "HOUSEHOLD_GOOGLE_CLIENT_SECRET"],
    lockPrefixes: ["gmail-draft:"],
  },
  // The Slack connector, as Household kept it before it was a plugin (p4-design.md §3.4, §7.1, D12: a plugin of its own,
  // apart from the Slack messenger): its connections' list (users' tokens, rotating ones' refresh tokens, adopted in
  // place; their bots and access are Household's records'), and the variable that names another Slack app (a source
  // build's). No lock keys: none of its changes holds one. Its bots' tools keep their names: they are made from its kind.
  "slack-connector": {
    kv: { keys: ["house.connectors.slack.v1"] },
    env: ["HOUSEHOLD_SLACK_CLIENT_ID"],
  },
  // Mailboxes as inbox sources, as Household read them before they were a plugin (p5-design.md §4.4, P5.9a): the kinds
  // `imap` and `pop3` household.yaml has always held, reserved for it (core read them until P5.9; no other id provides
  // one), and its programs (`process`, the registry's alone: no local plugin, one added with --override included, runs
  // programs). Email connections (the Mail connector) are still Household's own, not this plugin's.
  mail: {
    inboxSources: ["imap", "pop3"],
    grants: ["process"],
  },
  // HTTP previews, as Household had them before they were a plugin (p5-design.md §4.5, D13, m1): the workspace switch
  // household.yaml has always had (`preview`, still read by core's preview kind alone, which admits a request by it, so
  // it gates none of the plugin's tools: a bot's sideworkers keep them) and that its section of the instructions follows,
  // as it did; and the registry grant to ask the owner for previews, core's owner-request kind. The card, the listener,
  // the dial into the VM and every check stay core's; its tools keep their names (`preview_*`).
  preview: {
    features: ["preview"],
    promptSwitch: "preview",
    grants: ["owner-requests"],
    ownerRequests: ["preview"],
  },
};

/** Every plugin's legacy bot rows Household's registry names (`LegacyGrant.botRows`): what the records delete and count. */
export const legacyBotRows = (grants: Readonly<Record<string, LegacyGrant>> = LEGACY_GRANTS): LegacyBotRows[] => Object.values(grants).flatMap((grant) => grant.botRows ?? []);

/**
 * The bundled plugins' harnesses as their manifests name them, off (no code of theirs runs here): what the CLI and a
 * daemon whose plugins have not started know of them, so their names, providers and reserved variable names count all
 * the same (p6-design.md §2.1: installed, on or off).
 */
export function bundledHarnesses(bundled: readonly BundledPlugin[] = bundledPlugins()): InstalledHarness[] {
  return bundled.flatMap((each) => {
    const manifest = bundledManifest(each);
    return (manifest?.provides.harnesses ?? []).map((harness) => ({ name: harness.name, plugin: manifest!.id, pluginLabel: manifest!.label, on: false, providers: harness.providers, reservedEnv: harness.reservedEnv ?? [], envNames: harness.envNames, files: harness.files, ...(harness.placeholders ? { placeholders: harness.placeholders } : {}) }));
  });
}

/** Bundled plugin `each`'s manifest, validated as the host validates it (with what it keeps from before); undefined when it fails. */
export function bundledManifest(each: BundledPlugin): PluginManifest | undefined {
  const id = (each.manifest as { household?: { id?: unknown } } | undefined)?.household?.id;
  const legacy = typeof id === "string" && Object.hasOwn(LEGACY_GRANTS, id) ? LEGACY_GRANTS[id] : undefined;
  try { return validateManifest(each.manifest, { version: VERSION, reservedIds: new Set(), bundled: true, ...legacyContext(legacy, true) }); } catch { return undefined; }
}
