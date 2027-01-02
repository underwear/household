import { expect, test } from "bun:test";
import { chmodSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDigest, ConfigStore, NotFoundError } from "../../src/infra/config-store";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ENVIRONMENT_SETUP_MAX_BYTES } from "../../src/core/environment";
import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { channelField, channelSecrets } from "../../src/core/channels";
import { withBundledBots, withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";
import { knownAgents } from "../../src/app/agents";
import { workspaceProblems } from "../../src/core/workspace-problems";
import { HouseholdError } from "../../src/core/errors";
import { houseFeatures, unknownFeatures } from "../../src/core/house-features";
import { callerOwner, channelKey, channelName, type ChannelKindSpec } from "../../src/core/channels";
import { unavailableWords } from "../../src/app/channels";
import { z } from "zod";
import { issuesText } from "../../src/infra/config-schema";
import { tempDir } from "../helpers";
import { configParts } from "../../src/core/config-parts";
import { findHouse } from "../../src/core/household";

function store(initial?: string) {
  const path = join(tempDir(), "household.yaml");
  if (initial !== undefined) writeFileSync(path, initial);
  return { path, config: new ConfigStore(path, withHttpKinds, [], undefined, undefined, undefined, undefined, withBundledBots()), text: () => Bun.file(path).text() };
}

test("pet setup round-trips literal shell source in YAML, keeps comments, and clears independently", async () => {
  const { config, text } = store("# keep config\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: # keep pet\n");
  const setup = "\n  # keep indentation\ncat <<'EOF'\n  $HOME: literal # text\nEOF\nprintf 'done'  \n\n";
  await config.updatePetEnvironment("work", "sibling", { setup });
  expect((await config.load()).houses[0]!.pets[0]!.environment?.setup).toBe(setup);
  const written = await text();
  expect(written).toContain("# keep config");
  expect(written).toContain("# keep pet");
  expect(written).toMatch(/setup: \|/);
  await config.updatePet("work", "sibling", { title: "Title" });
  await config.updatePetEnvironment("work", "sibling", {});
  expect((await config.load()).houses[0]!.pets[0]!.environment?.setup).toBe(setup);
  await config.updatePetEnvironment("work", "sibling", { setup: null });
  expect((await config.load()).houses[0]!.pets[0]).toMatchObject({ title: "Title" });
  expect((await config.load()).houses[0]!.pets[0]).not.toHaveProperty("environment");
  expect(await text()).not.toContain("environment:");
  await config.updatePet("work", "sibling", { environment: { setup: "printf hi" } });
  await config.updatePetEnvironment("work", "sibling", { setup: "" });
  expect(await text()).not.toContain("environment:");
});

test("setup validates encoded size and NUL before writing, and accepts exactly the byte limit", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { environment: { setup: "é".repeat(ENVIRONMENT_SETUP_MAX_BYTES / 2) } });
  const before = await text();
  await expect(config.updatePetEnvironment("work", "sibling", { setup: "é".repeat(ENVIRONMENT_SETUP_MAX_BYTES / 2 + 1) })).rejects.toThrow("UTF-8 bytes at most");
  expect(await text()).toBe(before);
  await expect(config.updatePetEnvironment("work", "sibling", { setup: "echo before\0after" })).rejects.toThrow("NUL");
  expect(await text()).toBe(before);
  await expect(config.updatePetEnvironment("work", "missing", { setup: "echo hi" })).rejects.toThrow("no bot 'missing'");
});

test("hand-written setup rejects unknown environment fields and invalid source types", async () => {
  for (const environment of ["{setup: 12}", "{setup: true}", "{commands: echo}"]) {
    await expect(store(`houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n        environment: ${environment}\n`).config.load()).rejects.toThrow("invalid config");
  }
});

test("missing file is an empty household; a new house starts with an empty allowlist", async () => {
  const { config, text } = store();
  expect(await config.load()).toEqual({ daemon: {}, keys: [], houses: [] });
  await config.createHouse("work");
  await config.addPet("work", "sibling");
  expect(await config.load()).toEqual({
    daemon: {},
    keys: [],
    houses: [
      {
        name: "work",
        resources: { cpus: 8, memoryMiB: 8192 },
        network: { kind: "allowlist", allow: [] },
        features: { scouts: false, sideworkers: false }, // written out off: a new workspace's
        pets: [{ name: "sibling" }],
        people: { owners: [] },
        channels: [],
      },
    ],
  });
  expect(await text()).toBe(
    `version: ${CONFIG_VERSION}\n` + // a new config is written at the latest version
    "houses:\n  work:\n    resources:\n      cpus: 8\n      memoryMiB: 8192\n    network:\n      allow: []\n    features:\n      scouts: false\n      sideworkers: false\n    pets:\n      sibling: {}\n",
  );
});

test("domain errors surface and leave the file untouched", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  const before = await text();
  await expect(config.addPet("home", "sibling")).rejects.toThrow("unknown workspace 'home'");
  expect(await text()).toBe(before);
});

test("valueless keys (YAML null) read as empty and can be edited", async () => {
  const empty = store("houses:\n");
  expect(await empty.config.load()).toEqual({ daemon: {}, keys: [], houses: [] });
  await empty.config.createHouse("work");
  expect(await empty.text()).toBe("houses:\n  work:\n    resources:\n      cpus: 8\n      memoryMiB: 8192\n    network:\n      allow: []\n    features:\n      scouts: false\n      sideworkers: false\n");

  const { config, text } = store("houses:\n  work:\n    network:\n      allow:\n    pets:\n");
  expect(await config.load()).toEqual({
    daemon: {},
    keys: [],
    houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels: [] }],
  });
  await config.addPet("work", "sibling");
  expect(await text()).toBe("houses:\n  work:\n    network:\n      allow:\n    pets:\n      sibling: {}\n");
});

test("CLI edits keep hand-written comments, ordering and formatting", async () => {
  const handWritten = `# Oleg's household
houses:
  # the rich house
  work:
    network:
      allow: [api.anthropic.com, github.com, "db.internal:5432"] # keep me
    pets:
      sibling: # first pet
`;
  const { config, text } = store(handWritten);
  await config.addPet("work", "chair");
  await config.createHouse("home");
  const after = await text();
  expect(after).toStartWith("# Oleg's household\nhouses:\n  # the rich house\n  work:\n");
  expect(after).toContain("# keep me");
  expect(after).toContain("sibling: # first pet");
  expect(after.indexOf("chair")).toBeGreaterThan(after.indexOf("sibling"));
  expect(after.indexOf("home:")).toBeGreaterThan(after.indexOf("chair"));
  const household = await config.load();
  expect(household.houses.map((h) => [h.name, h.pets.map((pet) => pet.name)])).toEqual([
    ["work", ["sibling", "chair"]],
    ["home", []],
  ]);
  expect(household.houses[0]!.network.allow).toContainEqual({ host: "db.internal", port: 5432 });
});

test("a pet may name its agent; otherwise the app's default applies", async () => {
  const { config } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      a:\n      b: {}\n      c: {agent: codex}\n");
  expect((await config.load()).houses[0]!.pets).toEqual([
    { name: "a" },
    { name: "b" },
    { name: "c", agent: "codex" },
  ]);
});

test("the daemon section is optional and validated", async () => {
  expect((await store("daemon:\n  agentPort: 7400\n").config.load()).daemon).toEqual({ agentPort: 7400 });
  await expect(store("daemon:\n  agentPort: 70000\n").config.load()).rejects.toThrow("invalid config");
});

test("invalid hand edits are reported with their location", async () => {
  await expect(store("houses:\n  work:\n    netwrok: {}\n").config.load()).rejects.toThrow(/invalid config .*household\.yaml/);
  await expect(store("houses:\n  Work:\n    network: {allow: []}\n").config.load()).rejects.toThrow("at houses.Work");
  await expect(store("houses:\n  work:\n    network: {allow: ['a b']}\n").config.load()).rejects.toThrow(
    "'a b' is not host or host:port",
  );
  await expect(store("houses: [\n").config.load()).rejects.toThrow("invalid YAML");
});

test("a pet's title and aliases, the house's channels and owners are set from the CLI and read into the model", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling" });
  await config.addOwner("work", "telegram", "100200300");
  await config.addOwner("work", "telegram", " 100200300 "); // the same: nothing changes
  await config.addChannel("work", { kind: "telegram-private", token: "4242:work-bot-token", chat: "100200300", pets: ["sibling"], name: "DM" });
  expect(await text()).toBe(
    `version: ${CONFIG_VERSION}\n` + // a new config is written at the latest version
    "houses:\n  work:\n    resources:\n      cpus: 8\n      memoryMiB: 8192\n    network:\n      allow: []\n    features:\n      scouts: false\n      sideworkers: false\n    pets:\n      sibling:\n        title: Sibling\n    people:\n      owners:\n        telegram:\n          - 100200300\n" +
      "    channels:\n      - kind: telegram-private\n        name: DM\n        token: 4242:work-bot-token\n        chat: 100200300\n        pets:\n          - sibling\n",
  );
  const [house] = (await config.load()).houses;
  expect(house!.pets).toEqual([{ name: "sibling", title: "Sibling" }]);
  expect(house!.people).toEqual({ owners: [{ platform: "telegram", id: "100200300" }] });
  expect(house!.channels).toEqual([{ kind: "telegram-private", name: "DM", token: "4242:work-bot-token", chat: "100200300", pets: ["sibling"] }]);
  await config.addChannel("work", { kind: "telegram-private", token: "4242:work-bot-token", chat: "42" }); // no pets yet
  expect((await config.load()).houses[0]!.channels.map((channel) => channel.chat)).toEqual(["100200300", "42"]);
  expect((await config.removeChannel("work", "100200300")).removed).toMatchObject({ name: "DM" }); // by its chat
  expect((await config.removeChannel("work", " 42 ")).removed).toMatchObject({ chat: "42" });
  await expect(config.removeChannel("work", "42")).rejects.toThrow("workspace 'work' has no channel of chat '42' (its chats: none)");
  await config.removeOwner("work", "telegram", "100200300");
  expect((await config.load()).houses[0]).toMatchObject({ people: { owners: [] }, channels: [] });
  await expect(config.addChannel("home", { kind: "telegram-private", token: "x", chat: "1" })).rejects.toThrow("unknown workspace 'home'");
});

test("a channel's problems no longer make the config unreadable: they are its workspace's, in the check's words, and an edit that adds one is refused", async () => {
  const yaml = (channel: string, pets = "sibling:\n      diet: {title: Chef, aliases: [Šéf]}") =>
    `houses:\n  work:\n    network: {allow: []}\n    people: {owners: {telegram: [1]}}\n    pets:\n      ${pets}\n    channels:\n      - {kind: telegram-private, token: b, chat: 1, ${channel}}\n`;
  const [house] = (await store(yaml("pets: [sibling, diet], default: diet")).config.load()).houses;
  expect(house!.channels[0]).toEqual({ kind: "telegram-private", token: "b", chat: "1", pets: ["sibling", "diet"], default: "diet" });
  expect(house!.pets[1]).toEqual({ name: "diet", title: "Chef", aliases: ["Šéf"] });
  const problems = async (text: string) => workspaceProblems((await store(text).config.load()).houses, withHttpKinds()).map(({ house, issue, reason }) => [house, issue.message, reason]);
  expect(await problems(yaml("pets: [sibling, diet]"))).toEqual([["work", "houses.work.channels[0]: default is required when a channel has two bots or more (one of sibling, diet)", "channel 1 has two bots or more and no default one"]]);
  expect(await problems(yaml("pets: [ghost]"))).toEqual([["work", "houses.work.channels[0].pets: 'ghost' is not a bot of workspace work", "channel 1 lists a bot this workspace doesn't have"]]);
  expect(await problems(yaml("pets: [sibling, diet], default: diet", "sibling: {aliases: [šéf]}\n      diet: {aliases: [Šéf]}"))).toEqual([["work", "houses.work.channels[0]: bots sibling and diet both answer to 'Šéf'", "channel 1 has two bots that answer to the same name"]]);
  // The config's shape still refuses it whole: a bot's alias, a channel's bots.
  await expect(store(yaml("pets: [sibling]", "sibling: {aliases: ['a, b']}")).config.load()).rejects.toThrow("an alias has no , : or line break");
  // A channel's own fields are its kind's: one it refuses is its workspace's problem, said as the schema said it.
  const chat = await store(yaml("pets: []").replace("chat: 1", "chat: -100")).config.load();
  expect(chat.houses[0]!.channels[0]!.unavailable).toEqual({ cause: "fields", issues: [{ path: ["houses", "work", "channels", 0, "chat"], message: "must be a Telegram chat id (a private chat's: your user id, digits)" }] });
  expect(workspaceProblems(chat.houses, withHttpKinds()).map(({ reason }) => reason)).toEqual(["channel 1's settings: chat: must be a Telegram chat id (a private chat's: your user id, digits)"]);
  // A kind this build does not know: the channel is kept, unavailable, and nothing of its workspace is a problem.
  const unknown = await store(yaml("pets: []").replace("telegram-private", "whatsapp")).config.load();
  expect(unknown.houses[0]!.channels[0]).toEqual({ kind: "whatsapp", token: "b", chat: "1", pets: [], unavailable: { cause: "kind" } });
  expect(workspaceProblems(unknown.houses, withHttpKinds())).toEqual([]);
  // An edit that adds a problem is refused with today's words; one there already holds up no other edit.
  const { config, text, path } = store(yaml("pets: [ghost]"));
  await config.allowHost("work", "example.com");
  await config.addPet("work", "chair");
  const before = await text();
  await expect(config.addChannel("work", { kind: "telegram-dm", token: "b", chat: "2", pets: ["sibling", "diet"] })).rejects.toThrow(`invalid config ${path}:\n✖ houses.work.channels[1]: default is required when a channel has two bots or more (one of sibling, diet)`);
  expect(await text()).toBe(before);
  expect(before).toContain("example.com");
});

