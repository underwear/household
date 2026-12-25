import { WorkspaceSideworkers, PendingSideworkerRow } from "./components/bot-sideworkers";
import { routeOf } from "./router";
import { withWorkers } from "./components/bot-state";
import { WorkspaceOverviewPage } from "./components/workspace-overview";
import { BotsPage } from "./components/bots";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { web, webChat } from "../src/channel-adapters/web/kind";
import { telegram, telegramPrivate } from "../src/plugins/telegram/kind.ts";
import type { WorkspaceView, BotView, ChannelKindView, ChannelView } from "./api";
import { ChannelsPage } from "./components/channels";
import { OwnerDialog } from "./components/owners";
import { BotChannels, homeChoices, placing, saveHome } from "./components/bot-channels";
import { BotDetailPage, RemoveBotDialog } from "./components/bot-detail";
import { DeleteWorkspaceDialog } from "./components/workspace";
import { retryBody } from "./components/workspaces";
import { botPath } from "./router";
import { Shell } from "./components/shell";

test("joining and leaving a channel: who stays the default", () => {
  expect(placing({ pets: [], default: null }, "owl", true)).toEqual({ pets: ["owl"], default: null }); // alone: the default by being alone
  expect(placing({ pets: ["cat"], default: null }, "owl", true)).toEqual({ pets: ["cat", "owl"], default: "cat" }); // the one there already
  expect(placing({ pets: ["cat", "dog"], default: "dog" }, "owl", true)).toEqual({ pets: ["cat", "dog", "owl"], default: "dog" });
  expect(placing({ pets: ["cat", "owl", "dog"], default: "owl" }, "owl", false)).toEqual({ pets: ["cat", "dog"], default: "cat" }); // hands it on
  expect(placing({ pets: ["cat", "owl"], default: "owl" }, "owl", false)).toEqual({ pets: ["cat"], default: null });
  expect(placing({ pets: ["cat", "owl", "dog"], default: "dog" }, "owl", false)).toEqual({ pets: ["cat", "dog"], default: "dog" });
});

const owl: BotView = { name: "owl", title: "Owl", ownTitle: "Owl", display: "🦉 Owl", emoji: "🦉", ownEmoji: "🦉", aliases: [], agent: "a", model: "m", settings: {}, mode: null, key: "k", problem: null, state: "running" };
const cat: BotView = { ...owl, name: "cat", title: "Cat", ownTitle: null, display: "🐈 Cat", emoji: "🐈" };
const channel = (chat: string, pets: string[], first: string | null) => ({ id: `0.${chat}`, kind: "telegram-private", platform: "telegram", label: "Telegram Bot DM (threaded)", name: chat, ownName: chat, note: null, fields: {}, secrets: {}, shown: {}, chat, pets, default: first, forwardGeneral: false, problem: null });
const house: WorkspaceView = { name: "work", allow: [], owners: [], pets: [owl, cat], channels: [channel("home", ["owl", "cat"], "cat"), channel("lab", [], null)] };
const capacity = { host: { cpus: 10, memoryMiB: 32768 }, houses: [house] };

test("a bot's page: tabs by path and Channels without a notification-like counter", () => {
  expect(botPath("work", "owl")).toBe("/workspaces/work/bots/owl");
  expect(botPath("work", "owl", "tasks")).toBe("/workspaces/work/bots/owl/tasks");
  const page = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(page).toContain('<a href="/workspaces/work/bots/owl" class="tab current" aria-current="page">Overview</a>');
  expect(page).toContain('<a href="/workspaces/work/bots/owl/channels" class="tab">Channels</a>');
  expect(page).toContain('<a href="/workspaces/work/bots/owl/harness" class="tab">Harness</a>');
  expect(page).toContain('<button type="button" class="btn">Logs</button>'); // a panel from the header, beside Console
  expect(page).not.toContain('href="/workspaces/work/bots/owl/logs"');
  expect(page).toContain(">Scheduled tasks</span>"); // the overview's tiles: next and last run in one
  expect(page).toContain('<a href="/workspaces/work/bots/owl/resources" class="stat">'); // its CPU, RAM and disk now
  expect(page).not.toContain("Last run");
  expect(page).toContain("Remove bot");
  const tasks = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} tab="tasks" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(tasks).toContain("Scheduled tasks");
  expect(tasks).not.toContain("Remove bot");
});

