import { expect, test } from "bun:test";
import { channelChecks, checkFields } from "../../src/app/channel-fields";
import { bundledRegistry, httpDescription, httpRegistry, withBundledKinds, withBundledPlatforms } from "../plugins/http-channel-kit";
import { describedKinds } from "../../src/core/messenger";
import { withBuiltinChannels } from "../../src/app/channels";
import { botKeyProblems, channelBotKey, CORE_KNOWN, configCheck, configWarnings, hostProblems, implicitOwners, knownChannelKinds, knownPlatforms, ownerProblem, ownerProblems, workspaceOwnerProblems } from "../../src/app/kinds";
import { pausedWords } from "../../src/core/resource-state";
import { isTelegramId } from "../../src/plugins/telegram/kind.ts";
import { audienceOf, ownerPlatformNames, platformOf, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { callerOwner } from "../../src/core/channels";
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

const dm: ChannelConfig = { kind: "telegram-private", token: "b", chat: "100200300", pets: [] };
const house = (owners: House["people"]["owners"], channels = [dm]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners }, channels });

test("the HTTP endpoint is the HTTP channel plugin's: core knows none of it; with the plugin on, its platform, kind (its schema with it) and token check are what it describes", () => {
  const [kind] = httpDescription.kinds;
  expect(describedKinds(httpDescription)).toEqual([{ ...kind!.spec, schema: kind!.schema }]);
  expect(kind!.spec.schema).toBeUndefined(); // one source: the description's
  expect(knownChannelKinds().has("http-endpoint")).toBe(false);
  expect(knownPlatforms().has("http")).toBe(false);
  expect(channelChecks().has("http-endpoint")).toBe(false);
  const registry = httpRegistry();
  expect(registry.kinds().get("http-endpoint")).toEqual({ ...kind!.spec, schema: kind!.schema });
  expect(registry.platforms().get("http")).toBe(httpDescription.platforms[0]!);
  expect(registry.checks().get("http-endpoint")?.get("token")).toBe(kind!.checks.token!);
  expect([...(registry.checks().get("http-endpoint")?.keys() ?? [])]).toEqual(Object.keys(kind!.checks));
});

test("the kinds' descriptors are the one source of a kind: its platform and audience; each platform a kind is on is described once", () => {
  // Telegram's and Slack's kinds are their plugins': core knows the web chat's alone.
  expect([...knownChannelKinds().keys()]).toEqual(["web"]);
  expect(knownPlatforms().has("telegram")).toBe(false);
  expect(knownPlatforms().has("slack")).toBe(false);
  // With the bundled messengers on: theirs first (Telegram's, the HTTP endpoint's, Slack's), as the admin offers them, then core's.
  const kinds = bundledRegistry().kinds();
  expect([...kinds.keys()]).toEqual(["telegram-dm", "telegram-group", "telegram-plain-group", "telegram-private", "http-endpoint", "slack-private", "web"]);
  expect(platformOf(kinds, "http-endpoint")).toBe("http");
  expect(audienceOf(kinds, "http-endpoint")).toBe("private");
  expect(audienceOf(kinds, "telegram-plain-group")).toBe("group");
  expect(platformOf(kinds, "telegram-private")).toBe("telegram");
  expect(audienceOf(kinds, "telegram-private")).toBe("private");
  expect(audienceOf(kinds, "telegram-group")).toBe("group"); // unknown: the safer guess
  for (const kind of kinds.values()) expect(bundledRegistry().platforms().has(kind.platform)).toBe(true);
});

test("a Telegram user id: digits up to 2^53 − 1, compared as written", () => {
  for (const good of ["1", "100200300", "9007199254740991"]) expect(isTelegramId(good)).toBe(true);
  for (const bad of ["0", "01", "-1", "1.5", "@oleg", "9007199254740992", "123456789012345678901"]) expect(isTelegramId(bad)).toBe(false);
});