test("a pet's emoji: one emoji is written and read; anything else is a config error; null removes it", async () => {
  const { config, text } = store();
  const pets = async () => (await config.load()).houses[0]!.pets;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { emoji: "🦉" });
  expect(await text()).toContain("sibling:\n        emoji: 🦉\n");
  expect(await pets()).toEqual([{ name: "sibling", emoji: "🦉" }]);
  for (const bad of ["owl", "🦉🦉", "7"]) await expect(config.updatePet("work", "sibling", { emoji: bad })).rejects.toThrow("must be one emoji");
  await config.updatePet("work", "sibling", { emoji: "👩‍💻" });
  expect((await pets())[0]!.emoji).toBe("👩‍💻");
  await config.updatePet("work", "sibling", { emoji: "❤\u{200D}🔥" }); // written fully qualified
  expect(await text()).toContain("emoji: ❤\u{FE0F}\u{200D}🔥\n");
  await config.updatePet("work", "sibling", { emoji: "#\u{20E3}", title: "  Sibling  " });
  expect(await text()).toContain('emoji: "#\u{FE0F}\u{20E3}"'); // quoted: a bare # would start a comment
  expect((await pets())[0]).toEqual({ name: "sibling", title: "Sibling", emoji: "#\u{FE0F}\u{20E3}" });
  await config.updatePet("work", "sibling", { emoji: " ", title: " " }); // only spaces: the settings go
  expect(await pets()).toEqual([{ name: "sibling" }]);
});

test("a bot's home: web or a channel's chat, a bare YAML number read as the chat it is; empty refused", async () => {
  const yaml = (home: string) => `houses:\n  work:\n    network:\n      allow: []\n    pets:\n      sibling:\n        home: ${home}\n`;
  expect((await store(yaml("web")).config.load()).houses[0]!.pets[0]!.home).toBe("web");
  expect((await store(yaml("-5560911573")).config.load()).houses[0]!.pets[0]!.home).toBe("-5560911573");
  expect((await store(yaml('" 100200300 "')).config.load()).houses[0]!.pets[0]!.home).toBe("100200300");
  await expect(store(yaml('""')).config.load()).rejects.toThrow("home is empty: leave it out for the default");
  expect((await store(yaml("web").replace("        home: web\n", "        title: Sibling\n")).config.load()).houses[0]!.pets[0]!.home).toBeUndefined();
});

test("a pet's emoji read from YAML: fully qualified; unquoted # (null) says to quote it", async () => {
  const yaml = (emoji: string) => `houses:\n  work:\n    network:\n      allow: []\n    pets:\n      sibling:\n        emoji: ${emoji}\n`;
  expect((await store(yaml("❤")).config.load()).houses[0]!.pets[0]!.emoji).toBe("❤\u{FE0F}");
  await expect(store(yaml("#️⃣")).config.load()).rejects.toThrow('emoji is empty; quote it in YAML, e.g. emoji: "#️⃣"');
  await expect(store(yaml("©")).config.load()).rejects.toThrow("must be one emoji");
  expect((await store(yaml('"#️⃣"')).config.load()).houses[0]!.pets[0]!.emoji).toBe("#️⃣");
});

