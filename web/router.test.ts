import { expect, test } from "bun:test";
import { botPath, chatPath, routeOf, workspacePath, WORKSPACE_TABS } from "./router";

test("workspace and bot bookmarks redirect to the renamed paths without rewriting names", () => {
  const paths = [
    ["/houses/work", "/workspaces/work/bots"],
    ["/houses/work/pets", "/workspaces/work/bots"],
    ["/houses/work/pets/owl", "/workspaces/work/bots/owl"],
    ["/houses/work/pets/owl/agent", "/workspaces/work/bots/owl/harness"],
    ["/workspaces/work/pets/owl/agent", "/workspaces/work/bots/owl/harness"],
    ["/workspaces/work/bots/owl/agent", "/workspaces/work/bots/owl/harness"],
    ["/houses/work/pets/owl/monitoring", "/workspaces/work/bots/owl/resources"],
    ["/houses/work/pets/owl/sideworkers", "/workspaces/work/sideworkers"],
    // Earlier releases' named scouts and capabilities: the Scouts page, where they are listed, inert.
    ["/houses/work/scouts/owl/access", "/workspaces/work/scouts"],
    ["/houses/work/capabilities/deploy", "/workspaces/work/scouts"],
    ["/houses/house%2Fpets/pets/agent/agent", "/workspaces/house%2Fpets/bots/agent/harness"],
    ["/houses/work/scout-default", "/workspaces/work/scouts"],
  ] as const;
  for (const [old, to] of paths) expect(routeOf(old!)).toEqual({ page: "redirect", to });
  expect(workspacePath("house/pets")).toBe("/workspaces/house%2Fpets/bots");
  expect(routeOf(botPath("house/pets", "agent", "harness"))).toEqual({ page: "bot", workspace: "house/pets", bot: "agent", tab: "harness" });
  expect(routeOf("/houses/work/pets/owl/not-a-tab")).toEqual({ page: "missing" });
});


test("Secrets has a dedicated workspace route", () => {
  expect(workspacePath("work", "secrets")).toBe("/workspaces/work/secrets");
  expect(routeOf("/workspaces/work/secrets")).toEqual({ page: "workspace", name: "work", tab: "secrets" });
});

test("a workspace opens on its Bots: its own path and the old Overview's lead there, so links and bookmarks keep working", () => {
  expect(WORKSPACE_TABS[0]).toBe("bots");
  expect(WORKSPACE_TABS).not.toContain("overview" as never);
  expect(workspacePath("work")).toBe("/workspaces/work/bots"); // every link to a workspace (switcher, list, setup's finish, a new one)
  expect(routeOf(workspacePath("work"))).toEqual({ page: "workspace", name: "work", tab: "bots" });
  for (const old of ["/workspaces/work", "/workspaces/work/", "/workspaces/work/overview", "/houses/work/overview"]) expect(routeOf(old)).toEqual({ page: "redirect", to: "/workspaces/work/bots" });
  expect(routeOf("/workspaces/my%20work")).toEqual({ page: "redirect", to: "/workspaces/my%20work/bots" });
  expect(routeOf("/workspaces/work/bots/overview")).toEqual({ page: "bot", workspace: "work", bot: "overview", tab: "overview" }); // a bot may be named so
});

test("the web chat: a workspace tab after Bots, with a bot's conversation by its name", () => {
  expect(WORKSPACE_TABS.slice(0, 2)).toEqual(["bots", "chat"]);
  expect(chatPath("work")).toBe("/workspaces/work/chat");
  expect(chatPath("my work", "a/b")).toBe("/workspaces/my%20work/chat/a%2Fb");
  expect(routeOf("/workspaces/work/chat")).toEqual({ page: "workspace", name: "work", tab: "chat" });
  expect(routeOf(chatPath("my work", "a/b"))).toEqual({ page: "workspace", name: "my work", tab: "chat", bot: "a/b" });
  expect(routeOf("/houses/work/chat/owl")).toEqual({ page: "redirect", to: "/workspaces/work/chat/owl" });
  expect(routeOf("/workspaces/work/chat/owl/more")).toEqual({ page: "missing" });
});
