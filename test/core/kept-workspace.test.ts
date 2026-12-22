import { expect, test } from "bun:test";
import { keptAllow, keptSecretsOf, keptText, keptWorkspace } from "../../src/core/kept-workspace";
import type { House } from "../../src/core/household";
import { budgetProblems } from "../../src/core/resources";

const secret = (name: string, value: string, host = "api.example.com") => ({ name, value, hosts: [{ host, port: 443 }], header: "authorization", env: name.toUpperCase() });
const last: House = {
  name: "work",
  network: { kind: "allowlist", allow: [{ host: "a.example.com", port: 443 }, { host: "b.example.com", port: 443 }] },
  people: { owners: [{ platform: "telegram", id: "1" }, { platform: "telegram", id: "2" }] },
  pets: [{ name: "sibling", agent: "claude-code-tmux", model: "opus" }, { name: "chair", agent: "claude-code-tmux" }, { name: "owl", agent: "claude-code-tmux" }],
  channels: [
    { kind: "telegram-private", token: "1:a", chat: "1", pets: ["sibling", "chair"], default: "chair" },
    { kind: "telegram-private", token: "1:a", chat: "2", pets: ["owl"] },
  ],
  secrets: [secret("one", "v1"), secret("two", "v2")],
  volumes: [{ name: "docs", path: "/srv/docs", access: "read", bots: ["sibling", "chair"] }, { name: "src", path: "/srv/src", access: "write", bots: ["owl"] }],
  inboxes: [{ name: "mail", enabled: true, pets: ["sibling"], quiet: [] } as never, { name: "feed", enabled: true, pets: ["owl"], quiet: [] } as never],
};

test("a kept workspace stays as it last applied: nothing added or changed comes in", () => {
  const now: House = {
    ...last,
    network: { kind: "allowlist", allow: [...last.network.allow, { host: "c.example.com", port: 443 }] },
    people: { owners: [...last.people.owners, { platform: "telegram", id: "@oleg" }] },
    pets: [{ name: "sibling", agent: "codex-app-server", model: "gpt" }, { name: "chair", agent: "claude-code-tmux", cpus: 8 }, { name: "owl", agent: "claude-code-tmux" }, { name: "newbie", agent: "claude-code-tmux" }],
    channels: [...last.channels.map((channel) => ({ ...channel, pets: [...channel.pets, "newbie"] })), { kind: "telegram-private", token: "1:a", chat: "3", pets: ["newbie"] }],
    secrets: [...last.secrets!, secret("three", "v3")],
    volumes: [...last.volumes!.map((volume) => ({ ...volume, bots: [...volume.bots, "newbie"] })), { name: "home", path: "/Users", access: "write", bots: ["sibling"] }],
  };
  expect(keptWorkspace(last, now)).toEqual(last);
});

test("what the config removed or turned off goes at once; what it changed is gone, its new form waits", () => {
  const now: House = {
    ...last,
    // a.example.com removed; b.example.com changed to another port.
    network: { kind: "allowlist", allow: [{ host: "b.example.com", port: 8443 }] },
    people: { owners: [{ platform: "telegram", id: "1" }] },
    // chair removed, owl turned off.
    pets: [{ name: "sibling", agent: "claude-code-tmux", model: "opus" }, { name: "owl", agent: "claude-code-tmux", enabled: false }],
    channels: [last.channels[0]!],
    // one rotated, two gone.
    secrets: [secret("one", "v1-rotated")],
    // docs no longer for chair (gone) and read-only still; src made read-only.
    volumes: [last.volumes![0]!, { ...last.volumes![1]!, access: "read" }],
    inboxes: [{ name: "mail", enabled: false, pets: ["sibling"], quiet: [] } as never],
  };
  const kept = keptWorkspace(last, now);
  expect(kept.network.allow).toEqual([]);
  expect(kept.people.owners).toEqual([{ platform: "telegram", id: "1" }]);
  expect(kept.pets).toEqual([{ name: "sibling", agent: "claude-code-tmux", model: "opus" }, { name: "owl", agent: "claude-code-tmux", enabled: false }]);
  // The bot gone leaves the channel it was in, as its default too; the channel gone goes.
  expect(kept.channels).toEqual([{ kind: "telegram-private", token: "1:a", chat: "1", pets: ["sibling"] }]);
  expect(kept.secrets).toBeUndefined();
  expect(kept.volumes).toEqual([{ name: "docs", path: "/srv/docs", access: "read", bots: ["sibling"] }]);
  expect(kept.inboxes).toEqual([{ name: "mail", enabled: false, pets: ["sibling"], quiet: [] } as never]);
});

test("hosts and secrets are kept only exactly as they were, whatever order their fields are written in", () => {
  expect(keptAllow([{ host: "a.example.com", port: 443 }], [{ port: 443, host: "a.example.com" } as never])).toEqual([{ host: "a.example.com", port: 443 }]);
  expect(keptAllow([{ host: "a.example.com", port: 443 }], [{ host: "a.example.com", port: "*" }])).toEqual([]);
  const { env, ...rest } = secret("one", "v1");
  expect(keptSecretsOf([secret("one", "v1")], [{ env, ...rest }])).toEqual([secret("one", "v1")]);
  expect(keptSecretsOf([secret("one", "v1")], [secret("one", "v1", "other.example.com")])).toEqual([]);
  expect(keptSecretsOf(undefined, [secret("one", "v1")])).toEqual([]);
});

test("a workspace's budget: past it by what it adds, or by a bot it turns on, is a problem in the owner's words; what it had already is not", () => {
  const house = { resources: { cpus: 4, memoryMiB: 4096 }, pets: [{ name: "sibling", cpus: 2, memoryMiB: 2048 }] };
  expect(budgetProblems(house, [])).toEqual([]);
  const grown = { ...house, pets: [{ name: "sibling", cpus: 6, memoryMiB: 6144 }] };
  expect(budgetProblems(grown, [], house)).toEqual([
    "its bots, sideworkers and scouts take 6 vCPU, more than its budget of 4 vCPU: lower a bot's size, turn a bot off, close a sideworker or scout, or raise the workspace's budget",
    "its bots, sideworkers and scouts take 6 GiB of RAM, more than its budget of 4 GiB: lower a bot's size, turn a bot off, close a sideworker or scout, or raise the workspace's budget",
  ]);
  // Its helpers count; an excess there already when it last applied is let pass unless it grows.
  const helper = [{ name: "sw", kind: "sideworker" as const, cpus: 3, memoryMiB: 1024 }];
  expect(budgetProblems(house, helper, house)).toEqual([]);
  expect(budgetProblems(house, helper)).toHaveLength(1);
  // A bot that was off turned on while past it.
  const off = { ...house, pets: [{ name: "sibling", cpus: 2, memoryMiB: 2048, enabled: false }] };
  expect(budgetProblems(house, helper, off)).toHaveLength(1);
  // With nothing applied of it, only its disabled bots may be past it.
  expect(budgetProblems({ ...off, pets: [{ name: "sibling", cpus: 6, memoryMiB: 2048, enabled: false }] }, [])).toEqual([]);
});

test("a kept workspace in the owner's words", () => {
  expect(keptText({ reason: "an owner on telegram: wrong", last: true })).toBe("kept at its last working config: an owner on telegram: wrong (what you add or change waits until this is fixed; what you remove goes at once)");
  expect(keptText({ reason: "an owner on telegram: wrong", last: false })).toBe("not started: an owner on telegram: wrong (it has not run since Household started, so its bots wait, stopped with everything of theirs kept, until this is fixed)");
});