test("owners by platform: `owners: {telegram: [ids]}`; the old shapes say what to write instead; ids too large for YAML must be quoted", async () => {
  const yaml = (owners: string) => `houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:${owners}`;
  const owners = async (text: string) => (await store(yaml(text)).config.load()).houses[0]!.people.owners;
  expect(await owners("\n        telegram: [100200300, \"42\"]\n")).toEqual([{ platform: "telegram", id: "100200300" }, { platform: "telegram", id: "42" }]);
  expect(await owners(" {telegram: }\n")).toEqual([]);
  const replacement = "owners are listed by platform now; write:\n  owners:\n    telegram:\n      - 100200300\n      - 42";
  await expect(owners("\n        - 100200300\n        - telegram: 42\n")).rejects.toThrow(replacement); // a bare id (before platforms), or a pair (7040098)
  await expect(owners("\n        - 12345678901234567890\n")).rejects.toThrow('- "<the id, quoted>"'); // never a rounded number
  // A platform this build does not have is kept as written (its ids read as any): it matches nobody (the app's check says so).
  expect(await owners(" {Telegram: [1]}\n")).toEqual([{ platform: "Telegram", id: "1" }]);
  await expect(owners(" {whatsapp: [12345678901234567890]}\n")).rejects.toThrow("too large for a YAML number: quote it");
  await expect(owners(" {telegram: [12345678901234567890]}\n")).rejects.toThrow("too large for a YAML number: quote it");
  expect(await owners(' {telegram: ["12345678901234567890"]}\n')).toEqual([{ platform: "telegram", id: "12345678901234567890" }]); // quoted: kept (the app's check refuses it)
  await expect(owners(" {telegram: ['']}\n")).rejects.toThrow("an owner id is a number or a string");
  // The web chat is built in: no config lists it. Its workspace's problem (the config reads), in the words it had.
  const fieldsOf = async (text: string) => workspaceProblems((await store(text).config.load()).houses, withHttpKinds()).filter(({ fields }) => fields).map(({ issue }) => issuesText([issue])).join("\n");
  expect(await fieldsOf(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: web, token: b, chat: admin}\n`)).toBe("✖ Invalid discriminator value. Expected 'telegram-dm' | 'telegram-group' | 'telegram-plain-group' | 'telegram-private' | 'http-endpoint' | 'slack-private'\n  → at houses.work.channels[0].kind");
  const chat = `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-private, token: b, chat: 12345678901234567890}\n`;
  // A number YAML has rounded: the config is refused where it is, as it always was (an edit would write it back rounded).
  await expect(store(chat).config.load()).rejects.toThrow("✖ too large for a YAML number: quote it\n  → at houses.work.channels[0].chat");
});

test("an owner is a bare id or {id, note}; a note is one line of 200 characters at most; a channel may have one too", async () => {
  const yaml = (owners: string, channel = "") =>
    `houses:\n  work:\n    network: {allow: []}\n    people:\n      owners: ${owners}\n${channel ? `    channels:\n      - {kind: telegram-private, token: b, chat: 1, ${channel}}\n` : ""}`;
  const house = async (text: string) => (await store(text).config.load()).houses[0]!;
  expect((await house(yaml('{telegram: [100200300, {id: 777, note: " Vera "}]}'))).people.owners).toEqual([
    { platform: "telegram", id: "100200300" },
    { platform: "telegram", id: "777", note: "Vera" },
  ]);
  expect((await house(yaml("{telegram: [1]}", "note: test bot"))).channels[0]!.note).toBe("test bot");
  for (const [owners, error] of [
    ["{telegram: [{id: 7, name: x}]}", "an owner is an id, or {id, note}"],
    [`{telegram: [{id: 7, note: ${"x".repeat(201)}}]}`, "a note is 200 characters at most"],
    ['{telegram: [{id: 7, note: "a\\nb"}]}', "a note is plain text on one line"],
    ["{telegram: [{note: x}]}", "an owner is an id, or {id, note}"],
  ]) await expect(store(yaml(owners!)).config.load()).rejects.toThrow(error!);
});

test("an owner's note is added, changed and removed in place (comments kept); removing works by id whatever the shape", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:\n        telegram:\n          - 777 # Vera's\n");
  await config.addOwner("work", "telegram", "100200300", " my phone ");
  expect(await text()).toContain("- id: 100200300\n            note: my phone");
  await config.updateOwner("work", "telegram", "777", "Vera");
  expect(await text()).toContain("# Vera's");
  expect((await config.load()).houses[0]!.people.owners).toEqual([
    { platform: "telegram", id: "777", note: "Vera" },
    { platform: "telegram", id: "100200300", note: "my phone" },
  ]);
  await config.updateOwner("work", "telegram", "100200300", null); // a bare id again
  expect((await config.load()).houses[0]!.people.owners[1]).toEqual({ platform: "telegram", id: "100200300" });
  await config.removeOwner("work", "telegram", "777"); // an {id, note} item
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "100200300" }]);
  // The platform's last one: its key goes too.
  await config.removeOwner("work", "telegram", "100200300");
  expect((await config.load()).houses[0]!.people.owners).toEqual([]);
  expect(await text()).not.toContain("telegram:");
  await expect(config.updateOwner("work", "telegram", "1", "x")).rejects.toThrow("workspace 'work' has no owner telegram 1");
});

test("owners are added to and removed from their platform's list, the ids read as the schema reads them", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:\n        telegram:\n          - \"777\" # quoted\n");
  await config.addOwner("work", "telegram", "100200300");
  expect(await text()).toContain('- "777" # quoted\n          - 100200300');
  await config.removeOwner("work", "telegram", " 777 ");
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "100200300" }]);
  await expect(config.addOwner("work", "whatsapp", "1")).rejects.toThrow("unknown platform 'whatsapp' (known: telegram, http, slack)");
});

test("an edit that would break the config is refused and not written", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  await config.createHouse("home");
  await config.addPet("work", "sibling");
  await config.addOwner("home", "telegram", "1");
  const before = await text();
  await expect(config.addChannel("home", { kind: "telegram-private", token: "a b", chat: "1" })).rejects.toThrow("houses.home.channels[0].token");
  await expect(config.addChannel("home", { kind: "whatsapp", token: "b", chat: "1" })).rejects.toThrow("houses.home.channels[0].kind");
  await expect(config.addChannel("work", { kind: "telegram-private", token: "b", chat: "x1" })).rejects.toThrow("invalid config");
  await expect(config.addChannel("work", { kind: "telegram-private", token: "b", chat: "1", pets: ["ghost"] })).rejects.toThrow("'ghost' is not a bot of workspace work");
  await expect(config.addOwner("work", "telegram", " ")).rejects.toThrow("is not a person's id");
  await expect(config.addPet("work", "chair", { title: "x".repeat(65) })).rejects.toThrow("invalid config");
  expect(await text()).toBe(before);
});

test("the web UI's edits: hosts added at the end and removed one at a time, other entries keep their comments; a house goes", async () => {
  const { config, text } = store(`houses:
  work:
    network:
      allow:
        - github.com # code
        - db.internal:5432 # the database
  home: # keep this house
    network: {allow: []}
`);
  const added = await config.allowHost("work", " PyPI.org ");
  expect(added.household.houses[0]!.network.allow).toContainEqual({ host: "pypi.org", port: 443 }); // what it wrote
  expect(added).toMatchObject({ entry: "pypi.org", changed: true });
  expect(await config.allowHost("work", "pypi.org:443")).toMatchObject({ entry: "pypi.org", changed: false }); // the same endpoint: nothing changes
  expect(await config.disallowHost("work", "GitHub.com:443")).toMatchObject({ entry: "github.com", changed: true });
  expect(await config.disallowHost("work", "github.com")).toMatchObject({ entry: "github.com", changed: false }); // gone already: nothing changes
  expect(await text()).toContain("        - db.internal:5432 # the database\n        - pypi.org\n");
  expect(await text()).not.toContain("github.com");
  await config.allowHost("home", "example.com");
  expect(await text()).toContain("network: { allow: [ example.com ] }");

  expect((await config.deleteHouse("work")).houses.map((house) => house.name)).toEqual(["home"]);
  expect(await text()).toContain("# keep this house"); // the yaml library may move it below its key
});

test("a wildcard entry: written quoted, read back, kept with its comment, one per entry and port", async () => {
  const { config, text } = store(`houses:
  work:
    network:
      allow:
        - "*.github.com" # its subdomains
        - github.com
`);
  expect((await config.load()).houses[0]!.network.allow).toEqual([{ host: "*.github.com", port: 443 }, { host: "github.com", port: 443 }]);
  await config.allowHost("work", "*.GitHub.com:443"); // the same entry: nothing changes
  await config.allowHost("work", "*.example.com:8443");
  expect(await text()).toContain('        - "*.github.com" # its subdomains\n        - github.com\n        - "*.example.com:8443"\n');
  await config.disallowHost("work", "*.github.com");
  expect(await text()).not.toContain("*.github.com");
  expect(await text()).toContain("        - github.com\n"); // the apex is its own entry
  for (const bad of ["*.com", "api.*.com", "*foo.com", "*.0.1", "host:*"]) await expect(config.allowHost("work", bad)).rejects.toThrow(`'${bad}' is not host or host:port`);
  await expect(config.allowHost("work", "münchen.de")).rejects.toThrow("a non-ASCII host is written in punycode (xn--…)");
  for (const unquoted of ["[*.example.com]", "[*:*]", "[*:8080]", "\n        - *\n"]) {
    await expect(store(`houses:\n  work:\n    network:\n      allow: ${unquoted}\n`).config.load()).rejects.toThrow('a wildcard host is quoted: "*.example.com", "*"');
  }
  // A real alias is no wildcard: no hint.
  const alias = store("houses:\n  work:\n    network: {allow: [*github]}\n").config.load();
  await expect(alias).rejects.toThrow("Unresolved alias");
  await expect(alias).rejects.not.toThrow("a wildcard host is quoted");
});

test("the whole internet: written quoted in one spelling, removed in any", async () => {
  const { config, text } = store("houses:\n  work:\n    network:\n      allow: []\n");
  expect(await config.allowHost("work", " *:443 ")).toMatchObject({ entry: "*", changed: true });
  expect(await config.allowHost("work", "*:*")).toMatchObject({ entry: "*:*", changed: true });
  expect(await config.allowHost("work", "*:8080")).toMatchObject({ entry: "*:8080", changed: true });
  expect(await text()).toContain('allow: [ "*", "*:*", "*:8080" ]');
  expect((await config.load()).houses[0]!.network.allow).toEqual([{ host: "*", port: 443 }, { host: "*", port: "*" }, { host: "*", port: 8080 }]);
  expect(await config.disallowHost("work", "*:443")).toMatchObject({ entry: "*", changed: true });
  expect(await config.disallowHost("work", "*")).toMatchObject({ changed: false });
  expect(await text()).toContain('allow: [ "*:*", "*:8080" ]');
});

test("disallow removes an entry an alias stands for", async () => {
  // The anchor sits on an entry of another house.
  const { config, text } = store("houses:\n  home:\n    network:\n      allow: [&gh github.com]\n  work:\n    network:\n      allow: [*gh, pypi.org]\n");
  expect(await config.disallowHost("work", "github.com")).toMatchObject({ changed: true });
  expect(await text()).toContain("allow: [ pypi.org ]");
});

test("the web UI's edits are checked before anything is written", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  const before = await text();
  await expect(config.allowHost("work", "a b")).rejects.toThrow("'a b' is not host or host:port");
  await expect(config.disallowHost("work", "a b")).rejects.toThrow("'a b' is not host or host:port");
  await expect(config.allowHost("home", "example.com")).rejects.toThrow(NotFoundError);
  await expect(config.deleteHouse("home")).rejects.toThrow("unknown workspace 'home'");
  expect(await text()).toBe(before);
});

test("concurrent edits by two editors (each its own store, as the CLI and the daemon) lose nothing", async () => {
  const { path, config } = store("# shared\n");
  const other = new ConfigStore(path, withHttpKinds, []);
  const names = Array.from({ length: 12 }, (_, i) => `house-${i}`);
  await Promise.all(names.map((name, i) => (i % 2 ? config : other).createHouse(name)));
  expect((await config.load()).houses.map((house) => house.name).sort()).toEqual([...names].sort());
});

test("pets and channels are changed and removed in place: comments kept; a removed pet leaves every channel", async () => {
  const { config, text } = store(`houses:
  work:
    network: {allow: []}
    people: {owners: {telegram: [1]}}
    pets:
      sibling: # the first
      diet:
        title: Chef # shown in the chat
    channels:
      - kind: telegram-private # my DM
        token: b
        chat: 1
        pets: [sibling, diet]
        default: diet
`);
  await config.updatePet("work", "sibling", { title: "Sibling", aliases: ["Sib"], model: "sonnet", mode: "manual" });
  await config.updatePet("work", "diet", { title: null });
  await config.updateChannel("work", "1", { name: "DM", token: "b2" });
  let house = (await config.load()).houses[0]!;
  expect(house.pets).toEqual([{ name: "sibling", title: "Sibling", aliases: ["Sib"], model: "sonnet", mode: "manual" }, { name: "diet" }]);
  expect(house.channels[0]).toEqual({ kind: "telegram-private", name: "DM", token: "b2", chat: "1", pets: ["sibling", "diet"], default: "diet" });
  await config.removePet("work", "diet"); // the default, with one pet left: sibling is it now
  house = (await config.load()).houses[0]!;
  expect(house.pets.map((pet) => pet.name)).toEqual(["sibling"]);
  expect(house.channels[0]).toMatchObject({ pets: ["sibling"] });
  expect(house.channels[0]!.default).toBeUndefined();
  const yaml = await text();
  expect(yaml).toContain("# the first");
  expect(yaml).toContain("# my DM");
  await expect(config.updatePet("work", "ghost", {})).rejects.toThrow(NotFoundError);
  await expect(config.updateChannel("work", "9", {})).rejects.toThrow("workspace 'work' has no channel of chat '9'");
});

test("a check beyond the schema (the app's agents) refuses an edit that adds a problem; one typed in by hand still loads and can be fixed", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {model: big}\n");
  const config = new ConfigStore(path, withHttpKinds, [], (household) =>
    household.houses.flatMap((house) => house.pets.filter((pet) => pet.model === "big").map((pet) => `bot ${pet.name}: no model 'big'`)),
  );
  expect((await config.load()).houses[0]!.pets[0]!.model).toBe("big"); // loads: the web UI shows it, marked
  await config.allowHost("work", "example.com"); // other edits go on
  await expect(config.addPet("work", "chair", { model: "big" })).rejects.toThrow("bot chair: no model 'big'");
  expect(await Bun.file(path).text()).not.toContain("chair");
  await config.updatePet("work", "sibling", { model: "small" }); // an edit may fix it
  expect((await config.load()).houses[0]!.pets[0]!.model).toBe("small");
});

test("the config is written whole, through a symlink, always mode 600 (it holds keys and tokens); a load never sees an edit half done", async () => {
  const dir = tempDir();
  const real = join(dir, "real.yaml");
  writeFileSync(real, "houses:\n", { mode: 0o640 });
  chmodSync(real, 0o640);
  const link = join(dir, "household.yaml");
  symlinkSync(real, link);
  const config = new ConfigStore(link, withHttpKinds, []);
  await config.createHouse("work");
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toContain("work:");
  expect(statSync(real).mode & 0o777).toBe(0o600); // a 640 by hand is 600 after the first edit
  // No temp file left; beside the file itself, as its lock, the count of its writes every store shares (`revisionOf`).
  expect(readdirSync(dir).sort()).toEqual(["household.yaml", "real.yaml", "real.yaml.writes"]);
  const fresh = join(tempDir(), "household.yaml");
  await new ConfigStore(fresh, withHttpKinds, []).createHouse("work");
  expect(statSync(fresh).mode & 0o777).toBe(0o600);
  // Loads while edits run: each sees a whole config, before or after an edit.
  const names = Array.from({ length: 8 }, (_, i) => `house-${i}`);
  const loads: Promise<unknown>[] = [];
  await Promise.all(names.map(async (name) => {
    loads.push(config.load());
    await config.createHouse(name);
  }));
  await Promise.all(loads); // none threw (a half file would)
  expect((await config.load()).houses).toHaveLength(9);
});

test("a list edited item by item: what stays keeps its comment; no aliases is no aliases key; no pets is pets: []", async () => {
  const { config, text } = store(`houses:
  work:
    network: {allow: []}
    people: {owners: {telegram: [1]}}
    pets:
      sibling: {aliases: [Sib]}
      diet:
      chair:
    channels:
      - kind: telegram-private
        token: b
        chat: 1
        pets:
          - sibling # the first
          - diet # to go
        default: sibling
`);
  await config.updateChannel("work", "1", { pets: ["sibling", "chair"] });
  expect(await text()).toContain("          - sibling # the first\n          - chair\n");
  await config.updatePet("work", "sibling", { aliases: [] });
  expect(await text()).toContain("      sibling: {}\n");
  await config.updateChannel("work", "1", { pets: [], default: null });
  expect((await config.load()).houses[0]!.channels[0]!.pets).toEqual([]);
  await config.addChannel("work", { kind: "telegram-private", token: "b", chat: "2", name: "", pets: ["diet"] });
  expect(await text()).toContain("      - kind: telegram-private\n        token: b\n        chat: 2\n        pets:\n          - diet\n");
});

test("keys: added on top (before the houses), changed, removed; one a pet names cannot go; a pet names its key", async () => {
  const { config, text } = store("# my household\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n");
  await config.addKey("claude", { provider: "anthropic", value: " sk-ant-oat01-one ", note: "Max" });
  await config.addKey("api", { provider: "anthropic", value: "sk-ant-api03-two" });
  expect(await text()).toStartWith("# my household\nkeys:\n  claude:\n    provider: anthropic\n    value: sk-ant-oat01-one\n    note: Max\n  api:\n");
  await expect(config.addKey("claude", { provider: "anthropic", value: "x" })).rejects.toThrow("key 'claude' already exists");
  await expect(config.addKey("gpt", { provider: "mistral", value: "x" })).rejects.toThrow("unknown provider 'mistral' (known: anthropic, openai)");
  await expect(config.addKey("Bad Name", { provider: "anthropic", value: "x" })).rejects.toThrow("invalid key name");
  await expect(config.addKey("spaced", { provider: "anthropic", value: "a b" })).rejects.toThrow("a key's value is printable ASCII without spaces");
  // A long token (a JWT, a signed API token) fits, up to what a /secret in the chat may be.
  await config.addKey("long", { provider: "anthropic", value: "t".repeat(4096) });
  await expect(config.addKey("longer", { provider: "anthropic", value: "t".repeat(4097) })).rejects.toThrow("a key's value is longer than 4096 characters");
  await config.removeKey("long");
  await config.updateKey("claude", { value: "sk-ant-oat01-rotated", note: null });
  await config.updatePet("work", "sibling", { key: "claude" });
  const household = await config.load();
  expect(household.keys).toEqual([
    { name: "claude", provider: "anthropic", value: "sk-ant-oat01-rotated" },
    { name: "api", provider: "anthropic", value: "sk-ant-api03-two" },
  ]);
  expect(household.houses[0]!.pets).toEqual([{ name: "sibling", key: "claude" }]);
  await expect(config.removeKey("claude")).rejects.toThrow("key 'claude' is in use by work/sibling: give it another key first");
  await config.removeKey("api");
  await expect(config.removeKey("api")).rejects.toThrow(NotFoundError);
  await config.updatePet("work", "sibling", { key: null }); // the store has no check here; the app's says it needs one
  expect((await config.load()).houses[0]!.pets).toEqual([{ name: "sibling" }]);
});

test("a YAML error never quotes the file", async () => {
  const broken = "keys:\n  claude: {provider: anthropic, value: sk-ant-oat01-SECRET-VALUE: x: y}\n";
  const error = await store(broken).config.load().catch((caught: Error) => caught.message);
  expect(error).toContain("invalid YAML");
  expect(error).not.toContain("SECRET-VALUE");
});

test("a note of nothing is no note; a control or direction character is refused; a bare owner is a list of one", async () => {
  const yaml = (owners: string, channelNote = "") =>
    `houses:\n  work:\n    network: {allow: []}\n    people:\n      owners: ${owners}\n    channels:\n      - {kind: telegram-private, token: b, chat: 1${channelNote}}\n`;
  const house = async (text: string) => (await store(text).config.load()).houses[0]!;
  const read = await house(yaml('{telegram: [{id: 7, note: ""}, {id: 8, note: }]}', ", note: ''"));
  expect(read.people.owners).toEqual([{ platform: "telegram", id: "7" }, { platform: "telegram", id: "8" }]);
  expect(read.channels[0]!.note).toBeUndefined();
  for (const bad of ["a\\u0007b", "a\\u202Eb", "a\\u2028b", "a\\u2066b"]) {
    await expect(store(yaml(`{telegram: [{id: 7, note: "${bad}"}]}`)).config.load()).rejects.toThrow("a note is plain text on one line");
  }
  expect((await house(yaml('{telegram: [{id: 7, note: "a\\tb"}]}'))).people.owners[0]!.note).toBe("a\tb"); // a tab is fine
  expect((await house(yaml("{telegram: 777}"))).people.owners).toEqual([{ platform: "telegram", id: "777" }]);
});

test("owners: one there already takes the note given; a note set on {id, note} keeps its comments; a bare owner is edited as a list", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:\n        telegram:\n          - id: 777 # Vera's id\n            note: old\n          - 100200300\n");
  await config.addOwner("work", "telegram", "100200300", "my phone"); // there already: its note is set, in place
  await config.updateOwner("work", "telegram", "777", "Vera");
  expect(await text()).toContain("- id: 777 # Vera's id\n            note: Vera\n          - id: 100200300\n            note: my phone\n");
  await config.updateOwner("work", "telegram", "777", null);
  expect(await text()).toContain("- id: 777 # Vera's id\n          - id: 100200300");
  const bare = store("houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:\n        telegram: 777 # the only one\n");
  await bare.config.addOwner("work", "telegram", "42");
  expect((await bare.config.load()).houses[0]!.people.owners.map((owner) => owner.id)).toEqual(["777", "42"]);
  await bare.config.removeOwner("work", "telegram", "777");
  await bare.config.updateOwner("work", "telegram", "42", "x");
  expect((await bare.config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "42", note: "x" }]);
});

test("a channel edit can change the house's other channels in the same write (its bot's new token)", async () => {
  const { config } = store("houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-private, token: 1:old, chat: 1}\n      - {kind: telegram-private, token: 1:old, chat: 2}\n");
  const id = async (index: number) => config.channelRef(await config.load(), "work", index);
  await config.updateChannel("work", "1", { token: "1:new" }, [{ id: await id(1), chat: "2", fields: { token: "1:new" } }]);
  expect((await config.load()).houses[0]!.channels.map((channel) => channel.token)).toEqual(["1:new", "1:new"]);
  await config.addChannel("work", { kind: "telegram-private", token: "1:newer", chat: "3" }, [{ id: await id(0), chat: "1", fields: { token: "1:newer" } }, { id: await id(1), chat: "2", fields: { token: "1:newer" } }]);
  expect((await config.load()).houses[0]!.channels.map((channel) => channel.token)).toEqual(["1:newer", "1:newer", "1:newer"]);
});


test("explicit reasoning effort persists through add, edits, reload and clearing", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { reasoningEffort: "high" });
  expect((await config.load()).houses[0]!.pets[0]!.reasoningEffort).toBe("high");
  expect(await text()).toContain("reasoningEffort: high");
  await config.updatePet("work", "sibling", { title: "Sibling" });
  expect((await config.load()).houses[0]!.pets[0]!.reasoningEffort).toBe("high");
  await config.updatePet("work", "sibling", { reasoningEffort: "low" });
  expect((await config.load()).houses[0]!.pets[0]!.reasoningEffort).toBe("low");
  await config.updatePet("work", "sibling", { reasoningEffort: null });
  expect((await config.load()).houses[0]!.pets[0]!.reasoningEffort).toBeUndefined();
  expect(await text()).not.toContain("reasoningEffort");
  await config.updatePet("work", "sibling", { reasoningEffort: "high" });
  await config.updatePet("work", "sibling", { reasoningEffort: "" });
  expect(await text()).not.toContain("reasoningEffort");
});

test("bulk allowlist additions validate atomically, deduplicate normalized endpoints and preserve other edits", async () => {
  const { config, text, path } = store("houses:\n  work:\n    network:\n      allow:\n        - github.com # keep this\n");
  const before = await text();
  await expect(config.allowHosts("work", ["pypi.org", "bad host"])).rejects.toThrow();
  expect(await text()).toBe(before);
  const result = await config.allowHosts("work", ["GitHub.com:443", "PyPI.org", "pypi.org:443", "files.pythonhosted.org"]);
  expect(result.added).toEqual(["pypi.org", "files.pythonhosted.org"]);
  expect(await text()).toContain("github.com # keep this");
  expect((await config.allowHosts("work", ["pypi.org"])).added).toEqual([]);
  const other = new ConfigStore(path, withHttpKinds, []);
  await Promise.all([config.allowHosts("work", ["index.crates.io", "static.crates.io"]), other.allowHost("work", "example.org")]);
  expect((await config.load()).houses[0]!.network.allow.map((entry) => entry.host).sort()).toEqual(["github.com", "pypi.org", "files.pythonhosted.org", "index.crates.io", "static.crates.io", "example.org"].sort());
  await config.disallowHost("work", "index.crates.io");
  expect((await config.load()).houses[0]!.network.allow.some((entry) => entry.host === "static.crates.io")).toBe(true);
});


test("pet identifiers allow underscores through config edits, channel references and reload; other identifiers keep their alphabet", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  const title = "Φίλος 朋友 & café — 👩‍💻";
  await config.addPet("work", "my_pet-2", { title });
  await config.addChannel("work", { kind: "telegram-private", token: "token", chat: "1", pets: ["my_pet-2"], default: "my_pet-2" });
  const house = (await config.load()).houses[0]!;
  expect(house.pets).toEqual([{ name: "my_pet-2", title }]);
  expect(house.channels[0]).toMatchObject({ pets: ["my_pet-2"], default: "my_pet-2" });
  const before = await text();
  await expect(config.createHouse("my_house")).rejects.toThrow("invalid workspace name");
  await expect(config.addKey("my_key", { provider: "anthropic", value: "key" })).rejects.toThrow("invalid key name");
  await expect(config.updatePet("work", "my_pet-2", { agent: "my_agent" })).rejects.toThrow("invalid config");
  for (const title of ["first\nsecond", "hello\0world", "hello\u202Eworld", "x".repeat(65)]) {
    await expect(config.updatePet("work", "my_pet-2", { title })).rejects.toThrow("invalid config");
  }
  expect(await text()).toBe(before);
  await config.removePet("work", "my_pet-2");
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({ pets: [] });
});

test("a grant approved from chat is kept apart from the owner's allowlist: public addresses only, until the owner lists it", async () => {
  const { config, text } = store(`houses:
  work:
    network:
      allow:
        - github.com # code
`);
  expect(await config.grantHost("work", "API.example.org:8443")).toMatchObject({ entry: "api.example.org:8443", changed: true });
  expect(await config.grantHost("work", "api.example.org:8443")).toMatchObject({ changed: false });
  expect(await config.grantHost("work", "github.com")).toMatchObject({ changed: false }); // the owner's own already
  await expect(config.grantHost("work", "*.example.org")).rejects.toThrow("a grant names one exact host");
  expect(await text()).toContain("      granted:\n        - api.example.org:8443\n");
  expect((await config.load()).houses[0]!.network.allow).toEqual([{ host: "github.com", port: 443 }, { host: "api.example.org", port: 8443, reach: "public" }]);
  // The owner listing it on purpose makes it theirs (it may then reach a private address): it leaves `granted`.
  expect(await config.allowHost("work", "api.example.org:8443")).toMatchObject({ changed: true });
  expect((await config.load()).houses[0]!.network.allow).toEqual([{ host: "github.com", port: 443 }, { host: "api.example.org", port: 8443 }]);
  await config.disallowHost("work", "api.example.org:8443");
  await config.grantHost("work", "docs.example.org");
  expect(await config.disallowHost("work", "docs.example.org")).toMatchObject({ changed: true }); // removed from either list
  expect((await config.load()).houses[0]!.network.allow).toEqual([{ host: "github.com", port: 443 }]);
  await expect(store("houses:\n  work:\n    network: {allow: [], granted: ['*']}\n").config.load()).rejects.toThrow("a grant names one exact host");
});

test("a new workspace has scouts, sideworkers and previews off, written out; owner-controlled features and preview settings persist", async () => {
  const { houseFeatures, previewSwitch } = await import("../../src/core/house-features");
  const { config, text } = store();
  await config.createHouse("work");
  const made = (await config.load()).houses[0]!;
  expect([made.features, houseFeatures(made), previewSwitch(made)]).toEqual([{ scouts: false, sideworkers: false }, { sideworkers: false, scouts: false }, false]);
  // A workspace typed in by hand without features beside it: as it always read, sideworkers on; nothing rewrites it.
  const typed = store(`version: ${CONFIG_VERSION}\nhouses:\n  old:\n    network: { allow: [] }\n`);
  await typed.config.createHouse("fresh");
  const [old, fresh] = (await typed.config.load()).houses;
  expect([old!.features, houseFeatures(old!), houseFeatures(fresh!)]).toEqual([undefined, { sideworkers: true, scouts: false }, { sideworkers: false, scouts: false }]);
  expect(await typed.text()).toStartWith(`version: ${CONFIG_VERSION}\nhouses:\n  old:\n    network: { allow: [] }\n  fresh:\n`);
  await config.setHouseFeatures("work", { features: { preview: true, sideworkers: false }, preview: { bindAddress: "0.0.0.0", publicHost: "preview.example.com" } });
  expect((await config.load()).houses[0]).toMatchObject({ features: { preview: true, sideworkers: false }, preview: { bindAddress: "0.0.0.0", publicHost: "preview.example.com" } });
  const before = await text();
  await expect(config.setHouseFeatures("work", { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "http://localhost:8780" } })).rejects.toThrow();
  expect(await text()).toBe(before);
});

test("a pet's lifecycle is written whole, a multi-line message as a block, read back; null removes it", async () => {
  const { config, text } = store("houses:\n  work:\n    network:\n      allow:\n    pets:\n      sibling:\n");
  await config.updatePet("work", "sibling", { lifecycle: { enabled: true, every: "weekly", at: "04:00", weekday: "sunday", day: 5, notice: 10, shutdown: "Save.\nThen stop." } });
  expect(await text()).toContain("      sibling:\n        lifecycle:\n          enabled: true\n          every: weekly\n          at: 04:00\n          notice: 10\n          weekday: sunday\n          shutdown: |-\n            Save.\n            Then stop.\n");
  expect((await config.load()).houses[0]!.pets[0]!.lifecycle).toEqual({ enabled: true, every: "weekly", at: "04:00", weekday: "sunday", notice: 10, shutdown: "Save.\nThen stop." });
  await config.updatePet("work", "sibling", { lifecycle: null });
  expect((await config.load()).houses[0]!.pets[0]!.lifecycle).toBeUndefined();
  expect(await text()).not.toContain("lifecycle");
});

test("Slack DM configuration round-trips alongside Telegram; workspace identities and app token are retained", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n");
  await config.addOwner("work", "slack", "TTEST:UOWNER");
  await config.addChannel("work", { kind: "slack-private", chat: "TTEST:DTEST", token: "xoxb-synthetic-0000000000000000", appToken: "xapp-1-ATEST-synthetic-00000000", pets: ["sibling"] });
  const house = (await config.load()).houses[0]!;
  expect(house.people.owners).toContainEqual({ platform: "slack", id: "TTEST:UOWNER" });
  // Its app token is read as one of its kind's own fields (p4-design.md §4.1), the YAML as it ever was: a key of the channel.
  expect(house.channels[0]).toMatchObject({ kind: "slack-private", chat: "TTEST:DTEST", fields: { appToken: "xapp-1-ATEST-synthetic-00000000" } });
  expect("appToken" in house.channels[0]!).toBe(false);
  expect([channelField(house.channels[0]!, "appToken"), channelSecrets(knownChannelKinds(), house.channels[0]!)]).toEqual(["xapp-1-ATEST-synthetic-00000000", [["token", "xoxb-synthetic-0000000000000000"], ["appToken", "xapp-1-ATEST-synthetic-00000000"]]]);
  const written = await text();
  expect(written).toContain("appToken: xapp-1-ATEST-synthetic-00000000");
  expect(written).not.toContain("fields");
  // An edit of something else leaves it where it is, as it is.
  await config.updatePet("work", "sibling", { title: "Sib" });
  expect((await text()).replace("        title: Sib\n", "")).toBe(written);
  await expect(config.addChannel("work", { kind: "slack-private", chat: "TTEST:CGROUP", token: "xoxb-fake", appToken: "xapp-fake", pets: [] })).rejects.toThrow("workspace:DM");
  await expect(config.addChannel("work", { kind: "slack-private", chat: "TTEST:DOTHER", token: "xoxb-fake", pets: [] })).rejects.toThrow("appToken");
});

test("connecting a channel and its owner is atomic and preserves an existing owner's note", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  const before = await text();
  await expect(config.addChannel("work", { kind: "telegram-private", token: "bot", chat: "123", pets: ["missing"] }, [], { platform: "telegram", id: "123" })).rejects.toThrow();
  expect(await text()).toBe(before);
  await config.addChannel("work", { kind: "telegram-private", token: "bot", chat: "123" }, [], { platform: "telegram", id: "123" });
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "123" }]);
  await config.updateOwner("work", "telegram", "123", "keep me");
  await config.addChannel("work", { kind: "telegram-private", token: "bot", chat: "456" }, [], { platform: "telegram", id: "123" });
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "123", note: "keep me" }]);
});

test("Telegram forum groups persist negative supergroup ids and reject private/basic group ids", async () => {
  const {config} = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n");
  await config.addChannel("work", {kind:"telegram-group", token:"123456:fake-token", chat:"-1001234567890", pets:["sibling"]});
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({kind:"telegram-group",chat:"-1001234567890",pets:["sibling"]});
  for (const chat of ["1234567890", "-12345", "-1009007199254740992"]) {
    await expect(config.addChannel("work", {kind:"telegram-group", token:"123456:fake-token",chat,pets:[]})).rejects.toThrow();
  }
});

test("Telegram groups without topics take any group id, basic or supergroup, and no private one", async () => {
  const {config} = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n");
  await config.addChannel("work", {kind:"telegram-plain-group", token:"123456:fake-token", chat:"-5560911573", pets:["sibling"]});
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({kind:"telegram-plain-group",chat:"-5560911573",pets:["sibling"]});
  await config.addChannel("work", {kind:"telegram-plain-group", token:"123456:fake-token", chat:"-1001234567890", pets:[]});
  for (const chat of ["1234567890", "-0123", "-9007199254740993", "group"]) {
    await expect(config.addChannel("work", {kind:"telegram-plain-group", token:"123456:fake-token", chat, pets:[]})).rejects.toThrow();
  }
  // One chat, one mode is Telegram's own rule now, its plugin's messenger's (it refuses the later channel when it opens
  // them: test/app/channels.test.ts): the config takes both.
  await config.addChannel("work", {kind:"telegram-group", token:"123456:fake-token", chat:"-1001234567890", pets:[]});
});

test("another harness drops the settings of the one before; the same harness keeps them", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {agent: codex-app-server, settings: {chatgptApps: \"true\"}}\n");
  await config.updatePet("work", "sibling", { agent: "codex-app-server", model: "gpt-6" });
  expect((await config.load()).houses[0]!.pets[0]!.settings).toEqual({ chatgptApps: "true" });
  await config.updatePet("work", "sibling", { agent: "claude-code-tmux", model: "sonnet", settings: { subagentModel: "haiku" } });
  expect((await config.load()).houses[0]!.pets[0]!.settings).toEqual({ subagentModel: "haiku" });
  expect(await text()).not.toContain("chatgptApps");
  // Named for the first time, the default harness is not another one.
  const plain = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {settings: {subagentModel: haiku}}\n");
  await plain.config.updatePet("work", "sibling", { agent: "claude-code-tmux" });
  expect((await plain.config.load()).houses[0]!.pets[0]!.settings).toEqual({ subagentModel: "haiku" });
  // Removed (null or ""): back on the default harness, which is no other one for it.
  await plain.config.updatePet("work", "sibling", { agent: null });
  expect((await plain.config.load()).houses[0]!.pets[0]!.settings).toEqual({ subagentModel: "haiku" });
  const codex = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {agent: codex-app-server, settings: {chatgptApps: \"true\"}}\n");
  await codex.config.updatePet("work", "sibling", { agent: null });
  expect((await codex.config.load()).houses[0]!.pets[0]!.settings).toBeUndefined();
});

test("forwarding General: written as true when on, removed when off; refused for a plain Telegram DM", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n");
  await config.addChannel("work", { kind: "telegram-group", token: "123456:fake-token", chat: "-1001234567890", pets: ["sibling"], forwardGeneral: true });
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({ kind: "telegram-group", forwardGeneral: true });
  expect(await text()).toContain("forwardGeneral: true");
  await config.updateChannel("work", "-1001234567890", { forwardGeneral: null });
  expect((await config.load()).houses[0]!.channels[0]!.forwardGeneral).toBeUndefined();
  expect(await text()).not.toContain("forwardGeneral");
  await config.addChannel("work", { kind: "telegram-private", token: "123456:fake-token", chat: "123", pets: ["sibling"], forwardGeneral: true });
  expect((await config.load()).houses[0]!.channels[1]).toMatchObject({ kind: "telegram-private", forwardGeneral: true });
  await expect(config.addChannel("work", { kind: "telegram-dm", token: "123456:fake-token", chat: "124", pets: [], forwardGeneral: true })).rejects.toThrow();
});

test("ordinary Telegram DM persists; a threaded one of the same bot chat is the plugin's messenger's to refuse, not the config's", async () => {
  const { config } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n");
  await config.addChannel("work", { kind: "telegram-dm", token: "123456:fake-token", chat: "123", pets: ["sibling"] });
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({ kind: "telegram-dm", chat: "123", pets: ["sibling"] });
  await config.addChannel("work", { kind: "telegram-private", token: "123456:fake-token", chat: "123", pets: [] });
  await expect(config.addChannel("work", { kind: "telegram-dm", token: "123456:fake-token", chat: "-100123", pets: [] })).rejects.toThrow();
});

test("volumes: added, changed and removed in the YAML; a removed bot leaves its volumes; unknown bots and bad paths refused", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n      helper:\n");
  await config.putVolume("work", "photos", { path: "/Users/me/Pictures", access: "read", bots: ["sibling", "helper"], note: "family" }, { create: true });
  expect((await config.load()).houses[0]!.volumes).toEqual([{ name: "photos", path: "/Users/me/Pictures", access: "read", bots: ["sibling", "helper"], note: "family" }]);
  expect(await text()).toContain("volumes:\n      photos:\n        path: /Users/me/Pictures");
  await expect(config.putVolume("work", "photos", { path: "/x", access: "read", bots: [] }, { create: true })).rejects.toThrow("already exists");
  await expect(config.putVolume("work", "other", { path: "/x", access: "read", bots: ["ghost"] }, { create: true })).rejects.toThrow("unknown bot");
  await expect(config.putVolume("work", "other", { path: "relative", access: "read", bots: [] }, { create: true })).rejects.toThrow("absolute");
  await expect(config.putVolume("work", "Bad", { path: "/x", access: "read", bots: [] }, { create: true })).rejects.toThrow();
  await expect(config.putVolume("work", "photos", { path: "/x", access: "write", bots: [] }, { expected: null })).rejects.toThrow("changed while awaiting approval");
  await config.removePet("work", "helper");
  expect((await config.load()).houses[0]!.volumes![0]!.bots).toEqual(["sibling"]);
  await config.putVolume("work", "photos", { path: "/Users/me/Pictures", access: "write", bots: ["sibling"] });
  expect((await config.load()).houses[0]!.volumes![0]).toMatchObject({ access: "write" });
  await config.removeVolume("work", "photos");
  expect((await config.load()).houses[0]).not.toHaveProperty("volumes");
  expect(await text()).not.toContain("volumes");
});

test("a volume naming a bot the workspace has not is its workspace's problem: the config reads, an edit adding one is refused", async () => {
  const { config, path } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n    volumes:\n      a:\n        path: /x\n        access: read\n        bots: [ghost]\n");
  const household = await config.load();
  expect(workspaceProblems(household.houses, withHttpKinds()).map(({ house, issue, reason }) => [house, issue.message, reason])).toEqual([["work", "volume 'work/a' is for unknown bot 'ghost'", "volume 1 is for a bot this workspace doesn't have"]]);
  await config.allowHost("work", "example.com"); // it holds up no other edit
  void path;
  await config.putVolume("work", "a", { path: "/x", access: "read", bots: ["sibling"] }); // fixed here
  expect(workspaceProblems((await config.load()).houses, withHttpKinds())).toEqual([]);
});

test("an edit's evidence: the digests of the text it replaces and of the text it writes, said before the write; a hook that throws stops it", async () => {
  const file = join(tempDir(), "household.yaml");
  const store = new ConfigStore(file, withHttpKinds, []);
  await store.createHouse("work");
  await store.addPet("work", "sibling", {});
  const before = readFileSync(file, "utf8");
  expect(await store.digest()).toBe(configDigest(before));
  // Stopped before its write: the file is as it was.
  await expect(store.removePet("work", "sibling", { beforeWrite: () => { throw new Error("no record of it"); } })).rejects.toThrow("no record of it");
  expect(readFileSync(file, "utf8")).toBe(before);
  const seen: string[] = [];
  await store.removePet("work", "sibling", {
    beforeWrite: (evidence) => { seen.push(`before-write ${evidence.before === configDigest(before)} ${readFileSync(file, "utf8") === before}`); seen.push(`after:${evidence.after}`); },
    afterWrite: () => { seen.push(`after-write ${configDigest(readFileSync(file, "utf8"))}`); },
  });
  expect(seen).toEqual(["before-write true true", `after:${configDigest(readFileSync(file, "utf8"))}`, `after-write ${configDigest(readFileSync(file, "utf8"))}`]);
  expect(await store.digest()).toBe(configDigest(readFileSync(file, "utf8")));
});

test("a volume's write runs the caller's last check under the config's lock, as part of the write: refused, nothing is written", async () => {
  const { config, text } = store("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n");
  const before = await text();
  let checked = false;
  await expect(config.putVolume("work", "photos", { path: "/Users/me/Pictures", access: "read", bots: ["sibling"] }, { create: true, verify: () => { checked = true; throw new Error("sibling was made again"); } })).rejects.toThrow("sibling was made again");
  expect([checked, await text()]).toEqual([true, before]);
});

test("a channel of a kind this Household doesn't have reads, kept as written and unavailable: an edit elsewhere keeps its values and comments; one more is refused; it can be removed", async () => {
  const unknown = `      # the team's room, from a messenger plugin
      - kind: matrix-room # its kind
        name: Team
        chat: "!abc:example.org"
        token: syt-not-a-real-token # keep this
        homeserver: https://m.example.org
        pets: [ sibling ]
        encryption: { enabled: true, devices: [ a, b ] }
`;
  const { config, text, path } = store(`version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: { allow: [] }\n    pets:\n      sibling:\n    channels:\n${unknown}      - { kind: telegram-private, token: "1:a", chat: 1, pets: [sibling] }\n`);
  const [house] = (await config.load()).houses;
  expect(house!.channels).toEqual([
    { kind: "matrix-room", name: "Team", token: "syt-not-a-real-token", chat: "!abc:example.org", pets: ["sibling"], unavailable: { cause: "kind" } },
    { kind: "telegram-private", token: "1:a", chat: "1", pets: ["sibling"] },
  ]);
  expect(workspaceProblems((await config.load()).houses, withHttpKinds())).toEqual([]);
  // Edits elsewhere, the channel after it included: its block stays as it was written, comments and all.
  await config.addPet("work", "chair");
  await config.allowHost("work", "example.com");
  await config.updateChannel("work", "1", { name: "DM", pets: ["sibling", "chair"], default: "sibling" });
  await config.setTimezone("Europe/Madrid");
  expect(await text()).toContain(unknown);
  expect((await config.load()).houses[0]!.channels[0]).toEqual(house!.channels[0]!);
  // One more of a kind this build doesn't know is not written: refused as the schema refused it.
  const before = await text();
  await expect(config.addChannel("work", { kind: "matrix-room", token: "t", chat: "!other:example.org" })).rejects.toThrow(`invalid config ${path}:\n✖ Invalid discriminator value. Expected 'telegram-dm' | 'telegram-group' | 'telegram-plain-group' | 'telegram-private' | 'http-endpoint' | 'slack-private'\n  → at houses.work.channels[2].kind`);
  expect(await text()).toBe(before);
  // The generic paths work on it: a bot's removal takes it out of its bots, and it is removed by its chat.
  await config.removePet("work", "sibling");
  expect((await config.load()).houses[0]!.channels[0]!.pets).toEqual([]);
  expect(await text()).toContain("homeserver: https://m.example.org\n        pets: []\n        encryption: { enabled: true, devices: [ a, b ] }\n");
  expect((await config.removeChannel("work", config.channelRef(await config.load(), "work", 0))).removed).toMatchObject({ kind: "matrix-room", chat: "!abc:example.org" });
  expect(await text()).not.toContain("matrix-room");
});

test("a config of known kinds only reads and writes back byte for byte: reading changes nothing, an edit and its undo leave the file as it was", async () => {
  const { config, text, path } = store();
  await config.createHouse("work");
  await config.addPet("work", "sibling");
  await config.addPet("work", "chair");
  // The HTTP channel plugin's switch, as a features registry with it on names it.
  await config.setHouseFeatures("work", { features: { httpChannels: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["httpChannels"]);
  await config.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1", pets: ["sibling", "chair"], default: "chair", forwardGeneral: true } as never);
  await config.addChannel("work", { kind: "telegram-group", token: "1:a", chat: "-1001234567890", pets: ["sibling"], name: "Team", note: "the team" });
  await config.addChannel("work", { kind: "slack-private", token: "xoxb-1", appToken: "xapp-1", chat: "T1:D1", pets: ["chair"] } as never);
  await config.addChannel("work", { kind: "http-endpoint", token: "x".repeat(20), chat: "homepod", port: "8790", bindAddress: "127.0.0.1", authHeader: "Authorization", waitSeconds: "20", replyText: "Got it.", pets: ["sibling"] } as never);
  // With a comment of the owner's at the top, and one on the endpoint's line.
  const written = `# our household\n${(await text()).replace("kind: http-endpoint\n", "kind: http-endpoint # the HomePod's\n")}`;
  expect(written).toContain("# the HomePod's");
  await Bun.write(path, written);
  await config.load();
  expect(await text()).toBe(written);
  await config.allowHost("work", "example.com");
  expect(await text()).not.toBe(written);
  await config.disallowHost("work", "example.com");
  expect(await text()).toBe(written);
  expect(workspaceProblems((await config.load()).houses, withHttpKinds())).toEqual([]);
});

