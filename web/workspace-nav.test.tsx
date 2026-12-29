import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MeView, WorkspaceView } from "./api";
import { ApprovalsPage, waitingCounts } from "./components/approvals";
import { Shell, temporaryAccess, untilPast } from "./components/shell";
import { WorkspacesTable } from "./components/workspaces";
import { withBudgets } from "./components/workspace-resources";
import { approvalsFilter, nextPlace } from "./router";
import { workspaceBudget } from "../src/core/resources";

const house: WorkspaceView = { name: "work", allow: [], owners: [], channels: [], pets: [] };
const shell = (view: WorkspaceView, path = "/workspaces/work/bots", workspace: string | null = "work", waiting: ReadonlyMap<string, number> = new Map()) => renderToStaticMarkup(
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

test("Bots is the current entry on the workspace's first page and on a bot's", () => {
  for (const path of ["/workspaces/work/bots", "/workspaces/work/bots/owl/harness"]) expect(entry(shell(house, path), "Bots")).toContain('class="nav-item active"');
  expect(entry(shell(house, "/workspaces/work/channels"), "Bots")).not.toContain("active");
});

test("a workspace's Approvals keeps its count where it moved, and its link opens Approvals filtered to it; All workspaces to none", () => {
  // On a workspace's page (the app names no workspace on /approvals itself).
  const approvals = entry(shell(house, "/workspaces/work/bots", "work", new Map([["work", 2]])), "Approvals");
  expect(approvals).toContain('<span class="tab-count" aria-label="2 waiting" title="2 waiting">2</span>');
  const href = /href="([^"]*)"/.exec(approvals)![1]!.replaceAll("&amp;", "&");
  expect(href).toBe("/approvals?workspace=work");
  const filter = approvalsFilter(new URL(href, "http://x").search);
  expect(filter).toBe("work");
  const page = (workspace?: string) => renderToStaticMarkup(<ApprovalsPage houses={[house]} workspace={workspace} notify={() => {}} initial={{ waiting: [], recent: [] }} />);
  expect(page(filter)).toContain('<a href="/approvals?workspace=work" class="btn small primary">work</a>');
  expect(page(filter)).toContain('<a href="/approvals" class="btn small">All workspaces</a>');
  expect(page(approvalsFilter(""))).toContain('<a href="/approvals" class="btn small primary">All workspaces</a>');
  // The app follows a change of the query alone (All workspaces from a workspace's), and of nothing else.
  const filtered = { path: "/approvals", search: "?workspace=work" };
  expect(nextPlace(filtered, { path: "/approvals", search: "" })).toEqual({ path: "/approvals", search: "" });
  expect(nextPlace(filtered, { path: "/approvals", search: "?workspace=work" })).toBe(filtered); // the same: no new render
});

test("a workspace named like an object's key (constructor) has no Approvals count it does not have", () => {
  const odd = { ...house, name: "constructor" };
  expect(waitingCounts([]).get("constructor")).toBeUndefined();
  expect(entry(shell(odd, "/workspaces/constructor/bots", "constructor"), "Approvals")).not.toContain("tab-count");
  const counts = waitingCounts([{ house: "constructor", state: "pending" }, { house: "work", state: "pending" }, { house: "work", state: "done" }]);
  expect([...counts]).toEqual([["constructor", 1], ["work", 1]]);
  expect(entry(shell(odd, "/workspaces/constructor/bots", "constructor", counts), "Approvals")).toContain('aria-label="1 waiting" title="1 waiting">1</span>');
  expect(labels(shell(odd, "/", null, counts))).toContain("Approvals");
  expect(shell(odd, "/", null, counts)).toContain('aria-label="2 waiting"'); // Household's: every workspace's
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

test("Network's count drops as a grant ends: the next end is when the sidebar renders again", () => {
  const now = 1_000_000;
  const grants = [{ expiresAt: now + 2_500 }, { expiresAt: now + 60_000 }, { expiresAt: now - 1 }];
  expect(temporaryAccess(grants, now)).toEqual({ count: 2, next: now + 2_500 });
  expect(untilPast(now + 2_500, now)).toBe(2_501); // just past its end
  expect(temporaryAccess(grants, now + 2_501)).toEqual({ count: 1, next: now + 60_000 });
  expect(temporaryAccess(grants, now + 60_001)).toEqual({ count: 0 }); // none left: no timer
  expect(temporaryAccess(undefined, now)).toEqual({ count: 0 });
  expect(untilPast(now - 5, now)).toBe(1); // already over: at once
  expect(untilPast(now + 2 ** 40, now)).toBe(2 ** 31 - 1); // within what setTimeout can wait
});

test("the over-capacity dot follows what Resources polled: the newer budget replaces the fetched one everywhere", () => {
  const fetched = workspaceBudget({ resources: { cpus: 4, memoryMiB: 8192 }, pets: [{ name: "sibling" }] }, [{ name: "s", kind: "scout", cpus: 3, memoryMiB: 1024, state: "running" }]);
  const over = { ...house, resources: { ...fetched, reserved: { ...fetched.reserved, cpus: 2 } } };
  expect(shell(over)).toContain('aria-label="over capacity"');
  const polled = workspaceBudget({ resources: { cpus: 4, memoryMiB: 8192 }, pets: [{ name: "sibling" }] }, []); // the scout finished
  const [shown] = withBudgets([over], new Map([["work", polled]]));
  expect(shown!.resources).toBe(polled);
  expect(shell(shown!)).not.toContain("over capacity");
  // Another workspace's poll changes nothing here; none polled: the same list.
  expect(withBudgets([over], new Map([["home", polled]]))[0]).toBe(over);
  const list = [over];
  expect(withBudgets(list, new Map())).toBe(list);
});

test("links to a workspace land on its Bots: the workspaces list", () => {
  expect(renderToStaticMarkup(<WorkspacesTable houses={[house]} platforms={[]} />)).toContain('href="/workspaces/work/bots" class="btn small"');
});
