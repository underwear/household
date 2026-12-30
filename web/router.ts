import { useEffect, useState } from "react";

/** A workspace's pages, in navigation order, Bots its first. */
export const WORKSPACE_TABS = ["bots", "chat", "channels", "inboxes", "connectors", "skills", "sideworkers", "scouts", "previews", "network", "resources", "secrets", "volumes", "settings"] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];
/** A bot's pages (tabs on its page), in order. */
export const BOT_TABS = ["overview", "harness", "instructions", "lifecycle", "channels", "inboxes", "tasks", "skills", "environment", "volumes", "memory", "resources"] as const;
export type BotTab = (typeof BOT_TABS)[number];
/** The pages earlier releases had for one named scout: each leads to the Scouts page now (v0.29: one standard scout). */
const OLD_SCOUT_TABS = ["instructions", "access", "runs"] as const;


/** The screens so far: the workspaces, Household settings (keys, …), a page of one workspace, or a path that stands for another. */
export type Route = { page: "workspaces" } | { page: "settings" } | { page: "plugin"; id: string } | { page: "backup" } | { page: "approvals" } | { page: "setup" } | { page: "workspace"; name: string; tab: WorkspaceTab; /** The bot whose web chat is open (the Chat tab only). */ bot?: string } | { page: "bot"; workspace: string; bot: string; tab: BotTab } | { page: "redirect"; to: string } | { page: "missing" };

/**
 * The pages by path pattern, first match wins; `:name` is one path segment (URI-decoded). A new screen is a line
 * here (`/workspaces/:workspace/bots/:bot`, `/workspaces/:workspace/gateway`, …) and a case in the app.
 */
type RouteEntry = [pattern: string, route: (params: Record<string, string>) => Route];
const ROUTES: RouteEntry[] = [
  ["/", () => ({ page: "workspaces" })],
  ["/settings", () => ({ page: "settings" })],
  ["/settings/plugins/:plugin", ({ plugin }) => ({ page: "plugin", id: plugin! })],
  ["/backup", () => ({ page: "backup" })],
  ["/approvals", () => ({ page: "approvals" })],
  ["/setup", () => ({ page: "setup" })],
  ["/logs", () => ({ page: "redirect", to: "/" })],
  ["/keys", () => ({ page: "redirect", to: "/settings" })],
  ["/workspaces/:workspace/logs", ({ workspace }) => ({ page: "redirect", to: workspacePath(workspace!, "bots") })],
  // A workspace opens on its Bots (its Overview page is gone: its own path and the old one lead there).
  ...["/workspaces/:workspace", "/workspaces/:workspace/overview"].map((old): RouteEntry => [old, ({ workspace }) => ({ page: "redirect", to: workspacePath(workspace!) })]),
  ["/workspaces/:workspace/bots/:bot", ({ workspace, bot }) => ({ page: "bot", workspace: workspace!, bot: bot!, tab: "overview" })],
  // A bot's logs are a panel from its header now.
  ["/workspaces/:workspace/bots/:bot/logs", ({ workspace, bot }) => ({ page: "redirect", to: botPath(workspace!, bot!) })],
  // A bot's sideworkers are on its workspace's Sideworkers page, under its name.
  ["/workspaces/:workspace/bots/:bot/sideworkers", ({ workspace }) => ({ page: "redirect", to: workspacePath(workspace!, "sideworkers") })],
  // Monitoring became part of Resources.
  ["/workspaces/:workspace/bots/:bot/monitoring", ({ workspace, bot }) => ({ page: "redirect", to: botPath(workspace!, bot!, "resources") })],
  // Earlier releases' pages of named scouts, their drafts and capabilities (links in old chat notices): the Scouts page,
  // where they are listed, inert.
  ...["/workspaces/:workspace/scouts/:scout", ...OLD_SCOUT_TABS.map((tab) => `/workspaces/:workspace/scouts/:scout/${tab}`), "/workspaces/:workspace/scouts/drafts/:draft", "/workspaces/:workspace/special-scouts/:scout", "/workspaces/:workspace/capabilities/:capability",
    ...["special-scouts", "scout-default", "scout-resources", "capabilities"].map((old) => `/workspaces/:workspace/${old}`)].map((old): RouteEntry => [old, ({ workspace }) => ({ page: "redirect", to: workspacePath(workspace!, "scouts") })]),
  // A bot's web chat: the Chat page with its conversation open.
  ["/workspaces/:workspace/chat/:bot", ({ workspace, bot }) => ({ page: "workspace", name: workspace!, tab: "chat", bot: bot! })],
  ...BOT_TABS.filter((tab) => tab !== "overview").map((tab): RouteEntry => [`/workspaces/:workspace/bots/:bot/${tab}`, ({ workspace, bot }) => ({ page: "bot", workspace: workspace!, bot: bot!, tab })]),
  ...WORKSPACE_TABS.map((tab): RouteEntry => [`/workspaces/:workspace/${tab}`, ({ workspace }) => ({ page: "workspace", name: workspace!, tab })]),
];