test("a channel's own fields, read by its kind: what a write that breaks them is refused with is what it always was, at its place (a field missing: required)", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ kind: "telegram-private", token: "1:a", chat: "x1" }, "✖ must be a Telegram chat id (a private chat's: your user id, digits)\n  → at houses.work.channels[0].chat"],
    [{ kind: "telegram-private", token: "a b", chat: "1" }, "✖ a bot token is printable ASCII without spaces\n  → at houses.work.channels[0].token"],
    [{ kind: "telegram-private", token: " ", chat: "1" }, "✖ a bot token is empty\n  → at houses.work.channels[0].token\n✖ a bot token is printable ASCII without spaces\n  → at houses.work.channels[0].token"],
    [{ kind: "telegram-private", chat: "1" }, "✖ required\n  → at houses.work.channels[0].token"],
    [{ kind: "telegram-private", token: "1:a", chat: "1", extra: 2 }, '✖ Unrecognized key: "extra"\n  → at houses.work.channels[0]'],
    [{ kind: "telegram-dm", token: "1:a", chat: "1", forwardGeneral: true }, '✖ Unrecognized key: "forwardGeneral"\n  → at houses.work.channels[0]'],
    [{ kind: "telegram-group", token: "1:a", chat: "-5" }, "✖ must be a Telegram supergroup id (-100…)\n  → at houses.work.channels[0].chat"],
    [{ kind: "telegram-plain-group", token: "1:a", chat: "5" }, "✖ must be a Telegram group id (a negative number)\n  → at houses.work.channels[0].chat"],
    [{ kind: "slack-private", token: "xoxb-1", chat: "x", appToken: "xapp-1" }, "✖ Slack private address must be T…:D… (workspace:DM)\n  → at houses.work.channels[0].chat"],
    [{ kind: "slack-private", token: "xoxb-1", chat: "T1:D1" }, "✖ required\n  → at houses.work.channels[0].appToken"],
    [{ kind: "http-endpoint", token: "short", chat: "hp", port: "8790", replyText: "ok" }, "✖ an endpoint token has at least 16 characters\n  → at houses.work.channels[0].token"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "x", replyText: "ok" }, "✖ Invalid input\n  → at houses.work.channels[0].port"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "70000", replyText: "ok" }, "✖ a port is 1 to 65535\n  → at houses.work.channels[0].port"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "8790", replyText: "ok", bindAddress: "x" }, "✖ Use an IPv4 or IPv6 listening address\n  → at houses.work.channels[0].bindAddress"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "8790", replyText: "ok", authHeader: "a b" }, "✖ a header name: letters, digits and -\n  → at houses.work.channels[0].authHeader"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "8790", replyText: "ok", waitSeconds: "999" }, "✖ waiting is 0 to 120\n  → at houses.work.channels[0].waitSeconds"],
    [{ kind: "http-endpoint", token: "x".repeat(20), chat: "hp", port: "8790" }, "✖ required\n  → at houses.work.channels[0].replyText"],
  ];
  for (const [channel, said] of cases) {
    const { config, text, path } = store();
    await config.createHouse("work");
    const before = await text();
    await expect(config.addChannel("work", channel as never)).rejects.toThrow(`invalid config ${path}:\n${said}`);
    expect(await text()).toBe(before);
  }
});