test("a bot's channels: a switch each, the default marked, Make default where it shares a channel", () => {
  const html = renderToStaticMarkup(<BotChannels house={house} pet={owl} platforms={[]} refresh={async () => {}} notify={() => {}} />);
  expect(html.match(/role="switch"/g)).toHaveLength(2);
  expect(html).toContain('aria-checked="true" aria-label="Owl in home · Telegram Bot DM (threaded)"');
  expect(html).toContain('aria-checked="false" aria-label="Owl in lab · Telegram Bot DM (threaded)"');
  expect(html).toContain(">Make default<"); // cat is the default in home
  expect(html).toContain('<span class="chip-note">default</span>'); // on cat's chip
  expect(html).toContain("No bots yet"); // lab
});

test("bot actions offer Restart and provide an Environment tab", () => {
  const page = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(page).toContain('>Restart</button>');
  expect(page).not.toContain('>Environment</button>');
  expect(page).toContain('href="/workspaces/work/bots/owl/environment" class="tab">Environment</a>');
});

test("restarting asks how: let the harness save its work first (the default), or now", async () => {
  const { RestartDialog } = await import("./components/bots");
  const html = renderToStaticMarkup(<RestartDialog house="work" pet={owl} onClose={() => {}} onRestarted={() => {}} />);
  expect(html).toContain("Let it save its work first");
  expect(html).toContain('checked="" value="notify"');
  expect(html).toContain(">Restart</button>");
  expect(html.match(/<button/g)).toHaveLength(2); // Cancel and Restart: one way out, one way on
  expect(html).toContain("Asks the harness to wrap up; restarts when done or after 3 min.");
});

test("restarting or disabling a bot whose harness is not running says nothing is asked or waited for, as the CLI does", async () => {
  const { RestartDialog, DisableDialog } = await import("./components/bots");
  const restart = renderToStaticMarkup(<RestartDialog house="work" pet={owl} onClose={() => {}} onRestarted={() => {}} running={false} />);
  expect(restart).toContain("Its harness is not running, so nothing is asked and nothing waits: it restarts at once.");
  expect(restart).not.toContain("Asks the harness to wrap up");
  const disable = renderToStaticMarkup(<DisableDialog house="work" pet={owl} onClose={() => {}} onDisabled={() => {}} running={false} />);
  expect(disable).toContain("Its harness is not running, so nothing is asked and nothing waits: it stops at once.");
});

test("a bot's Skills tab: its personal ones to edit, and a line to the workspace's and Household's", () => {
  const html = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} tab="skills" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(html).toContain('href="/workspaces/work/bots/owl/skills" class="tab current"');
  expect(html).toContain('<h2 class="h2">Personal</h2>'); // its own, edited here
  expect(html).toContain('href="/workspaces/work/skills" class="text-link">the shared and the built-in skills</a>'); // the others are on the workspace's page
  expect(html.match(/<h1/g)).toHaveLength(1); // a tab under the bot's title, not a page of its own
});