test("owners: validate assigned identities, while channels do not require an owner", () => {
  const platforms = withBundledPlatforms();
  expect(ownerProblems(platforms, [house([{ platform: "telegram", id: "100200300" }])])).toEqual([]);
  expect(ownerProblems(platforms, [house([{ platform: "telegram", id: "@oleg" }])])).toEqual([
    "houses.work.people.owners.telegram: '@oleg' is not a Telegram user id (A number; @userinfobot tells yours)",
  ]);
  expect(ownerProblems(platforms, [house([])])).toEqual([]);
  expect(ownerProblems(platforms, [house([{ platform: "slack", id: "TTEST:UOWNER" }])])).toEqual([]); // owner on another platform
  expect(ownerProblems(platforms, [house([], [])])).toEqual([]);
});

test("a workspace paused for a wrong owner says why in one sentence: the id's hint keeps no full stop of its own inside the line", () => {
  const [reason] = workspaceOwnerProblems(withBundledPlatforms(), house([{ platform: "telegram", id: "@oleg" }]));
  expect(reason).toBe("owner 1 (on Telegram) is not a valid Telegram user id (A number; @userinfobot tells yours)");
  const said = `workspace work ${pausedWords(reason!)}`;
  expect(said).toBe("workspace work is paused: owner 1 (on Telegram) is not a valid Telegram user id (A number; @userinfobot tells yours). Its bots wait; fix it and it starts.");
  expect(said).not.toContain(".).");
});

test("pets given more than the host has: a line per pet and resource, the defaults counted for unset values", () => {
  const pets = [{ name: "owl", cpus: 4, memoryMiB: 4096 }, { name: "cat" }, { name: "big", cpus: 16, memoryMiB: 8192 }];
  const houses = [{ ...house([]), pets }];
  expect(hostProblems({ cpus: 16, memoryMiB: 8192 }, houses)).toEqual([]); // all of the host: fits
  expect(hostProblems({ cpus: 4, memoryMiB: 4096 }, houses)).toEqual([
    "bot work/big: 16 vCPU, more than this host's 4",
    "bot work/big: 8 GiB of RAM, more than this host's 4 GiB",
  ]);
  expect(hostProblems({ cpus: 1, memoryMiB: 1024 }, [{ ...house([]), pets: [{ name: "cat" }] }])).toEqual(["bot work/cat: 2 vCPU, more than this host's 1"]); // the default too
});

test("the web chat's owner is built in: every workspace has it, and a config that lists one is refused", () => {
  expect(implicitOwners()).toEqual([{ platform: "web", id: "admin" }]);
  // The config's own list of them (what an owner is told it may name) is the registry's.
  expect([...knownChannelKinds().values()].filter((spec) => spec.builtin).map(({ platform }) => platform)).toEqual(implicitOwners().map(({ platform }) => platform));
  expect(ownerPlatformNames(knownChannelKinds())).toBe("");
  expect(ownerPlatformNames(httpRegistry().kinds())).toBe("http");
  expect(ownerPlatformNames(bundledRegistry().kinds())).toBe("telegram, http, slack");
  const builtIn = "Web chat's owner is built in: whoever signs in to Household is it, and no config lists one";
  expect(ownerProblem(knownPlatforms(), { platform: "web", id: "admin" })).toBe(builtIn);
  expect(ownerProblems(knownPlatforms(), [house([{ platform: "web", id: "admin" }])])).toEqual([`houses.work.people.owners.web: ${builtIn}`]);
  // An unknown platform's message lists the ones a config may name.
  expect(ownerProblem(withBundledPlatforms(), { platform: "whatsapp" as never, id: "1" })).toBe("unknown platform 'whatsapp' (known: telegram, http, slack)");
});

test("a built-in kind is never a channel an owner adds or changes: its fields are refused", async () => {
  const household = { houses: [house([])] } as never;
  await expect(checkFields(knownChannelKinds(), new Map(), "web", {}, { household, house: "work", ref: () => "" })).rejects.toThrow("Web chat is built in: every workspace has it, and it is not added or changed as a channel");
});