test("what keeps a workspace from applying, though the config reads, is refused as an edit adds it, in the words the config check always had", async () => {
  const { config, path } = store();
  await config.createHouse("work");
  await config.addPet("work", "sibling");
  await config.addChannel("work", { kind: "telegram-private", token: "11:aa", chat: "1", pets: ["sibling"] });
  await config.createHouse("home");
  await config.addSecret("work", "one", { value: "v", hosts: ["a.example.com"], env: "TOKEN" });
  const refused = (said: string) => `invalid config ${path}:\n${said}`;
  await expect(config.addChannel("home", { kind: "telegram-dm", token: "11:aa", chat: "2" })).rejects.toThrow(refused("✖ houses.home.channels[0].token: the same bot as workspace work's, and a bot serves one workspace"));
  // (One chat, one mode is Telegram's plugin's rule now: its messenger refuses the later one, not the config.)
  await expect(config.addSecret("work", "two", { value: "v", hosts: ["b.example.com"], env: "TOKEN" })).rejects.toThrow(refused("✖ secrets 'one' and 'two' use the same environment variable 'TOKEN' in workspace 'work'"));
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await expect(config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 3600, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "telegram-bot", token: "11:zzzzzzzzzzzzzzzzzzzzzzzz" } } as never, true)).rejects.toThrow(refused("✖ Inbox 'work/feed': Telegram bot is already used by a channel or another inbox. Use a dedicated bot."));
  expect(workspaceProblems((await config.load()).houses, withHttpKinds())).toEqual([]);
});

test("any kind reads: one that is not a plain name is unavailable like any other unknown one, and shown as such, never as written", async () => {
  const { config } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: "example/matrix room\\n", chat: 1}\n      - {kind: example/matrix, chat: 2}\n`);
  const [house] = (await config.load()).houses;
  expect(house!.channels.map(({ kind, unavailable }) => [kind, unavailable])).toEqual([["example/matrix room\n", { cause: "kind" }], ["example/matrix", { cause: "kind" }]]);
  expect(house!.channels.map((channel) => channelName(withHttpKinds(), channel))).toEqual(["(a kind that is not a plain name)", "example/matrix"]);
  await expect(store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: "", chat: 1}\n`).config.load()).rejects.toThrow("a channel's kind is empty");
});

test("a bare whole number past 2^53 in any channel's own fields, read or not, is refused where it is: quoted, it is kept as written through edits", async () => {
  const yaml = (chat: string, extra = "") => `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, chat: ${chat}${extra}}\n`;
  await expect(store(yaml("12345678901234567890")).config.load()).rejects.toThrow("✖ too large for a YAML number: quote it\n  → at houses.work.channels[0].chat");
  await expect(store(yaml("1", ", rooms: [{id: 12345678901234567890}]")).config.load()).rejects.toThrow("✖ too large for a YAML number: quote it\n  → at houses.work.channels[0].rooms[0].id");
  const { config, text } = store(yaml('"12345678901234567890"', ", size: 9007199254740991"));
  await config.allowHost("work", "example.com");
  expect(await text()).toContain('chat: "12345678901234567890", size: 9007199254740991 }');
});