test("a bot's lifecycle: Disable is on its Overview, a disabled bot says so above every tab with Enable", () => {
  const on = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(on).toContain(">AGENTS.md</a>"); // the tab: CLAUDE.md or AGENTS.md, by the harness
  expect(on).toContain("Disable bot");
  expect(on).not.toContain('class="bot-off"');
  const off = { ...owl, enabled: false, state: "disabled" };
  const tasks = renderToStaticMarkup(<BotDetailPage house={{ ...house, pets: [off, cat] }} pet={off} tab="tasks" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(tasks).toContain('class="bot-off"');
  expect(tasks).toContain(">Enable</button>");
  expect(tasks).toMatch(/<button type="button" class="btn" disabled="">Restart<\/button>/);
});

test("a bot that cannot run as configured says so on its card and its page: unavailable, or on its last working settings", () => {
  const off: BotView = { ...owl, state: "unavailable", problem: "unknown harness 'tester' (known harnesses: claude-code-tmux)", availability: { state: "unavailable", needs: "harness", reason: "unknown harness 'tester' (known harnesses: claude-code-tmux)" } };
  const last: BotView = { ...cat, problem: "unknown model 'opus-typo'", availability: { state: "last-working", needs: "model", reason: "unknown model 'opus-typo'" } };
  const unready: BotView = { ...owl, name: "dot", state: "unavailable", availability: { state: "unavailable", needs: "key", reason: "key 'sub': Claude sign-in is not signed in (no token)" } };
  const cards = renderToStaticMarkup(<BotsPage house={{ ...house, pets: [off, last, unready] }} ask={() => {}} save={async () => {}} agents={[]} capacity={capacity} />);
  expect(cards).toContain('<span class="dot danger"></span>Unavailable');
  expect(cards).toContain('<span class="error">Unavailable: needs its harness. It is stopped; its messages, memory and grants are kept, and it starts again once this is fixed.</span>');
  expect(cards).toContain('<span class="caution">Runs on its last working settings: its model as configured is wrong. Fix it to run as configured.</span>');
  // No problem of its own in the config: the reason is said with it.
  expect(cards).toContain("Unavailable: needs its key: key &#x27;sub&#x27;: Claude sign-in is not signed in (no token). It is stopped;");
  const page = renderToStaticMarkup(<BotDetailPage house={{ ...house, pets: [off, cat] }} pet={off} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(page).toContain('<p class="error" role="status">Unavailable: needs its harness.');
});

test("a paused workspace says so above each of its pages and its bots', and why", () => {
  const view: WorkspaceView = { name: "work", allow: [], owners: [], channels: [], pets: [owl] };
  const shell = (house: WorkspaceView, path: string) => renderToStaticMarkup(
    <Shell me={{} as never} houses={[house, { ...view, name: "home" }]} house={house.name} pet={path.includes("/bots/") ? "owl" : undefined} path={path} theme="dark" onToggleTheme={() => {}} onSignOut={() => {}} onNewWorkspace={() => {}}>{null}</Shell>,
  );
  const reason = "an owner on telegram: '@oleg' is not a Telegram user id";
  for (const path of ["/workspaces/work", "/workspaces/work/network", botPath("work", "owl")]) {
    expect(shell({ ...view, paused: reason }, path)).toContain(`<div class="banner danger" role="status">This workspace is paused: ${reason.replace(/'/g, "&#x27;")}. Its bots wait; fix it and it starts.</div>`);
  }
  // One that runs, or another workspace, shows nothing of it.
  expect(shell(view, "/workspaces/work")).not.toContain("is paused");
  expect(shell({ ...view, name: "home" }, "/workspaces/home")).not.toContain("is paused");
});

test("a bot's Harness tab: what runs it, saved together; nothing to save until something changes", async () => {
  const { BotHarness } = await import("./components/bot-harness");
  const agents = [{ name: "a", models: ["m"], defaultModel: "m", providers: ["anthropic"], modes: [] }] as never;
  const html = renderToStaticMarkup(<BotHarness house="work" pet={owl} agents={agents} keys={[]} refresh={async () => {}} notify={() => {}} />);
  for (const label of [">Harness<", ">Key<", ">Model<", ">Reasoning effort<"]) expect(html).toContain(label);
  expect(html).toContain('<button type="submit" class="btn primary" disabled="">Save</button>');
  expect(html).not.toContain("Saving restarts");
});

test("sideworker detail identifies its parent and offers only readable runtime tabs and close", () => {
  const worker = { ...owl, name: "sw-test", title: "sw-test", sideworker: { parent: "owl", cwd: "/home/agent/projects/demo" } };
  const ownWorkspace = { ...house, pets: [...house.pets, worker] };
  const html = renderToStaticMarkup(<BotDetailPage house={ownWorkspace} pet={worker} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(html).toContain("Sideworker of");
  expect(html).toContain('/home/agent/projects/demo');
  expect(html).toContain("Close sideworker");
  expect(html).toContain('href="/workspaces/work/sideworkers" class="stat"'); // its parent's tile: to the workspace's Sideworkers
  expect(html).not.toContain('class="btn danger">'); // closing is at the foot of Overview, not in the header
  for (const action of ["Edit bot", "Disable bot", "Remove bot", "Scheduled tasks", ">Environment</a>", ">AGENTS.md</a>", ">Harness</a>", ">Restart</button>"]) expect(html).not.toContain(action);
  for (const tab of ["Skills", "Memory", "Resources"]) expect(html).toContain(`>${tab}</a>`);
  const forged = renderToStaticMarkup(<BotDetailPage house={ownWorkspace} pet={worker} tab="tasks" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(forged).not.toContain("Scheduled tasks");
  // Its parent has no Sideworkers tab: a tile on its Overview counts them and leads to the workspace's page.
  const parent = renderToStaticMarkup(<BotDetailPage house={ownWorkspace} pet={owl} agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(parent).not.toContain(">Sideworkers<span");
  expect(parent).not.toContain('href="/workspaces/work/bots/owl/sideworkers"');
  expect(parent).toMatch(/href="\/workspaces\/work\/sideworkers" class="stat">.*Sideworkers.*<span class="stat-value">1<\/span><span class="stat-sub">1 running<\/span>/);
  expect(routeOf("/workspaces/work/bots/owl/sideworkers")).toEqual({ page: "redirect", to: "/workspaces/work/sideworkers" });
});


test("a worker awaiting cleanup stays visible with a retry action, without its VM size", () => {
  const html = renderToStaticMarkup(<PendingSideworkerRow worker={{ house: "work", name: "sw-retry", parent: "owl", cwd: "/home/agent/work", cpus: 2, memoryMiB: 1024, createdAt: 1, closing: true }} parent={null} onRetry={() => {}} />);
  expect(html).toContain("sw-retry");
  expect(html).toContain("Cleanup pending");
  expect(html).toContain("it still holds its share of the workspace&#x27;s budget");
  expect(html).toContain("Retry close");
  expect(html).not.toContain("vCPU");
  expect(html).not.toContain('href=');
});

test("sideworkers sit under the bot that started them, not beside it as bots", () => {
  const worker = { ...owl, name: "sw-test", title: "sw-test", sideworker: { parent: "owl", cwd: "/home/agent/projects/demo" } };
  const ownWorkspace = { ...house, pets: [worker, ...house.pets] };
  const order = withWorkers(ownWorkspace.pets).map((pet) => pet.name);
  expect(order.indexOf("sw-test")).toBe(order.indexOf("owl") + 1);
  const overview = renderToStaticMarkup(<WorkspaceOverviewPage house={ownWorkspace} agents={[]} />);
  expect(overview).toContain('<span class="sideworker-branch" aria-hidden="true">↳</span>');
  expect(overview).toMatch(/href="\/workspaces\/work\/sideworkers" class="stat">.*<span class="stat-value">1<\/span>/); // the workspace's tile
  const cards = renderToStaticMarkup(<BotsPage house={ownWorkspace} ask={() => {}} save={async () => {}} agents={[]} capacity={capacity} />);
  expect(cards).not.toContain('href="/workspaces/work/bots/sw-test"');
  expect(cards).toContain("1 sideworker");
});

test("a workspace's Sideworkers page lists them in one list, each with the bot that started it", () => {
  const worker = { ...owl, name: "sw-test", title: "sw-test", sideworker: { parent: "owl", cwd: "/home/agent/projects/demo" } };
  const html = renderToStaticMarkup(<WorkspaceSideworkers house={{ ...house, pets: [...house.pets, worker] }} refresh={async () => {}} />);
  expect(html).toContain('<h2 class="h2">Running</h2>');
  expect(html).toContain(">Started by<");
  expect(html).toContain('<a href="/workspaces/work/bots/owl" class="row-link ellipsis">'); // the bot that started it
  expect(html).toContain('href="/workspaces/work/bots/sw-test"');
  expect(html).toContain(">Close…</button>");
  expect(renderToStaticMarkup(<WorkspaceSideworkers house={house} refresh={async () => {}} />)).toContain("None running.");
});

test("a bot's Lifecycle tab, after AGENTS.md: its schedule, notice and both messages, the defaults filled in", () => {
  const nightly = { ...owl, lifecycle: { enabled: true, every: "daily" as const, at: "04:00", notice: 5 } };
  const page = renderToStaticMarkup(<BotDetailPage house={house} pet={nightly} tab="lifecycle" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(page.indexOf(">AGENTS.md</a>")).toBeLessThan(page.indexOf(">Lifecycle</a>"));
  expect(page).toContain('href="/workspaces/work/bots/owl/lifecycle" class="tab current" aria-current="page">Lifecycle</a>');
  expect(page).toContain("Restarts every day at 04:00");
  expect(page).toContain('value="04:00"');
  expect(page).toContain("Shutdown message");
  expect(page).toContain("~/work/HANDOFF.md");
  expect(page).not.toContain("Reset to default");
  // A bot without one: the defaults, switched off.
  const off = renderToStaticMarkup(<BotDetailPage house={house} pet={owl} tab="lifecycle" agents={[]} keys={[]} capacity={capacity} refresh={async () => {}} notify={() => {}} />);
  expect(off).toContain("Never restarted on a schedule.");
  expect(off).not.toContain('type="time"');
  expect(off).not.toContain("<textarea"); // its messages only while it is on
  expect(page.match(/<textarea/g)).toHaveLength(2);
  expect(routeOf("/workspaces/work/bots/owl/lifecycle")).toEqual({ page: "bot", workspace: "work", bot: "owl", tab: "lifecycle" });
});

test("removing a bot or deleting a workspace asks what becomes of the files, keeping them preselected", () => {
  const checked = (html: string, value: string) => (html.match(/<input type="radio"[^>]*>/g) ?? []).some((input) => input.includes(`value="${value}"`) && input.includes(`checked=""`));
  const bot = renderToStaticMarkup(<RemoveBotDialog house="work" pet={owl} onClose={() => {}} onRemoved={async () => {}} />);
  const workspace = renderToStaticMarkup(<DeleteWorkspaceDialog house={house} onClose={() => {}} onDeleted={async () => {}} />);
  for (const html of [bot, workspace]) {
    expect(checked(html, "keep")).toBe(true);
    expect(checked(html, "delete")).toBe(false);
    expect(html).toContain("Keep the files");
    expect(html).toContain("Delete the files");
    expect(html).toContain("memory.md");
  }
  expect(bot).toContain("Remove 🦉 Owl?");
  expect(workspace).toContain("Delete workspace work?");
  expect(workspace).toContain("Deletes 🦉 Owl, 🐈 Cat");
});

test("confirming a removal that took a bot's files says its files go too", () => {
  const vm = { house: "work", pet: "owl", state: "stopped", vm: "id:o" };
  expect(retryBody({ ...vm, deletion: { state: "needs-owner", files: "keep" } })).toContain("with the bot's memory, scheduled tasks and queued messages; its home folder is archived");
  expect(retryBody({ ...vm, deletion: { state: "needs-owner", files: "delete" } })).toContain("its home folder is deleted");
  expect(retryBody({ ...vm, deletion: { state: "needs-owner" } })).not.toContain("home folder");
});

const homeBot: BotView = { ...owl, homePlace: { channel: "c1", name: "DM", default: true } };
const channelView = (chat: string, kind: string, pets: string[], name = chat): ChannelView => ({ id: `0.${kind}.${chat}`, kind, platform: "telegram", label: "Telegram Bot DM (threaded)", name, ownName: name, note: null, fields: {}, secrets: {}, shown: {}, chat, pets, default: null, forwardGeneral: false, problem: null });
const homeHouse: WorkspaceView = { name: "work", allow: [], owners: [], pets: [homeBot], channels: [channelView("100", "telegram-private", ["owl"], "DM"), channelView("101", "telegram-private", ["owl"], "DM again"), channelView("8080", "http-endpoint", ["owl"], "Hook"), channelView("200", "telegram-private", [], "Other")] };
const homeKinds: Pick<ChannelKindView, "kind" | "oneWay" | "builtin">[] = [{ kind: "telegram-private" }, { kind: "http-endpoint", oneWay: true }, { kind: "web", builtin: true }];

test("the home select: the default as it resolves, each two-way channel the bot is in, the web chat; PATCH home; a dangling one warned", async () => {
  const choices = homeChoices(homeHouse, homeBot, homeKinds);
  expect(choices.options).toEqual([
    { value: "", label: "Default: DM" },
    { value: "100", label: "DM · Telegram Bot DM (threaded)" },
    { value: "101", label: "DM again · Telegram Bot DM (threaded)" },
    { value: "web", label: "Web chat" },
  ]); // never the HTTP endpoint, nor a channel it is not in
  expect(choices.value).toBe("");
  expect(homeChoices(homeHouse, { ...homeBot, home: "web", homePlace: { channel: "c9", name: "Web chat", default: false } }, homeKinds).options[0]).toEqual({ value: "", label: "Default" });
  const dangling = homeChoices(homeHouse, { ...homeBot, home: "200" }, homeKinds);
  expect(dangling.dangling).toBe("200");
  expect(dangling.options.at(-1)).toEqual({ value: "200", label: "200 (not available)", disabled: true });
  const tab = renderToStaticMarkup(<BotChannels house={homeHouse} pet={{ ...homeBot, home: "200" }} platforms={[]} kinds={homeKinds as never} refresh={async () => {}} notify={() => {}} />);
  expect(tab).toContain("Household&#x27;s notices go to");
  expect(tab).toContain("Notices and approvals that belong to no conversation go here: bot-to-bot messages, restarts, scheduled tasks. Ones from a conversation stay in it.");
  expect(tab).toContain("Its home is set to chat 200, which is not a two-way channel Owl is in any more");
  const original = globalThis.fetch;
  const sent: { url: string; method: string; body: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => { sent.push({ url: String(url), method: options!.method!, body: JSON.parse(options!.body as string) }); return Response.json({}); }) as typeof fetch;
    await saveHome("work", "owl", "web");
    await saveHome("work", "owl", "");
  } finally {
    globalThis.fetch = original;
  }
  expect(sent).toEqual([
    { url: "/api/houses/work/pets/owl", method: "PATCH", body: { home: "web" } },
    { url: "/api/houses/work/pets/owl", method: "PATCH", body: { home: null } },
  ]);
});

test("Add owner never offers a platform whose owner is built in (the web chat's); Channels shows the web chat as built in", () => {
  const platforms = [{ platform: web.platform, label: web.label, icon: web.icon, ownerId: web.ownerId, implicitOwner: web.implicitOwner }, { platform: telegram.platform, label: telegram.label, icon: telegram.icon, ownerId: telegram.ownerId }];
  const adding = renderToStaticMarkup(<OwnerDialog platforms={platforms} onClose={() => {}} save={async () => {}} />);
  expect(adding).toMatch(/<select[^>]*><option value="telegram" selected="">Telegram<\/option><\/select>/);
  expect(adding).not.toContain("Web chat");
  const page = renderToStaticMarkup(<ChannelsPage house={homeHouse} ask={() => {}} save={async () => {}} kinds={[webChat, telegramPrivate]} platforms={platforms} />);
  expect(page).toContain("Built in: every bot, always on.");
  expect(page).toContain('<a href="/workspaces/work/chat" class="btn small">Open</a>');
  // A bot's page opens its chat.
  const bot = renderToStaticMarkup(<BotDetailPage house={homeHouse} pet={homeBot} agents={[]} keys={[]} capacity={{ host: { cpus: 4, memoryMiB: 8192 }, houses: [homeHouse] }} refresh={async () => {}} notify={() => {}} />);
  expect(bot).toContain('<a href="/workspaces/work/chat/owl" class="btn">Chat</a>');
});