/** The params of `path` if it fits `pattern`, else undefined. */
function match(pattern: string, path: string): Record<string, string> | undefined {
  const want = pattern.split("/").filter(Boolean);
  const have = path.split("/").filter(Boolean);
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, part] of want.entries()) {
    const segment = have[index]!;
    if (part.startsWith(":")) {
      try {
        params[part.slice(1)] = decodeURIComponent(segment);
      } catch {
        return undefined;
      }
    } else if (part !== segment) return undefined;
  }
  return params;
}

/** The page at `path`; an unknown path is a missing page (said so, not passed over). */
export function routeOf(path: string): Route {
  // Keep bookmarks from the former terminology, changing structural segments only.
  const parts = path.split("/");
  if (parts[1] === "houses" || parts[1] === "workspaces") {
    parts[1] = "workspaces";
    if (parts[3] === "pets") parts[3] = "bots";
    if (parts[3] === "bots" && parts[5] === "agent") parts[5] = "harness";
    const canonical = parts.join("/");
    if (canonical !== path) {
      const found = routeOf(canonical);
      return found.page === "missing" ? found : { page: "redirect", to: found.page === "redirect" ? found.to : canonical };
    }
  }
  for (const [pattern, route] of ROUTES) {
    const params = match(pattern, path);
    if (params) return route(params);
  }
  return { page: "missing" };
}

/** Whether a link to `target` is the current one: `/` only on itself, anything else on itself and below it. */
export function isCurrent(target: string, path: string): boolean {
  if (target === "/") return path === "/";
  return path === target || path.startsWith(`${target.replace(/\/$/, "")}/`);
}

/** The admin's Approvals, of one workspace when one is named (`?workspace=`). */
export const approvalsPath = (workspace?: string) => `/approvals${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`;
/** The workspace Approvals is filtered to by its query (`approvalsPath`'s), none for all of them. */
export const approvalsFilter = (search: string) => new URLSearchParams(search).get("workspace") ?? undefined;

/** A plugin's page, under Settings: what it is, what it can do, its settings and its switch. */
export const pluginPath = (id: string) => `/settings/plugins/${encodeURIComponent(id)}`;

/** A page of a workspace: its Bots (its first page) unless another is named. */
export const workspacePath = (name: string, tab: WorkspaceTab = "bots") => `/workspaces/${encodeURIComponent(name)}/${tab}`;

/** The workspace's web chat, with `bot`'s conversation open when one is named. */
export const chatPath = (workspace: string, bot?: string) => `${workspacePath(workspace, "chat")}${bot === undefined ? "" : `/${encodeURIComponent(bot)}`}`;

/** A page of a bot: its overview unless another is named. */
export const botPath = (workspace: string, bot: string, tab: BotTab = "overview") => `${workspacePath(workspace, "bots")}/${encodeURIComponent(bot)}${tab === "overview" ? "" : `/${tab}`}`;

/** Goes to `path` in the browser's history (the server answers every page path with the app). */
export function navigate(path: string): void {
  if (path !== location.pathname + location.search) history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

/** Stands `path` in for the one on screen (no new history entry): for a path that is another's. */
export function redirect(path: string): void {
  history.replaceState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** Where the browser is: its path and its query (`?workspace=work`, with the `?`; "" for none). */
export interface Place {
  path: string;
  search: string;
}

/** The place `next` stands for, `last` itself when neither its path nor its query changed (no new render for it). */
export function nextPlace(last: Place, next: Place): Place {
  return last.path === next.path && last.search === next.search ? last : { path: next.path, search: next.search };
}

/**
 * The place on screen, following the history: a link, Back and Forward, and a change of the query alone (Approvals
 * → All workspaces), which a page that reads the query must follow too.
 */
export function usePlace(): Place {
  const [place, setPlace] = useState<Place>(() => ({ path: location.pathname, search: location.search }));
  useEffect(() => {
    const changed = () => setPlace((last) => nextPlace(last, { path: location.pathname, search: location.search }));
    addEventListener("popstate", changed);
    return () => removeEventListener("popstate", changed);
  }, []);
  return place;
}