test("an edit that adds one more of a problem already there is refused: problems are counted, not only named", async () => {
  const { config, text, path } = store(`houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n    channels:\n      - {kind: telegram-private, token: "1:a", chat: 1, pets: [sibling]}\n      - {kind: telegram-private, token: "1:a", chat: 1, pets: [sibling]}\n      - {kind: matrix-room, chat: r}\n      - {kind: matrix-room, chat: r}\n`);
  await config.allowHost("work", "example.com"); // what is there holds up no other edit
  const before = await text();
  await expect(config.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1", pets: ["sibling"] })).rejects.toThrow(`invalid config ${path}:\n✖ houses.work.channels[4]: the same chat as an earlier channel (telegram-private, chat 1)`);
  await expect(config.addChannel("work", { kind: "matrix-room", chat: "r" } as never)).rejects.toThrow("houses.work.channels[4].kind");
  expect(await text()).toBe(before);
  // Removing one of them is fine.
  await config.removeChannel("work", config.channelRef(await config.load(), "work", 1));
  expect(workspaceProblems((await config.load()).houses, withHttpKinds())).toEqual([]);
});

test("an inbox on a bot a channel reads, typed in by hand, is renamed all the same (a migration's rename): its problem is its bot's, not its name's", async () => {
  const { config } = store(`houses:\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n    pets:\n      sibling:\n    channels:\n      - {kind: telegram-private, token: "11:aa", chat: 1, pets: [sibling]}\n    inboxes:\n      - {name: feed, title: Feed, enabled: true, intervalSeconds: 3600, channel: "1", pets: [sibling], quiet: [], delivery: announce, initial: new, source: {kind: telegram-bot, token: "11:zzzzzzzzzzzzzzzzzzzzzzzz"}}\n`);
  expect(workspaceProblems((await config.load()).houses, withHttpKinds(), withBundledBots()).map(({ reason }) => reason)).toEqual(["inbox 1 reads a bot a channel or another inbox already reads"]);
  await config.renameInbox("work", "feed", "news", () => true);
  expect((await config.load()).houses[0]!.inboxes!.map(({ name }) => name)).toEqual(["news"]);
});

test("a channel is removed or changed by its id, which names that one channel as it is: never another on the same chat, one without a chat too; a stale id or an ambiguous chat is refused", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n    channels:\n      - {kind: telegram-dm, token: "1:a", chat: 5, pets: [sibling]}\n      - {kind: matrix-room, chat: 5}\n      - {kind: matrix-room, homeserver: x}\n      - {kind: other-room, homeserver: y}\n`);
  const ids = async () => { const read = await config.load(); return read.houses[0]!.channels.map((_, index) => config.channelRef(read, "work", index)); };
  const [dm, unknown, chatless] = await ids();
  // By chat: the one channel this build reads there (the unknown one on the same chat is never it).
  expect(config.findChannel(await config.load(), "work", "5")).toMatchObject({ index: 0, channel: { kind: "telegram-dm" } });
  // The unknown one on chat 5, by its id: the Telegram DM stays.
  expect((await config.removeChannel("work", unknown!)).removed).toMatchObject({ kind: "matrix-room", chat: "5" });
  expect(await text()).toContain("kind: telegram-dm");
  // Its id is stale now (the list moved): refused, nothing removed.
  await expect(config.removeChannel("work", chatless!)).rejects.toThrow("the page is out of date (Household restarted, or its config changed since): look again");
  const [, first, second] = await ids();
  expect(first).not.toBe(second);
  expect((await config.removeChannel("work", second!)).index).toBe(2);
  expect(await text()).toContain("homeserver: x");
  expect(await text()).not.toContain("homeserver: y");
  await expect(config.updateChannel("work", dm!, { name: "DM" })).rejects.toThrow("the page is out of date"); // given before the list changed
  await config.updateChannel("work", (await ids())[0]!, { name: "DM" });
  expect((await config.load()).houses[0]!.channels[0]!.name).toBe("DM");
  // Two channels this build reads on one chat (a hand edit): its chat names neither.
  const two = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "1:a", chat: 5}\n      - {kind: telegram-private, token: "2:b", chat: 5}\n`);
  await expect(two.config.removeChannel("work", "5")).rejects.toThrow("workspace 'work' has 2 channels of chat '5': name the one you mean by its id");
});

test("an id given before any channel of its house was removed is refused: two chatless channels of one kind never pass for each other (Sol's repro)", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, homeserver: first}\n      - {kind: matrix-room, homeserver: second}\n`);
  const first = config.channelRef(await config.load(), "work", 0);
  await config.removeChannel("work", first);
  expect(await text()).not.toContain("homeserver: first");
  // The same request again: the second one is now where the first was, alike in kind and chat; it is not taken for it.
  await expect(config.removeChannel("work", first)).rejects.toThrow("the page is out of date (Household restarted, or its config changed since): look again");
  expect(await text()).toContain("homeserver: second");
});

test("an HTTP endpoint with an address its kind refuses, too long or empty, is removed all the same, and nothing echoes the address", async () => {
  const long = `a${"b".repeat(70)}`;
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    features: {httpChannels: true}\n    people:\n      owners:\n        http: [homepod]\n    channels:\n      - {kind: http-endpoint, token: "${"x".repeat(20)}", chat: "${long}", port: 8790, replyText: ok}\n      - {kind: http-endpoint, token: "${"x".repeat(20)}", chat: "", port: 8791, replyText: ok}\n      - {kind: http-endpoint, token: "${"x".repeat(20)}", chat: homepod, port: 0, replyText: ok}\n`);
  const ids = async () => { const read = await config.load(); return read.houses[0]!.channels.map((_, index) => config.channelRef(read, "work", index)); };
  const callerOf = (removed: { kind: string; chat: string }) => callerOwner(withHttpKinds(), removed);
  const first = await config.removeChannel("work", (await ids())[0]!, callerOf).catch((error: Error) => error);
  expect(first).not.toBeInstanceOf(Error);
  expect(await config.removeChannel("work", (await ids())[0]!, callerOf)).toMatchObject({ index: 0 });
  expect(await text()).not.toContain(long);
  expect(await text()).not.toContain("port: 8791");
  // One whose address is an owner's (its other fields refused): that owner goes with it, as with any endpoint.
  expect((await config.removeChannel("work", (await ids())[0]!, callerOf)).ownerRemoved).toEqual({ platform: "http", id: "homepod" });
  expect((await config.load()).houses[0]).toMatchObject({ channels: [], people: { owners: [] } });
});

test("a YAML alias that names a channel's block inside itself reads like any unknown setting: no crash, kept through an edit", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: { allow: [] }\n    channels:\n      - &room { kind: matrix-room, chat: r, self: *room, rooms: &list [ 1, *list ] }\n`);
  expect((await config.load()).houses[0]!.channels[0]).toMatchObject({ kind: "matrix-room", unavailable: { cause: "kind" } });
  await config.allowHost("work", "example.com");
  expect(await text()).toContain("&room { kind: matrix-room, chat: r, self: *room, rooms: &list [ 1, *list ] }");
});

test("a channel's id is of its store and of the config's revision: after any write, its own or by hand, it is refused; another store's never fit", async () => {
  const yaml = `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, homeserver: first}\n      - {kind: matrix-room, homeserver: second}\n`;
  const { config, path } = store(yaml);
  const second = config.channelRef(await config.load(), "work", 1);
  // By hand: the file reads otherwise.
  await Bun.write(path, yaml.replace("homeserver: first", "homeserver: third"));
  await expect(config.removeChannel("work", second)).rejects.toThrow("the page is out of date (Household restarted, or its config changed since): look again");
  // A write of the store's own, anywhere in the file.
  const now = config.channelRef(await config.load(), "work", 0);
  await config.allowHost("work", "example.com");
  await expect(config.removeChannel("work", now)).rejects.toThrow("the page is out of date");
  // Another store (another daemon) has another key: no id of this one is good there.
  const other = new ConfigStore(path, withHttpKinds, []);
  const read = await config.load();
  expect(other.channelRef(await other.load(), "work", 0)).not.toBe(config.channelRef(read, "work", 0));
  await expect(other.removeChannel("work", config.channelRef(read, "work", 0))).rejects.toThrow("the page is out of date");
});

test("Sol's repros: a DELETE retried after the same channel was removed and added again is refused, and so is one after .inf and null swap", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, chat: a}\n      - {kind: telegram-private, token: "1:a", chat: 1}\n`);
  const stale = config.channelRef(await config.load(), "work", 1);
  await config.removeChannel("work", stale);
  await config.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1" });
  const same = await text();
  expect(same).toContain("telegram-private");
  await expect(config.removeChannel("work", stale)).rejects.toThrow("the page is out of date");
  expect(await text()).toBe(same);
  const yaml = (first: string, second: string) => `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, v: ${first}}\n      - {kind: matrix-room, v: ${second}}\n`;
  const swapped = store(yaml(".inf", "null"));
  const first = swapped.config.channelRef(await swapped.config.load(), "work", 0);
  await Bun.write(swapped.path, yaml("null", ".inf"));
  await expect(swapped.config.removeChannel("work", first)).rejects.toThrow("the page is out of date");
  expect(await swapped.text()).toBe(yaml("null", ".inf"));
});

test("a bot joins channels by their ids, two on one chat included; another channel a token goes to is the one read, as it was, or refused", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "1:a", chat: 5}\n      - {kind: telegram-group, token: "1:a", chat: "-1005", forwardGeneral: false}\n      - {kind: telegram-private, token: "2:b", chat: 5}\n`);
  const ids = async () => { const read = await config.load(); return read.houses[0]!.channels.map((_, index) => config.channelRef(read, "work", index)); };
  await expect(config.addPet("work", "sibling", {}, ["5"])).rejects.toThrow("workspace 'work' has 2 channels of chat '5': name the one you mean by its id");
  await config.addPet("work", "sibling", {}, [(await ids())[2]!]);
  expect((await config.load()).houses[0]!.channels.map(({ pets }) => pets)).toEqual([[], [], ["sibling"]]);
  // The token's other channel, by its id as read before the token was checked: its own token replaced meanwhile (the
  // owner's edit while the check waited on Telegram), the earlier request is refused, never written over it.
  const [dm, group] = await ids();
  await config.updateChannel("work", group!, { token: "1:replaced" });
  const before = await text();
  void dm;
  await expect(config.updateChannel("work", (await ids())[0]!, { token: "1:c" }, [{ id: group!, chat: "-1005", fields: { token: "1:c" } }])).rejects.toThrow("workspace 'work': its channel of chat -1005, which the new token goes to as well, changed meanwhile: look again and retry");
  expect(await text()).toBe(before);
  const now = await ids();
  await config.updateChannel("work", now[0]!, { token: "1:c" }, [{ id: now[1]!, chat: "-1005", fields: { token: "1:c" } }]);
  expect((await config.load()).houses[0]!.channels.map(({ token }) => token)).toEqual(["1:c", "1:c", "2:b"]);
});

test("a channel's kind with a ':' or past 64 characters is one this build does not know: unavailable, in its own key space, shown as no name", async () => {
  const yaml = (kind: string) => `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: "${kind}", chat: "D1"}\n      - {kind: slack-private, token: xoxb-1, appToken: xapp-1, chat: "T1:D1"}\n`;
  const [colon, real] = (await store(yaml("slack-private:T1")).config.load()).houses[0]!.channels;
  expect(colon!.unavailable).toEqual({ cause: "kind" });
  expect(real!.unavailable).toBeUndefined();
  expect(channelKey(colon!)).not.toBe(channelKey(real!));
  expect(channelKey(real!)).toBe("slack-private:T1:D1");
  const [long] = (await store(yaml("k".repeat(65))).config.load()).houses[0]!.channels;
  expect(long!.unavailable).toEqual({ cause: "kind" });
  expect(channelName(withHttpKinds(), long!)).toBe("(a kind that is not a plain name)");
  // A kind that looks like an escaped one is its own too.
  expect(channelKey({ kind: "%slack-private%3AT1", chat: "D1" })).not.toBe(channelKey(colon!));
  await expect(store(yaml("")).config.load()).rejects.toThrow("a channel's kind is empty");
});

test("two channels alike but for what an alias names, swapped by hand: an id given before is refused (Sol's case)", async () => {
  const one = "{kind: matrix-room, a: &x {s: 1}, b: &y {s: 2}, z: *x}";
  const two = "{kind: matrix-room, a: &x {s: 1}, b: &y {s: 2}, z: *y}";
  const yaml = (first: string, second: string) => `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - ${first}\n      - ${second}\n`;
  const { config, path, text } = store(yaml(one, two));
  const first = config.channelRef(await config.load(), "work", 0);
  // Swapped: the channel at place 0 is the other one now; the id given for the first is refused, nothing removed.
  await Bun.write(path, yaml(two, one));
  await expect(config.removeChannel("work", first)).rejects.toThrow("the page is out of date");
  expect(await text()).toBe(yaml(two, one));
});

test("removing an endpoint its kind refuses keeps the owner trust a working endpoint on the same path still gives (Sol's case)", async () => {
  const endpoint = (port: string) => `{kind: http-endpoint, token: "${"x".repeat(20)}", chat: homepod, port: ${port}, replyText: ok}`;
  const { config } = store(`houses:\n  work:\n    network: {allow: []}\n    features: {httpChannels: true}\n    people:\n      owners:\n        http: [homepod]\n    channels:\n      - ${endpoint("8790")}\n      - ${endpoint("0")}\n`);
  const ids = async () => { const read = await config.load(); return read.houses[0]!.channels.map((_, index) => config.channelRef(read, "work", index)); };
  const callerOf = (removed: { kind: string; chat: string }) => callerOwner(withHttpKinds(), removed);
  const removed = await config.removeChannel("work", (await ids())[1]!, callerOf);
  expect(removed.ownerRemoved).toBeUndefined();
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "http", id: "homepod" }]);
  // The working one removed: its owner goes with it.
  expect((await config.removeChannel("work", (await ids())[0]!, callerOf)).ownerRemoved).toEqual({ platform: "http", id: "homepod" });
});

test("a new bot never joins a channel this build cannot read, named by its id", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: matrix-room, chat: r}\n      - {kind: telegram-private, token: "1:a", chat: x}\n`);
  const read = await config.load();
  const ids = read.houses[0]!.channels.map((_, index) => config.channelRef(read, "work", index));
  const before = await text();
  for (const id of ids) await expect(config.addPet("work", "sibling", {}, [id])).rejects.toThrow(`is unavailable (its kind is none this Household has, or its settings are not ones its kind takes): a bot can't join it here`);
  expect(await text()).toBe(before);
});

test("another store's remove and add again of the same bytes leaves no id of this store good: the file's writes are counted for all (Sol's case)", async () => {
  const { config: daemon, path, text } = store();
  await daemon.createHouse("work");
  await daemon.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1" });
  await daemon.addChannel("work", { kind: "telegram-dm", token: "2:b", chat: "2" });
  const web = daemon.channelRef(await daemon.load(), "work", 1);
  // The CLI's own store, offline: removes it, then adds it back, byte for byte.
  const cli = new ConfigStore(path, withHttpKinds, []);
  const before = await text();
  await cli.removeChannel("work", "2");
  await cli.addChannel("work", { kind: "telegram-dm", token: "2:b", chat: "2" });
  expect(await text()).toBe(before);
  await expect(daemon.removeChannel("work", web)).rejects.toThrow("the page is out of date");
  expect(await text()).toBe(before);
});

test("an id is only of a config the store read or wrote: a copy of it is refused as out of date, an owner's error, never a crash", async () => {
  const { config } = store(`houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-private, token: "1:a", chat: 1}\n`);
  const copy = { ...(await config.load()) };
  expect(() => config.channelRef(copy, "work", 0)).toThrow(HouseholdError);
  expect(() => config.channelRef(copy, "work", 0)).toThrow("the page is out of date (Household restarted, or its config changed since): look again");
});

