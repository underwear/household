import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceFeatureSettings } from "./components/workspace-features";
import { FeatureRegistry } from "../src/core/house-features";
import { httpChannelsFeature } from "../src/plugins/http-channel/kind.ts";

/** The features list as `GET /api/features` gives it with the bundled plugins on (the HTTP channel's kept switch). */
const FEATURES = new FeatureRegistry(() => [{ ...httpChannelsFeature, plugin: "http-channel", botsOnly: true }]).list();
import { WorkspacePreviews, BotPreviews } from "./components/bot-previews";
import { PreviewReachSettings } from "./components/workspace-features";
import { Shell } from "./components/shell";
import { routeOf } from "./router";
import { WorkspacePage } from "./components/workspace";
import type { WorkspaceView, PreviewView } from "./api";

const house: WorkspaceView = { name: "work", allow: [], owners: [], channels: [], pets: [] };
const settings = (view: WorkspaceView) => renderToStaticMarkup(<WorkspaceFeatureSettings known={FEATURES} house={view} refresh={async () => {}} notify={() => {}} />);

test("workspace features: a switch each, with a line on what it does; one that is on leads to its own page", () => {
  const off = settings({ ...house, features: { scouts: false, preview: false, sideworkers: false, inboxes: false, httpChannels: false } });
  expect(off.match(/role="switch"/g)).toHaveLength(5);
  expect(off).toContain(">Sideworkers<");
  expect(off).toContain(">HTTP channels (beta)<");
  expect(off).toContain(">Inboxes<");
  expect(off).toContain(">HTTP previews<");
  expect(off).not.toContain("Sideworker settings"); // off: nowhere to go
  expect(off).not.toContain("Preview settings");
  expect(off).not.toContain("Who can open"); // reach lives on the Previews page now
  const on = settings({ ...house, features: { scouts: false, preview: true, sideworkers: true, inboxes: true, httpChannels: true } });
  expect(on).toContain('href="/workspaces/work/channels" class="text-link">Channels</a>');
  expect(on).toContain('href="/workspaces/work/sideworkers" class="text-link">Sideworker settings</a>');
  expect(on).toContain('href="/workspaces/work/inboxes" class="text-link">Inboxes</a>');
  expect(on).toContain('href="/workspaces/work/previews" class="text-link">Preview settings</a>');
});

test("workspace features: the list is the registry's; a plugin's switch shows with its own words, and no page of its own", () => {
  const known = [...FEATURES, { name: "notes", label: "Notes", description: "Bots keep notes across sessions.", default: true, plugin: "notes" }];
  const html = renderToStaticMarkup(<WorkspaceFeatureSettings known={known} house={{ ...house, features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: false, notes: true } }} refresh={async () => {}} notify={() => {}} />);
  expect(html.match(/role="switch"/g)).toHaveLength(6);
  expect(html).toContain(">Notes<");
  expect(html).toContain("Bots keep notes across sessions.");
  expect(html.indexOf(">Sideworkers<")).toBeLessThan(html.indexOf(">Notes<"));
  expect(renderToStaticMarkup(<WorkspaceFeatureSettings known={FEATURES} house={house} refresh={async () => {}} notify={() => {}} />).match(/role="switch"/g)).toHaveLength(5);
});

test("workspace features warn before saving: a change restarts the running bots, each between its turns", () => {
  const html = settings({ ...house, pets: [{ name: "owl", title: "Owl", ownTitle: "Owl", display: "🦉 Owl", emoji: "🦉", ownEmoji: "🦉", aliases: [], agent: "claude-code-tmux", model: "opus", settings: {}, mode: null, key: "claude", problem: null, state: "running" }], features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: false } });
  expect(html).toContain("Saving a change restarts this workspace&#x27;s running bots (1), each once it is next idle (within 10 minutes)");
  expect(html).toContain("Messages still reach them meanwhile; they show as restarting.");
});

test("preview reach: this computer only by default, addresses only for another one", () => {
  const reach = (view: WorkspaceView) => renderToStaticMarkup(<PreviewReachSettings house={view} refresh={async () => {}} notify={() => {}} />);
  const local = reach({ ...house, features: { scouts: false, preview: true, sideworkers: true, inboxes: false, httpChannels: false } });
  expect(local).toContain("This computer only");
  expect(local).not.toContain(">Listen on<"); // the default reach needs no addresses
  expect(local).toContain("Links have no login");
  const custom = reach({ ...house, features: { scouts: false, preview: true, sideworkers: true, inboxes: false, httpChannels: false }, preview: { bindAddress: "0.0.0.0", publicHost: "mac-mini.local" } });
  expect(custom).toContain(">Listen on<");
  expect(custom).toContain('value="mac-mini.local"');
});

