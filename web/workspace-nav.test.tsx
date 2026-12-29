import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MeView, WorkspaceView } from "./api";
import { Shell } from "./components/shell";
import { WorkspacesTable } from "./components/workspaces";
import { workspaceBudget } from "../src/core/resources";

const house: WorkspaceView = { name: "work", allow: [], owners: [], channels: [], pets: [] };
const shell = (view: WorkspaceView, path = "/workspaces/work/bots", workspace: string | null = "work", waiting: Record<string, number> = {}) => renderToStaticMarkup(
  <Shell me={{ state: "running", version: "0" } as unknown as MeView} houses={[view]} house={workspace ?? undefined} path={path} theme="dark" onToggleTheme={() => {}} onSignOut={() => {}} onNewWorkspace={() => {}} approvalsWaiting={waiting}>{null}</Shell>,
);
const labels = (html: string) => [...html.matchAll(/<span class="label">([^<]*)<\/span>/g)].map(([, label]) => label);
/** The sidebar's link for `label`, whole. */
const entry = (html: string, label: string) => html.split("</a>").find((part) => part.includes(`<span class="label">${label}</span>`))!.replace(/^[\s\S]*<a /, "<a ");

test("a workspace's menu: Bots first, no Overview, Approvals just before Settings at the end", () => {
  const menu = labels(shell({ ...house, features: { preview: true, inboxes: false, sideworkers: true, scouts: true } }));
  expect(menu[0]).toBe("Bots");
  expect(menu).not.toContain("Overview");
  expect(menu.slice(-2)).toEqual(["Approvals", "Settings"]);
  expect(menu).toEqual(["Bots", "Chat", "Channels", "Connectors", "Shared Skills", "Sideworkers", "Scouts", "Previews", "Network", "Resources", "Secrets", "Volumes", "Approvals", "Settings"]);
  // Household's own menu keeps Approvals before its Settings.
  expect(labels(shell(house, "/", null))).toEqual(["Workspaces", "Approvals", "Settings", "Backup"]);
});

test("Bots is the current entry on the workspace's first page and on a bot's; Approvals keeps its count where it moved", () => {
  for (const path of ["/workspaces/work/bots", "/workspaces/work/bots/owl/harness"]) expect(entry(shell(house, path), "Bots")).toContain('class="nav-item active"');
  expect(entry(shell(house, "/workspaces/work/channels"), "Bots")).not.toContain("active");
  expect(entry(shell(house, "/approvals", "work", { work: 2 }), "Approvals")).toContain('<span class="tab-count" aria-label="2 waiting" title="2 waiting">2</span>');
});

test("what the Overview's tiles warned of is a badge on its page's entry: a channel not open, over capacity, temporary access", () => {
  const quiet = shell(house);
  expect(quiet).not.toContain("tab-count");
  expect(quiet).not.toContain("dot danger");
  // A channel that is not open: its count, red, on Channels.
  const channel = { id: "0.a", kind: "k", platform: "p", label: "L", name: "DM", ownName: null, note: null, fields: {}, secrets: {}, shown: {}, chat: null, pets: [], default: null, forwardGeneral: false, problem: null };
  const closed = shell({ ...house, channels: [channel, { ...channel, id: "1.b", problem: "its token is not a bot token" }] } as unknown as WorkspaceView);
  expect(entry(closed, "Channels")).toContain('<span class="tab-count danger" aria-label="1 not open" title="1 not open">1</span>');
  expect(shell({ ...house, channels: [channel] } as unknown as WorkspaceView)).not.toContain("not open");
  // Its budget over the host's capacity: a red dot on Resources.
  const budget = workspaceBudget({ resources: { cpus: 8, memoryMiB: 8192 }, pets: [{ name: "sibling" }] }, []);
  const over = shell({ ...house, resources: { ...budget, total: { cpus: 1, memoryMiB: 8192 } } });
  expect(entry(over, "Resources")).toContain('<span class="dot danger" role="img" aria-label="over capacity" title="over capacity"></span>');
  expect(shell({ ...house, resources: budget })).not.toContain("over capacity");
  // Temporary network access that has not expired: how many, on Network.
  const grant = { house: "work", pet: "owl", domain: "example.com", port: 443, addresses: [], reason: "r" };
  const now = Date.now();
  const temporary = shell({ ...house, temporary: [{ ...grant, expiresAt: now + 60_000 }, { ...grant, domain: "a.example", expiresAt: now + 60_000 }, { ...grant, domain: "old.example", expiresAt: now - 1 }] });
  expect(entry(temporary, "Network")).toContain('<span class="tab-count" aria-label="2 temporary" title="2 temporary">2</span>');
  expect(shell({ ...house, temporary: [{ ...grant, expiresAt: now - 1 }] })).not.toContain("temporary");
});

test("links to a workspace land on its Bots: the workspaces list", () => {
  expect(renderToStaticMarkup(<WorkspacesTable houses={[house]} platforms={[]} />)).toContain('href="/workspaces/work/bots" class="btn small"');
});