test("a store given a link to the config and one given the file itself share its lock and its count: no id of one outlives the other's writes (Sol's case)", async () => {
  const dir = tempDir();
  const real = join(dir, "real.yaml");
  const link = join(dir, "household.yaml");
  writeFileSync(real, "");
  symlinkSync(real, link);
  const daemon = new ConfigStore(link, withHttpKinds, []);
  await daemon.createHouse("work");
  await daemon.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1" });
  await daemon.addChannel("work", { kind: "telegram-dm", token: "2:b", chat: "2" });
  const web = daemon.channelRef(await daemon.load(), "work", 1);
  const cli = new ConfigStore(real, withHttpKinds, []);
  const before = readFileSync(real, "utf8");
  await cli.removeChannel("work", "2");
  await cli.addChannel("work", { kind: "telegram-dm", token: "2:b", chat: "2" });
  expect(readFileSync(real, "utf8")).toBe(before);
  await expect(daemon.removeChannel("work", web)).rejects.toThrow("the page is out of date");
  expect(readFileSync(real, "utf8")).toBe(before);
  expect(readdirSync(dir).sort()).toEqual(["household.yaml", "real.yaml", "real.yaml.writes"]);
});


test("a key provider, owner platform and feature this build lacks, and plugins' sections, load; edits elsewhere keep them with their comments", async () => {
  // Written by a newer Household (or one with a harness, messenger or feature removed): each part as it was written.
  const keys = `keys:
  # a key for a harness this build lacks
  gem:
    provider: gemini
    value: g-not-a-real-key
  claude:
    provider: anthropic
    value: sk-ant-api03-not-a-real-key
`;
  const plugins = `plugins:
  # Household-wide settings of a plugin
  weather:
    city: Lisbon # where
    units:
      - c
      - f
`;
  const features = `    features:
      scouts: true
      teleport: true # a feature from a newer build
`;
  const owners = `    people:
      owners:
        whatsapp:
          - "+34600000000" # Vera's phone
        telegram:
          - 100200300
`;
  const own = `    plugins:
      weather:
        alerts: true # this workspace's own
`;
  const { config, text } = store(`version: ${CONFIG_VERSION}\n${keys}${plugins}houses:\n  work:\n    network: { allow: [] }\n${features}${owners}${own}    pets:\n      sibling:\n        key: claude\n`);
  const household = await config.load();
  expect(household.keys.map(({ name, provider }) => [name, provider])).toEqual([["gem", "gemini"], ["claude", "anthropic"]]);
  const [house] = household.houses;
  expect(house!.people.owners).toEqual([{ platform: "whatsapp", id: "+34600000000" }, { platform: "telegram", id: "100200300" }]);
  expect(house!.features).toEqual({ scouts: true, teleport: true });
  // The features this build has keep their meaning and defaults; another is ignored.
  expect(houseFeatures(house!)).toEqual({ scouts: true, sideworkers: true });
  expect(unknownFeatures(house!)).toEqual(["teleport"]);
  expect(house).not.toHaveProperty("plugins"); // core reads nothing in them
  expect(workspaceProblems(household.houses, withHttpKinds())).toEqual([]);
  // Unrelated edits: each part stays as it was written, comments and all.
  await config.addPet("work", "chair");
  await config.allowHost("work", "example.com");
  await config.setTimezone("Europe/Madrid");
  await config.addOwner("work", "telegram", "777");
  await config.addKey("api", { provider: "anthropic", value: "sk-ant-api03-another" });
  await config.updateKey("gem", { provider: "gemini", note: "kept" }); // its provider given as it is: kept
  await config.updateKey("gem", { note: null });
  for (const part of [keys, plugins, features, own]) expect(await text()).toContain(part);
  expect(await text()).toContain(`        whatsapp:\n          - "+34600000000" # Vera's phone\n        telegram:\n          - 100200300\n          - 777\n`);
  // Saving a feature keeps one this build lacks, in its place.
  await config.setHouseFeatures("work", { features: { scouts: false, preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  expect(await text()).toContain("    features:\n      scouts: false\n      teleport: true # a feature from a newer build\n      preview: true\n");
  for (const part of [keys, plugins, own]) expect(await text()).toContain(part);
  // An owner on a platform this build lacks is removed (never edited).
  await config.removeOwner("work", "whatsapp", "+34600000000");
  expect((await config.load()).houses[0]!.people.owners.map(({ platform }) => platform)).toEqual(["telegram", "telegram"]);
});

test("saving refuses a key provider, owner platform or feature this build lacks, in the words it always had", async () => {
  const { config, text } = store(`keys:\n  gem:\n    provider: gemini\n    value: g-not-a-real-key\nhouses:\n  work:\n    network: { allow: [] }\n    features: { teleport: true }\n    people:\n      owners:\n        whatsapp: [1]\n`);
  const before = await text();
  await expect(config.addKey("gpt", { provider: "mistral", value: "x" })).rejects.toThrow("unknown provider 'mistral' (known: anthropic, openai)");
  await expect(config.addKey("gem2", { provider: "gemini", value: "x" })).rejects.toThrow("unknown provider 'gemini' (known: anthropic, openai)");
  await expect(config.updateKey("gem", { provider: "mistral", value: "x" })).rejects.toThrow("unknown provider 'mistral' (known: anthropic, openai)");
  await expect(config.addOwner("work", "whatsapp", "2")).rejects.toThrow("unknown platform 'whatsapp' (known: telegram, http, slack)");
  await expect(config.updateOwner("work", "whatsapp", "1", "Vera")).rejects.toThrow("unknown platform 'whatsapp' (known: telegram, http, slack)");
  await expect(config.addChannel("work", { kind: "telegram-private", token: "1:a", chat: "1" }, [], { platform: "whatsapp", id: "2" })).rejects.toThrow("unknown platform 'whatsapp' (known: telegram, http, slack)");
  await expect(config.setHouseFeatures("work", { features: { teleport: true } as never, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).rejects.toThrow(JSON.stringify([{ code: "unrecognized_keys", keys: ["teleport"], path: ["features"], message: 'Unrecognized key: "teleport"' }], null, 2)); // as it always was: zod's
  expect(await text()).toBe(before);
});

test("plugins' sections: maps core reads nothing in; a number YAML has rounded in one is refused where it is", async () => {
  const yaml = (section: string, own = "") => `${section}houses:\n  work:\n    network: { allow: [] }\n${own}`;
  expect((await store(yaml("plugins:\n  weather: { anything: [1, {deep: x}] }\n", "    plugins:\n")).config.load()).houses).toHaveLength(1);
  await expect(store(yaml("plugins: [weather]\n")).config.load()).rejects.toThrow("→ at plugins");
  await expect(store(yaml("plugins:\n  weather: { id: 12345678901234567890 }\n")).config.load()).rejects.toThrow("✖ too large for a YAML number: quote it\n  → at plugins.weather.id");
  await expect(store(yaml("", "    plugins:\n      weather: [12345678901234567890]\n")).config.load()).rejects.toThrow("✖ too large for a YAML number: quote it\n  → at houses.work.plugins.weather[0]");
  // A feature is a switch, whatever its name.
  await expect(store(yaml("", "    features: { teleport: yes }\n")).config.load()).rejects.toThrow("→ at houses.work.features.teleport");
});

test("a bot on a key of a provider no harness takes holds up no other key's save; that key goes once no bot names it", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "keys:\n  gem:\n    provider: gemini\n    value: g-not-a-real-key\n  claude:\n    provider: anthropic\n    value: sk-ant-api03-not-a-real-key\nhouses:\n  work:\n    network: { allow: [] }\n    pets:\n      chair:\n        key: gem\n");
  const config = new ConfigStore(path, withHttpKinds, [], configCheck(knownAgents(), { cpus: 8, memoryMiB: 16384 }, withHttpPlatforms));
  // Its problem says the same whatever other keys there are: adding, changing and removing them goes through.
  await config.addKey("api", { provider: "anthropic", value: "sk-ant-api03-another" });
  await config.updateKey("api", { note: "spare" });
  await config.removeKey("api");
  await expect(config.removeKey("gem")).rejects.toThrow("key 'gem' is in use by work/chair: give it another key first");
  await config.updatePet("work", "chair", { key: "claude" });
  await config.removeKey("gem");
  expect((await config.load()).keys.map(({ name }) => name)).toEqual(["claude"]);
});

test("saving a workspace's features changes no other that shares them by YAML alias; an aliased one gets its own copy, unknown switches kept", async () => {
  const preview = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
  const yaml = `houses:\n  a:\n    network: { allow: [] }\n    features: &f\n      scouts: true\n      teleport: true # newer\n  b:\n    network: { allow: [] }\n    features: *f\n  c:\n    network: { allow: [] }\n    features: { inboxes: &on true }\n  d:\n    network: { allow: [] }\n    features: { preview: *on }\n`;
  const featuresOf = async (config: ConfigStore) => Object.fromEntries((await config.load()).houses.map((house) => [house.name, house.features]));
  // The anchored one: the workspaces that alias it keep what they had.
  const first = store(yaml);
  await first.config.setHouseFeatures("a", { features: { scouts: false }, preview });
  expect(await featuresOf(first.config)).toMatchObject({ a: { scouts: false, teleport: true }, b: { scouts: true, teleport: true } });
  // The aliasing one: its own copy, a feature this build lacks kept in it; the anchored one unchanged.
  const second = store(yaml);
  await second.config.setHouseFeatures("b", { features: { scouts: false }, preview });
  expect(await featuresOf(second.config)).toMatchObject({ a: { scouts: true, teleport: true }, b: { scouts: false, teleport: true } });
  expect(await second.text()).toContain("    features: &f\n      scouts: true\n      teleport: true # newer\n");
  // One switch anchored and aliased by another workspace's.
  const third = store(yaml);
  await third.config.setHouseFeatures("c", { features: { inboxes: false }, preview });
  expect(await featuresOf(third.config)).toMatchObject({ c: { inboxes: false }, d: { preview: true } });
});

test("an owner is removed by its id, whatever its platform's name: one of a config written since is refused", async () => {
  const { config, text } = store(`houses:\n  work:\n    network: { allow: [] }\n    people:\n      owners:\n        telegram: [1]\n        "what's app": [2] # a newer Household's\n`);
  const read = await config.load();
  const ref = config.ownerRef(read, "work", 1);
  expect(ref).toMatch(/^1\.[0-9a-f]{16}$/);
  expect(ref).not.toContain("app");
  const stale = config.ownerRef(read, "work", 0);
  expect((await config.removeOwnerByRef("work", ref)).removed).toEqual({ platform: "what's app", id: "2" });
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "telegram", id: "1" }]);
  // A platform's last owner takes its key with it: no empty list is left (`"what's app": []`).
  expect(await text()).not.toContain("app");
  expect(await text()).toContain("telegram: [ 1 ]");
  const before = await text();
  await expect(config.removeOwnerByRef("work", stale)).rejects.toThrow("the page is out of date");
  await expect(config.removeOwnerByRef("work", "0.zz")).rejects.toThrow("the page is out of date");
  expect(await text()).toBe(before);
});

test("what is shared by YAML alias is told by what an alias resolves to, never by its anchor's name: a name given again shares nothing", async () => {
  const preview = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
  const featuresOf = async (config: ConfigStore) => Object.fromEntries((await config.load()).houses.map((house) => [house.name, house.features]));
  // The security reviewer's: b's alias names b's own &x, not a's.
  const one = store(`houses:\n  a:\n    network: { allow: [] }\n    features: { inboxes: &x false }\n  b:\n    network: { allow: [] }\n    features: { preview: &x true, inboxes: *x }\n`);
  await one.config.setHouseFeatures("a", { features: { inboxes: true }, preview });
  expect(await featuresOf(one.config)).toEqual({ a: { inboxes: true }, b: { preview: true, inboxes: true } });
  // The correctness reviewer's: &f given twice; d names c's.
  const two = store(`houses:\n  a:\n    network: { allow: [] }\n    features: &f { scouts: true }\n  b:\n    network: { allow: [] }\n    features: *f # a's\n  c:\n    network: { allow: [] }\n    features: &f { inboxes: true }\n  d:\n    network: { allow: [] }\n    features: *f\n`);
  await two.config.setHouseFeatures("a", { features: { scouts: false }, preview });
  expect(await featuresOf(two.config)).toEqual({ a: { scouts: false }, b: { scouts: true }, c: { inboxes: true }, d: { inboxes: true } });
  expect(await two.text()).toContain("features: { scouts: true } # a's"); // the copy keeps the alias's comment
  // An anchor on a whole workspace given again: d (c's alias) gets nothing of a, a's owners least of all.
  const three = store(`houses:\n  a: &w\n    network: { allow: [] }\n    people: { owners: { telegram: [1] } } # a's owner\n  b: *w\n  c: &w\n    network: { allow: [] }\n    people: { owners: { telegram: [2] } }\n  d: *w\n`);
  await three.config.setHouseFeatures("a", { features: { scouts: false }, preview });
  const houses = (await three.config.load()).houses;
  expect(houses.map((house) => [house.name, house.people.owners.map(({ id }) => id), house.features ?? null])).toEqual([["a", ["1"], { scouts: false }], ["b", ["1"], null], ["c", ["2"], null], ["d", ["2"], null]]);
  expect(await three.text()).toContain("  b:\n    network: { allow: [] }\n    people: { owners: { telegram: [ 1 ] } } # a's owner\n"); // b's copy keeps its comments
});

test("an owner added or removed in one workspace changes no other that shares its owners by YAML alias", async () => {
  const yaml = `houses:\n  a:\n    network: { allow: [] }\n    people:\n      owners: &o\n        telegram: [&p 1, 3]\n  b:\n    network: { allow: [] }\n    people:\n      owners: *o\n  c:\n    network: { allow: [] }\n    people:\n      owners:\n        telegram: [*p]\n`;
  const ownersOf = async (config: ConfigStore) => Object.fromEntries((await config.load()).houses.map((house) => [house.name, house.people.owners.map(({ id }) => id)]));
  const added = store(yaml);
  await added.config.addOwner("a", "telegram", "2");
  expect(await ownersOf(added.config)).toEqual({ a: ["1", "3", "2"], b: ["1", "3"], c: ["1"] });
  const removed = store(yaml);
  await removed.config.removeOwner("a", "telegram", "1"); // the anchored one: c's alias of it keeps its owner
  expect(await ownersOf(removed.config)).toEqual({ a: ["3"], b: ["1", "3"], c: ["1"] });
  const byRef = store(yaml);
  await byRef.config.removeOwnerByRef("b", byRef.config.ownerRef(await byRef.config.load(), "b", 1));
  expect(await ownersOf(byRef.config)).toEqual({ a: ["1", "3"], b: ["1"], c: ["1"] });
  const noted = store(yaml);
  await noted.config.updateOwner("c", "telegram", "1", "Vera");
  expect((await noted.config.load()).houses.map((house) => house.people.owners.map(({ note }) => note ?? null))).toEqual([[null, null], [null, null], ["Vera"]]);
});