test("a bot's previews: one list with each link, its port and state; none at all while previews are off and none open", () => {
  const active: PreviewView = { id: "p1", house: "work", pet: "owl", port: 5173, title: "Landing", status: "active", url: "http://127.0.0.1:41873/", expires_at: new Date(Date.now() + 5 * 60_000).toISOString(), requested_at: new Date().toISOString() };
  const pending: PreviewView = { id: "p2", house: "work", pet: "owl", port: 3000, title: "Docs", status: "pending", requested_at: new Date().toISOString() };
  const html = renderToStaticMarkup(<BotPreviews house="work" pet="owl" enabled initial={[active, pending]} />);
  expect(html).toContain('<h2 class="h2">Previews</h2>');
  expect(html).toContain('class="text-link mono ellipsis">http://127.0.0.1:41873/</a>');
  expect(html).toContain("min left");
  expect(html).toContain("Waiting for you in chat");
  expect(html).toContain(">Cancel</button>");
  expect(renderToStaticMarkup(<BotPreviews house="work" pet="owl" enabled />)).toContain("None open.");
  expect(renderToStaticMarkup(<BotPreviews house="work" pet="owl" enabled={false} />)).toBe("");
  expect(renderToStaticMarkup(<BotPreviews house="work" pet="owl" enabled={false} initial={[active]} />)).toContain("Landing"); // still open: still shown, to close
});

test("with sideworkers off, the workspace's Sideworkers page says so above everything, with the way back on", () => {
  const html = renderToStaticMarkup(<WorkspacePage pollBudget={async () => {}} house={{ ...house, features: { scouts: false, preview: false, sideworkers: false, inboxes: false, httpChannels: false } }} tab="sideworkers" known={{ agents: [] } as never} keys={[]} capacity={{ host: { cpus: 8, memoryMiB: 16384 } } as never} refresh={async () => {}} notify={() => {}} />);
  expect(html).toContain('<div class="bot-off" role="status">');
  expect(html).toContain("bots cannot start new ones");
  expect(html).toContain('href="/workspaces/work/settings" class="btn small">Turn on in Settings</a>');
  expect(html).not.toContain(">Running<"); // nothing under it: no workers, profiles or limits while off
  expect(html).not.toContain(">Limits<");
});

test("a workspace's Previews page: every bot's previews with whose each is, then who can open the links; off, only that it is off", () => {
  const owl = { name: "owl", title: "Owl", emoji: "🦉" } as WorkspaceView["pets"][number];
  const on = { ...house, pets: [owl], features: { scouts: false, preview: true, sideworkers: true, inboxes: false, httpChannels: false } };
  const preview: PreviewView = { id: "p1", house: "work", pet: "owl", port: 5173, title: "Landing", status: "pending", requested_at: new Date().toISOString() };
  const list = renderToStaticMarkup(<WorkspacePreviews house={on} initial={[preview]} />);
  expect(list).toContain(">Bot<");
  expect(list).toContain('<a href="/workspaces/work/bots/owl" class="row-link ellipsis">Owl</a>');
  const page = (view: WorkspaceView) => renderToStaticMarkup(<WorkspacePage pollBudget={async () => {}} house={view} tab="previews" known={{ agents: [] } as never} keys={[]} capacity={{ host: { cpus: 8, memoryMiB: 16384 } } as never} refresh={async () => {}} notify={() => {}} />);
  expect(page(on)).toContain("Who can open the links");
  const off = page({ ...on, features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: false } });
  expect(off).toContain("Bots cannot show you web apps");
  expect(off).not.toContain("Who can open the links");
  expect(routeOf("/workspaces/work/previews")).toEqual({ page: "workspace", name: "work", tab: "previews" });
});

test("the sidebar leaves out a feature the workspace has off; its address still works", () => {
  const shell = (features: WorkspaceView["features"]) => renderToStaticMarkup(
    <Shell me={{} as never} houses={[{ ...house, features }]} house="work" path="/workspaces/work" theme="dark" onToggleTheme={() => {}} onSignOut={() => {}} onNewWorkspace={() => {}}>{null}</Shell>,
  );
  const on = shell({ scouts: false, preview: true, sideworkers: true, inboxes: true, httpChannels: false });
  expect(on).toContain('href="/workspaces/work/sideworkers"');
  expect(on).toContain('href="/workspaces/work/inboxes"');
  expect(on).toContain('href="/workspaces/work/previews"');
  const off = shell({ scouts: false, preview: false, sideworkers: false, inboxes: false, httpChannels: false });
  expect(off).not.toContain('href="/workspaces/work/sideworkers"');
  expect(off).not.toContain('href="/workspaces/work/previews"');
  expect(off).not.toContain('href="/workspaces/work/inboxes"');
});

test("with inboxes off, the workspace's Inboxes page says so, with the way back on", () => {
  const html = renderToStaticMarkup(<WorkspacePage pollBudget={async () => {}} house={{ ...house, features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: false } }} tab="inboxes" known={{ agents: [] } as never} keys={[]} capacity={{ host: { cpus: 8, memoryMiB: 16384 } } as never} refresh={async () => {}} notify={() => {}} />);
  expect(html).toContain("Household checks no sources");
  expect(html).toContain('href="/workspaces/work/settings"');
});

test("workspace features: HTTP previews with its plugin off is still listed and yours to set, and says its plugin is off", () => {
  const known = new FeatureRegistry(() => [{ ...httpChannelsFeature, plugin: "http-channel", botsOnly: true }], (name) => (name === "preview" ? { id: "preview", label: "HTTP previews" } : undefined)).list();
  const html = renderToStaticMarkup(<WorkspaceFeatureSettings known={known} house={{ ...house, features: { scouts: false, preview: true, sideworkers: true, inboxes: false, httpChannels: false } }} refresh={async () => {}} notify={() => {}} />);
  expect(html).toContain(">HTTP previews<");
  expect(html).toContain("(plugin HTTP previews is off.)");
  expect(html.match(/role="switch"/g)).toHaveLength(5);
});