test("the built-in channels: every bot, and every helper of one but a probe, placed; one a config lists anyway is dropped", () => {
  const scout = { definition: "general", parent: "sibling", homePath: "/tmp", instructions: "x", network: { kind: "allowlist" as const, allow: [] } };
  const configured: House = {
    ...house([], [dm, { kind: "web", token: "", chat: "admin", pets: ["sibling"] }, { kind: "web", token: "", chat: "other", pets: [] }]),
    pets: [{ name: "sibling" }, { name: "chair" }, { name: "sw-1", sideworker: { parent: "sibling", cwd: "/tmp" } }, { name: "scout-1", scout }, { name: "scout-probe", scout: { ...scout, probe: true } }, { name: "orphan", sideworker: { parent: "gone", cwd: "/tmp" } }],
  };
  expect(withBuiltinChannels(configured).channels).toEqual([dm, { kind: "web", token: "", chat: "admin", pets: ["sibling", "chair", "sw-1", "scout-1"] }]);
  expect(withBuiltinChannels(house([], [])).channels).toEqual([{ kind: "web", token: "", chat: "admin", pets: [] }]);
});

test("a bot serves one workspace on one token, whatever kind of channel runs it: what a config write would add is said, by bot", () => {
  const workspace = (name: string, channels: { kind: "telegram-dm" | "telegram-group" | "slack-private"; token: string; chat: string }[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels: channels.map((channel) => ({ ...channel, pets: [] })) });
  const A = `4242:${"A".repeat(35)}`, B = `4242:${"B".repeat(35)}`;
  // Bots are told apart by the live registry: Telegram's plugin's `botOf`, while it is on; core alone knows none of it.
  const live = bundledRegistry();
  expect(channelBotKey(live, "telegram-group", ` ${A} `)).toBe("telegram:4242");
  expect(channelBotKey(CORE_KNOWN, "telegram-group", A)).toBeUndefined();
  expect(channelBotKey(live, "slack-private", "xoxb-1")).toBeUndefined();
  // An inbox's bot is keyed as Telegram's channels key theirs, with the plugin on (its description) or off: one lock.
  expect(live.inboxBot?.({ kind: "telegram-bot", token: B })).toBe("telegram:4242");
  expect(CORE_KNOWN.inboxBot?.({ kind: "telegram-bot", token: B })).toBe("telegram:4242");
  expect(live.inboxBot?.({ kind: "rss" })).toBeUndefined();
  expect(botKeyProblems([workspace("work", [{ kind: "telegram-dm", token: A, chat: "1" }, { kind: "telegram-group", token: A, chat: "-100123456789" }])], live)).toEqual([]);
  // One bot, one workspace, across workspaces, whatever kind each channel is.
  expect(botKeyProblems([workspace("work", [{ kind: "telegram-dm", token: A, chat: "1" }]), workspace("home", [{ kind: "telegram-group", token: B, chat: "-100123456789" }])], live))
    .toEqual(["workspace home, channel of chat -100123456789: the same bot as workspace work's, and a bot serves one workspace"]);
  expect(botKeyProblems([workspace("work", [{ kind: "telegram-dm", token: A, chat: "1" }, { kind: "telegram-group", token: B, chat: "-100123456789" }])], live))
    .toEqual(["workspace work, channel of chat -100123456789: another token of a bot this workspace already runs: one token per bot"]);
  // The plugin off (its platform not known now): its channels name no bot core can tell.
  expect(botKeyProblems([workspace("work", [{ kind: "telegram-dm", token: A, chat: "1" }]), workspace("home", [{ kind: "telegram-group", token: B, chat: "-100123456789" }])])).toEqual([]);
});