test("a channel whose kind's plugin fails while reading it (its schema threw: the host's issue says so) is closed, and its workspace runs: no problem of its settings, read-only like an unknown kind's", async () => {
  // A plugin's kind as the plugin host keeps its schema: a throw inside it becomes one issue naming the plugin (by ref).
  const failing = z.unknown().transform((_value, ctx) => {
    ctx.addIssue({ code: "custom", message: "plugin Rooms: its check of a channel's settings failed (ref 0a1b2c3d)", params: { pluginFailed: "rooms", label: "Rooms", ref: "0a1b2c3d" } });
    return z.NEVER;
  });
  const spec = { kind: "chat-room", platform: "telegram", audience: "group", label: "Chat room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [], schema: failing } as unknown as ChannelKindSpec;
  const kinds = () => new Map([...withHttpKinds(), ["chat-room", spec]]);
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n    channels:\n      - {kind: chat-room, chat: lobby, token: t, pets: [sibling]}\n      - {kind: telegram-private, token: b, chat: 1, pets: [sibling]}\n");
  const household = await new ConfigStore(path, kinds, []).load();
  const [room, dm] = household.houses[0]!.channels;
  expect(room).toEqual({ kind: "chat-room", token: "t", chat: "lobby", pets: ["sibling"], unavailable: { cause: "plugin", plugin: "Rooms", ref: "0a1b2c3d" } });
  expect(dm!.unavailable).toBeUndefined();
  expect(workspaceProblems(household.houses, kinds())).toEqual([]);
  expect(unavailableWords(room!)).toBe("unavailable: plugin Rooms couldn't read its settings (ref 0a1b2c3d); it stays in the config as it is, its history kept, and opens once the plugin reads them again (`house plugin ls` says why)");
  // Its own refusals stay what they always were: the owner's settings, its workspace paused until they are fixed.
  const refusing = { ...spec, schema: z.strictObject({ chat: z.string().regex(/^room-/, "a room is room-<n>"), token: z.string() }) } as unknown as ChannelKindSpec;
  const refused = await new ConfigStore(path, () => new Map([...withHttpKinds(), ["chat-room", refusing]]), []).load();
  expect(refused.houses[0]!.channels[0]!.unavailable).toMatchObject({ cause: "fields" });
});

test("a credential source's marker is never a typed value: refused on add and change, from every writer; one from a source's account is Household's own, and its hosts change without a value", async () => {
  const { config, text } = store();
  await config.createHouse("work");
  const typed = "only Household writes one";
  // Typed as a value (the admin's form, `house secret add|set`, a bot's request, a capability's key all write here).
  await expect(config.addSecret("work", "gh", { value: " household-source:vault:acct-1", hosts: ["api.example.com"], env: "GH_TOKEN" })).rejects.toThrow(typed);
  // From a source's account (the API checked it against that workspace's accounts): the marker, and no value with it.
  await expect(config.addSecret("work", "gh", { value: "ghp_x", hosts: ["api.example.com"], env: "GH_TOKEN" }, { from: { source: "vault", account: "acct-1" } })).rejects.toThrow("a secret from a credential source takes no value: its source gives it");
  await config.addSecret("work", "gh", { hosts: ["api.example.com"], env: "GH_TOKEN" }, { from: { source: "vault", account: "acct-1" } });
  expect(await text()).toContain("value: household-source:vault:acct-1");
  await expect(config.updateSecret("work", "gh", { value: "household-source:vault:acct-2" })).rejects.toThrow(typed);
  // Its hosts changed without a value: allowed (the source's value goes only where both it and the secret name).
  await config.updateSecret("work", "gh", { hosts: ["api.example.com", "github.com"] });
  // A literal secret still takes its value again to go to a new host, as it always has.
  await config.addSecret("work", "mine", { value: "ghp_literal-token-0123", hosts: ["api.example.com"], env: "MINE_TOKEN" });
  await expect(config.updateSecret("work", "mine", { hosts: ["api.example.com", "github.com"] })).rejects.toThrow("Enter the value again to change where this secret goes");
  // A literal value replacing the marker: a personal token from then on.
  await config.updateSecret("work", "gh", { value: "ghp_now-a-literal-0123" });
  expect((await config.load()).houses[0]!.secrets!.find((each) => each.name === "gh")!.value).toBe("ghp_now-a-literal-0123");
});

test("a document with no settings (blank, whitespace, comments only, a bare ---) can't tell which keys it has, and the start's migration leaves it as it is; a mapping with no keys left is a real answer; its first edit writes it at the latest version", async () => {
  for (const text of ["", "   \n", "# only a comment\n", "---\n", "--- # a comment\n"]) {
    const path = join(tempDir(), "household.yaml");
    writeFileSync(path, text);
    const config = new ConfigStore(path, knownChannelKinds, []);
    await expect(config.conclusiveKeys()).rejects.toThrow("can't be read to tell which keys it has");
    expect((await config.migrate()).length).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(text);
    await expect(config.conclusiveKeys()).rejects.toThrow("can't be read to tell which keys it has");
    // The setup's first edit: written at the latest version, so nothing is migrated on it later.
    await config.addKey("first", { provider: "anthropic", value: "sk-ant-api03-first-key-of-the-test" });
    expect(readFileSync(path, "utf8")).toContain(`version: ${CONFIG_VERSION}`);
    expect((await config.conclusiveKeys()).map((key) => key.name)).toEqual(["first"]);
    await config.removeKey("first");
    expect(await config.conclusiveKeys()).toEqual([]);
  }
  // A fresh install (no file at all): the first edit writes one at the latest version, as before.
  const fresh = join(tempDir(), "household.yaml");
  const config = new ConfigStore(fresh, knownChannelKinds, []);
  await config.addKey("first", { provider: "anthropic", value: "sk-ant-api03-first-key-of-the-test" });
  expect(readFileSync(fresh, "utf8")).toContain(`version: ${CONFIG_VERSION}`);
});

test("the version stamp keeps a comment on `version:` and its anchor's other uses: each alias of it keeps the old number as its own; a version written as an alias is read as what it names", async () => {
  const base = "    network: { allow: [] }\n    pets: {}\n    channels: []\n";
  // An anchor on the version, used again below: stamped, nothing left naming an anchor that is gone.
  const anchored = join(tempDir(), "household.yaml");
  writeFileSync(anchored, `version: &v 10 # written by hand\nhouses:\n  work:\n    resources: { cpus: *v, memoryMiB: 8192 }\n${base}`);
  const config = new ConfigStore(anchored, knownChannelKinds, []);
  expect(await config.version()).toBe(10);
  const ran = (await config.migrate()).map((migration) => migration.id);
  expect(ran.length > 0 && ran.every((id) => id > 10)).toBe(true);
  const text = readFileSync(anchored, "utf8");
  expect(text.split("\n")[0]).toBe(`version: ${CONFIG_VERSION} # written by hand`);
  expect(text).toContain("resources: { cpus: 10, memoryMiB: 8192 }");
  expect(text).not.toMatch(/[&*]v\b/);
  expect((await config.load()).houses[0]!.resources).toEqual({ cpus: 10, memoryMiB: 8192 });
  // An alias as the version: read as the number it names (never as none, which would run every migration again), and
  // stamped as a number of its own; the anchor stays where it is, for whatever else uses it.
  const aliased = join(tempDir(), "household.yaml");
  writeFileSync(aliased, `houses:\n  work:\n    resources: { cpus: &n 10, memoryMiB: 8192 }\n${base}version: *n # by hand\n`);
  const other = new ConfigStore(aliased, knownChannelKinds, []);
  expect(await other.version()).toBe(10);
  expect((await other.migrate()).map((migration) => migration.id)).toEqual(ran);
  const after = readFileSync(aliased, "utf8");
  expect(after).toContain(`version: ${CONFIG_VERSION} # by hand`);
  expect(after).toContain("cpus: &n 10");
  expect((await other.load()).houses[0]!.resources).toEqual({ cpus: 10, memoryMiB: 8192 });
});

test("the version is made the document's own before the first migration runs: one naming an anchor a migration removes, or an anchor a migration reads through an alias, migrates as written out (GPT M3)", async () => {
  const base = "    network: {allow: []}\n    pets: {}\n    channels: []\n";
  // The version an alias of an anchor that migration 6 (sideworker limits become the budget) removes.
  const naming = join(tempDir(), "household.yaml");
  writeFileSync(naming, `houses:\n  work:\n${base}    sideworkerLimits: {cpus: &v 5}\nversion: *v # by hand\n`);
  const first = new ConfigStore(naming, knownChannelKinds, []);
  expect(await first.version()).toBe(5);
  expect((await first.migrate()).length).toBeGreaterThan(0);
  expect(readFileSync(naming, "utf8")).toContain(`version: ${CONFIG_VERSION} # by hand`);
  expect(readFileSync(naming, "utf8")).not.toContain("sideworkerLimits");
  // An anchor on the version that migration 5 reads through an alias: it reads the number, never the alias.
  const anchored = join(tempDir(), "household.yaml");
  writeFileSync(anchored, `version: &v 4\nhouses:\n  work:\n${base}    sideworkerLimits: {cpus: *v, memoryMiB: 1024}\n`);
  const second = new ConfigStore(anchored, knownChannelKinds, []);
  expect((await second.migrate()).length).toBeGreaterThan(0);
  const written = readFileSync(anchored, "utf8");
  expect(written).not.toMatch(/NaN|[&*]v\b/);
  expect(written.split("\n")[0]).toBe(`version: ${CONFIG_VERSION}`);
  await second.load();
});

test("a version key written as a YAML alias is read as `version` (never as none, which would run every migration again); written twice, refused in words", async () => {
  const base = "    network: {allow: []}\n    pets: {}\n    channels: []\n";
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `plugins: {demo: {key: &k version}}\n*k : ${CONFIG_VERSION}\nhouses:\n  work:\n${base}`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  expect(await config.version()).toBe(CONFIG_VERSION);
  expect(await config.migrate()).toEqual([]);
  const twice = join(tempDir(), "household.yaml");
  writeFileSync(twice, `plugins: {demo: {key: &k version}}\n*k : ${CONFIG_VERSION}\nversion: 3\nhouses:\n  work:\n${base}`);
  await expect(new ConfigStore(twice, knownChannelKinds, []).version()).rejects.toThrow("household.yaml has `version` more than once");
});

test("a part's revision is of its identity too: the same inbox, password and all, in two workspaces (or under two names) never shows as the same revision; a store's own key (GPT H4)", async () => {
  const inbox = "      - {name: feed, title: Feed, channel: room, pets: [], enabled: false, source: {kind: imap, host: mail.example.test, port: 993, username: u, password: same-secret}}\n";
  const house = (name: string) => `  ${name}:\n    network: {allow: []}\n    pets: {}\n    channels: []\n    inboxes:\n${inbox}`;
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `houses:\n${house("work")}${house("lab")}`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  const household = await config.load();
  const work = config.partRevision(configParts.inbox("work", "feed"), household);
  expect(work).toMatch(/^[0-9a-f]{16}$/);
  expect(config.partRevision(configParts.inbox("lab", "feed"), household)).not.toBe(work);
  const same = findHouse(household, "work")!.inboxes![0]!;
  expect(config.valueRevision(configParts.inbox("work", "other"), same)).not.toBe(work);
  expect(config.valueRevision(configParts.inbox("work", "feed"), same)).toBe(work);
  // Every part's is of its workspace: the same budget in two workspaces, two revisions.
  expect(config.valueRevision(configParts.resources("work"), { cpus: 2, memoryMiB: 2048 })).not.toBe(config.valueRevision(configParts.resources("lab"), { cpus: 2, memoryMiB: 2048 }));
  expect(new ConfigStore(path, knownChannelKinds, []).partRevision(configParts.inbox("work", "feed"), household)).not.toBe(work);
});

test("a YAML loop reads as no literal value can: a hand edit writing what a loop once digested as is another revision (GPT r2 H4)", () => {
  const config = new ConfigStore(join(tempDir(), "household.yaml"), knownChannelKinds, []);
  const part = configParts.pluginSettings("tuned");
  const loop: unknown[] = [];
  loop.push(loop);
  const looped = config.valueRevision(part, { level: 2, extra: loop });
  for (const literal of [[{ $loop: 1 }], ["\u0000loop 1\u0000"], [{ "\u0000loop 1\u0000": null }], "[\u0000loop 1\u0000]"]) {
    expect(config.valueRevision(part, { level: 2, extra: literal })).not.toBe(looped);
  }
  const again: unknown[] = [];
  again.push(again);
  expect(config.valueRevision(part, { level: 2, extra: again })).toBe(looped);
});

test("a version key written as an alias is stamped as the word where it stood, its comments kept", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `plugins: {demo: {key: &k version}}\n# the config's version\n*k : 10 # by hand\nhouses:\n  work:\n    network: {allow: []}\n    pets: {}\n    channels: []\n`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  expect((await config.migrate()).length).toBeGreaterThan(0);
  expect(readFileSync(path, "utf8")).toContain(`# the config's version\nversion: ${CONFIG_VERSION} # by hand\n`);
});

test("in a combined edit, a step's `accepted` runs only once the whole edit is to be written: a later step refusing it leaves nothing made", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "houses:\n  work:\n    network: {allow: []}\n    pets: {}\n    channels: []\n");
  const config = new ConfigStore(path, knownChannelKinds, []);
  const made: string[] = [];
  await expect(config.inOneEdit(async (tx) => {
    await tx.putVolume("work", "data", { path: "/srv/data", access: "read", bots: [] }, { create: true, accepted: async () => { made.push("data"); } });
    expect(made).toEqual([]);
    await tx.putVolume("work", "data", { path: "/srv/data", access: "read", bots: [] }, { create: true }); // exists: refused
  })).rejects.toThrow("already exists");
  expect(made).toEqual([]);
  await config.inOneEdit(async (tx) => { await tx.putVolume("work", "data", { path: "/srv/data", access: "read", bots: [] }, { create: true, accepted: async () => { made.push("data"); } }); });
  expect(made).toEqual(["data"]);
});