test("a config whose bot runs on two tokens (left so by an older Household) still takes edits that add no problem: an unrelated channel goes", async () => {
  const dir = tempDir();
  const A = `4242:${"A".repeat(35)}`, B = `4242:${"B".repeat(35)}`, OTHER = `4343:${"C".repeat(35)}`;
  writeFileSync(join(dir, "household.yaml"), `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "${OTHER}", chat: 7, pets: []}\n      - {kind: telegram-dm, token: "${B}", chat: 100200300, pets: []}\n      - {kind: telegram-plain-group, token: "${A}", chat: -42, pets: []}\n`);
  const store = new ConfigStore(join(dir, "household.yaml"), withBundledKinds, [], configCheck(knownAgents(), { cpus: 8, memoryMiB: 16384 }, withBundledPlatforms, withBundledKinds));
  const { household } = await store.removeChannel("work", "7", (removed) => callerOwner(withBundledKinds(), removed));
  expect(household.houses[0]!.channels.map((channel) => channel.chat)).toEqual(["100200300", "-42"]);
  // ...while one that adds such a problem is refused.
  await expect(store.addChannel("work", { kind: "telegram-group", token: `4242:${"D".repeat(35)}`, chat: "-100123456789", pets: [] })).rejects.toThrow("another token of a bot this workspace already runs");
});

test("an owner on a platform this build doesn't have pauses nothing: kept, said as a warning, by its name only when that is a plain name", () => {
  const owners = [{ platform: "telegram", id: "1" }, { platform: "whatsapp", id: "+34600000000" }, { platform: "what\nsapp", id: "2" }];
  expect(workspaceOwnerProblems(withBundledPlatforms(), house(owners))).toEqual([]);
  // Saving one is refused as it always was (the app's check), its name shown only when plain.
  expect(ownerProblems(withBundledPlatforms(), [house(owners)])).toEqual([
    "houses.work.people.owners.whatsapp: unknown platform 'whatsapp' (known: telegram, http, slack)",
    "houses.work.people.owners.(a platform that is not a plain name): unknown platform '(a platform that is not a plain name)' (known: telegram, http, slack)",
  ]);
  // A wrong id on a platform this build has still pauses.
  expect(workspaceOwnerProblems(withBundledPlatforms(), house([...owners, { platform: "telegram", id: "@oleg" }]))).toEqual(["owner 4 (on Telegram) is not a valid Telegram user id (A number; @userinfobot tells yours)"]);
  const household = { keys: [{ name: "claude", provider: "anthropic", value: "v" }, { name: "gem", provider: "gemini", value: "g-secret" }], houses: [{ ...house(owners), features: { scouts: true, teleport: true, "tele\nport": false } }] };
  const warnings = configWarnings(withBundledPlatforms(), knownAgents(), household);
  expect(warnings).toEqual([
    "key gem: no harness of this Household takes its provider 'gemini' (one removed, or the config is from a newer Household): it is kept as written, and no bot runs on it",
    "workspace work: owner 2 is on a platform this Household doesn't have, 'whatsapp' (one removed, or the config is from a newer Household): it is kept as written, and makes nobody an owner",
    "workspace work: owner 3 is on a platform this Household doesn't have, '(a platform that is not a plain name)' (one removed, or the config is from a newer Household): it is kept as written, and makes nobody an owner",
    "workspace work: feature 'teleport' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored",
    "workspace work: feature '(a feature that is not a plain name)' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored",
  ]);
  expect(warnings.join("\n")).not.toContain("g-secret");
  // A plugin's switch: known while it is on; installed but off (or failed), said so rather than unknown.
  const plugin = { ...household, keys: [household.keys[0]!], houses: [{ ...house([owners[0]!]), features: { notes: true, mail: false, teleport: true } }] };
  expect(configWarnings(withBundledPlatforms(), knownAgents(), plugin, {
    known: (name) => name === "notes",
    switchOf: (name) => (name === "mail" ? { label: "Mail", failed: true } : undefined),
  })).toEqual([
    "workspace work: feature 'mail' is plugin Mail's switch; the plugin is not working (`house plugin ls` says why): it is kept as written, and applies once the plugin is on",
    "workspace work: feature 'teleport' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored",
  ]);
  expect(configWarnings(withBundledPlatforms(), knownAgents(), plugin, { known: () => false, switchOf: (name) => (name === "notes" ? { label: "Notes" } : undefined) })[0])
    .toBe("workspace work: feature 'notes' is plugin Notes's switch; the plugin is off: it is kept as written, and applies once the plugin is on");
});
