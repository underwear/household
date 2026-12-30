import { expect, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import { knownChannelKinds } from "../../src/app/kinds";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore, OldScoutsConfirm } from "../../src/infra/config-store";
import { configSchemas, parseHousehold } from "../../src/infra/config-schema";
import { hiddenFromBots, houseSecrets } from "../../src/core/secrets";
import { scoutsBlock } from "../../src/core/scouts";
import { workspaceProblems } from "../../src/core/workspace-problems";
import { configSchemas as v028Schemas } from "../fixtures/v028/config-schema";
import { v028ScoutProblems } from "../fixtures/v028/workspace-problems";
import { tempDir } from "../helpers";

/*
 * Scouts v2.2 §1, amendments 5 and 12: earlier releases' scouts stay in household.yaml, untouched and inert; what this
 * release writes is a config v0.28 reads; nothing is migrated, so going back is a plain binary swap.
 */

/** Earlier releases' scout sections, as v0.28 wrote them: a comment, anchors and an alias, a routine list, a `via: vm` key. */
const LEGACY = `    # the owner's own words, kept
    capabilities:
      - &browser { name: browser, description: "A browser", install: "npm i -g playwright\\n", installHosts: [registry.npmjs.org] }
      - name: heroku-cli
        install: curl -fsSL https://cli-assets.heroku.com/install.sh | sh
        network: { any: false, allow: [api.heroku.com] }
        keys:
          - { secret: heroku, via: vm, env: HEROKU_API_KEY }
          - { secret: github, via: gateway }
    scouts:
      - { name: general, title: General, description: "Anything on the open web", capabilities: [browser] }
      - name: prod-ops
        title: &caller helper
        description: "Prod incidents: DO NOT run without asking"
        instructions: "Never restart the dynos."
        capabilities: [heroku-cli]
        workspace: { repo: "https://example.com/team/app.git" }
        routine: [sibling, *caller]
`;
const V028_CONFIG = `version: ${CONFIG_VERSION}
keys:
  claude: { provider: anthropic, value: sk-ant-api03-legacy-config-test-key }
houses:
  work:
    network: { allow: [] }
    features: { scouts: true }
    scoutAgent: { agent: claude-code-tmux, key: claude }
    secrets:
      heroku: { value: synthetic-heroku, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku-cli] }
      github: { value: synthetic-github, hosts: [api.github.com], env: GITHUB_TOKEN, onlyForCapabilities: [heroku-cli] }
      spare: { value: synthetic-spare, hosts: [api.spare.example], env: SPARE_TOKEN, onlyForCapabilities: [] }
      old: { value: synthetic-old, hosts: [api.example.com], env: OLD_TOKEN, onlyForScouts: [prod-ops] }
      npm: { value: synthetic-npm, hosts: [registry.npmjs.org], env: NPM_TOKEN }
    pets:
      sibling: { key: claude }
      helper: { key: claude }
    channels: []
${LEGACY}`;

async function store(text = V028_CONFIG) {
  const path = join(tempDir(), "household.yaml");
  await Bun.write(path, text);
  return { path, store: new ConfigStore(path, knownChannelKinds, []) };
}

/** The legacy sections as the file has them: from the owner's comment above them to the next field of the workspace. */
const legacyText = (text: string) => {
  const lines = text.split("\n"), start = lines.indexOf("    # the owner's own words, kept");
  let end = start + 1;
  while (end < lines.length && (/^ {6}/.test(lines[end]!) || /^ {4}(capabilities|scouts):/.test(lines[end]!))) end++;
  const block = lines.slice(start, end).join("\n");
  expect(block).toContain("    scouts:"); // the whole of both sections, never a part
  return block;
};

test("a v0.28 config with named scouts, capabilities, routine lists and restricted secrets loads: inert, as names and counts", async () => {
  const { store: config } = await store();
  const house = (await config.load()).houses[0]!;
  expect(house.legacyScouts).toEqual({
    scouts: [{ name: "general" }, { name: "prod-ops", routine: ["sibling", "helper"] }],
    capabilities: ["browser", "heroku-cli"],
    vmKeys: [{ capability: "heroku-cli", secret: "heroku" }],
    keys: [{ capability: "heroku-cli", secret: "heroku" }, { capability: "heroku-cli", secret: "github" }],
    defaultScout: false,
  });
  // Nothing of them is a scout or a capability of this release's model: no description, script, URL or instruction.
  expect(Object.keys(house)).not.toContain("scouts");
  expect(Object.keys(house)).not.toContain("capabilities");
  expect(JSON.stringify(house.legacyScouts)).not.toMatch(/open web|DO NOT|dynos|playwright|example\.com|A browser/);
  // No legacy name reaches what a bot is sent.
  const block = scoutsBlock(house);
  for (const name of ["prod-ops", "heroku-cli", "General", "Anything on the open web"]) expect(block).not.toContain(name);
  // Every legacy form of a restriction (a list, an empty list, onlyForScouts) hides a secret from bots (amendment 5).
  expect(house.secrets!.filter(hiddenFromBots).map((secret) => secret.name)).toEqual(["heroku", "github", "spare", "old"]);
  expect(houseSecrets(house.secrets ?? []).map((secret) => secret.name)).toEqual(["npm"]);
});

test("legacy entries are never judged: a key naming a gone secret, a routine bot that is gone, two keys on one variable pause nothing", async () => {
  const household = parseHousehold(parse(V028_CONFIG.replace("      sibling: { key: claude }\n      helper: { key: claude }\n", "      sibling: { key: claude }\n").replace("      heroku: { value: synthetic-heroku, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku-cli] }\n", "")), "test", knownChannelKinds(), configSchemas([]));
  expect(workspaceProblems(household.houses, knownChannelKinds())).toEqual([]);
  // And deleting a secret a legacy key names is allowed, once its owner confirmed what it means going back.
  const { store: config2 } = await store();
  await expect(config2.removeSecret("work", "heroku")).rejects.toBeInstanceOf(OldScoutsConfirm);
  await config2.removeSecret("work", "heroku", undefined, { confirmed: true });
  expect((await config2.load()).houses[0]!.secrets!.map((secret) => secret.name)).not.toContain("heroku");
});

test("unrelated edits keep the legacy sections byte for byte from the first save on, hand-typed layout, comments, anchors and alias included", async () => {
  const { path, store: config } = await store();
  const before = legacyText(V028_CONFIG); // as typed, before any save
  expect(before).toContain("&browser"); // its anchors, alias and comment are there to keep
  expect(before).toContain("*caller");
  await config.setHouseFeatures("work", { features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.addPet("work", "third", { key: "claude" });
  await config.allowHost("work", "api.example.org");
  await config.setSecretHidden("work", "npm", true);
  await config.setSecretHidden("work", "npm", false);
  await config.setScoutLimits("work", { cpus: 3, memoryMiB: 3072 });
  await config.inOneEdit(async (tx) => { await tx.allowHost("work", "api.example.net"); await tx.allowHost("work", "cdn.example.net"); });
  await config.updateSecret("work", "github", { value: "rotated-github" });
  const text = await Bun.file(path).text();
  expect(legacyText(text)).toBe(before);
  // The same values v0.28 wrote, read back.
  expect(parse(text).houses.work.scouts).toEqual(parse(V028_CONFIG).houses.work.scouts);
  expect(parse(text).houses.work.capabilities).toEqual(parse(V028_CONFIG).houses.work.capabilities);
  expect((await config.load()).houses[0]!.legacyScouts?.capabilities).toEqual(["browser", "heroku-cli"]);
});

test("Hide from bots writes onlyForCapabilities: [], leaves an already hidden secret byte for byte, and Show removes both legacy fields", async () => {
  const { path, store: config } = await store();
  await config.setScoutLimits("work", { cpus: 2, memoryMiB: 2048 }); // the rest of the file in the library's layout first
  const before = await Bun.file(path).text();
  await config.setSecretHidden("work", "heroku", true); // hidden already: nothing written to it
  await config.setSecretHidden("work", "old", true);
  expect(await Bun.file(path).text()).toBe(before);
  await config.setSecretHidden("work", "npm", true);
  const hidden = parse(await Bun.file(path).text()).houses.work.secrets.npm;
  expect(hidden.onlyForCapabilities).toEqual([]);
  expect(hiddenFromBots((await config.load()).houses[0]!.secrets!.find((secret) => secret.name === "npm")!)).toBe(true);
  await config.setSecretHidden("work", "old", false);
  const shown = parse(await Bun.file(path).text()).houses.work.secrets.old;
  expect(shown).not.toHaveProperty("onlyForScouts");
  expect(shown).not.toHaveProperty("onlyForCapabilities");
});

test("going back to v0.28 pauses nothing Household did: v0.28's own checks pass after every default edit; showing, deleting or changing the variable of a secret an old scout used is done only once confirmed, and hiding it again restores what v0.28 needs", async () => {
  const { path, store: config } = await store();
  const v028 = async () => v028ScoutProblems(v028Schemas([]).householdFile.parse(parse(await Bun.file(path).text()))!);
  expect(await v028()).toEqual([]); // the fixture itself runs under v0.28
  // Every edit on the default paths, each checked.
  const edits: [string, () => Promise<unknown>][] = [
    ["hide npm", () => config.setSecretHidden("work", "npm", true)],
    ["show npm", () => config.setSecretHidden("work", "npm", false)],
    ["show spare (no old scout used it)", () => config.setSecretHidden("work", "spare", false)],
    ["add a secret hidden", () => config.addSecret("work", "fresh", { value: "synthetic-fresh", hosts: ["api.fresh.example"], env: "FRESH_TOKEN", hidden: true })],
    ["add a secret shown", () => config.addSecret("work", "plain", { value: "synthetic-plain", hosts: ["api.plain.example"], env: "PLAIN_TOKEN" })],
    ["rotate a secret an old scout used", () => config.updateSecret("work", "heroku", { value: "rotated" })],
    ["change the variable of a secret no old scout is tied to", () => config.updateSecret("work", "npm", { env: "NPM_AUTH_TOKEN" })],
    ["delete npm", () => config.removeSecret("work", "npm")],
    ["hide an already hidden one", () => config.setSecretHidden("work", "github", true)],
    ["delete a bot on a routine list", () => config.removePet("work", "helper")],
    ["scouts settings", () => config.setScoutAgent("work", { agent: "claude-code-tmux", key: "claude", model: "opus" })],
  ];
  for (const [what, edit] of edits) { await edit(); expect([what, await v028()]).toEqual([what, []]); }
  // Showing or deleting one an old scout's key names: refused in the owner's words, the file as it was.
  const kept = await Bun.file(path).text();
  const words = "An old scout used secret github (its capability heroku-cli). Household no longer runs it, but going back to v0.28 would pause workspace work until that is fixed.";
  await expect(config.setSecretHidden("work", "github", false)).rejects.toThrow(`${words} To show it to bots anyway, confirm it (house secret bots with --yes).`);
  await expect(config.removeSecret("work", "github")).rejects.toThrow(`${words} To delete it anyway, confirm it (house secret rm with --yes).`);
  expect(await Bun.file(path).text()).toBe(kept);
  // Its variable changed to one the old scout's capability uses already: refused likewise, then done when confirmed.
  await expect(config.updateSecret("work", "github", { env: "HEROKU_API_KEY" })).rejects.toThrow(`${words} Its variable may then clash there. To change its variable anyway, confirm it (house secret set with --yes).`);
  expect(await Bun.file(path).text()).toBe(kept);
  await config.updateSecret("work", "github", { env: "HEROKU_API_KEY" }, { confirmed: true });
  expect((await v028()).length).toBeGreaterThan(0);
  expect((await v028()).join("\n")).toContain("HEROKU_API_KEY");
  await config.updateSecret("work", "github", { env: "GITHUB_TOKEN" }, { confirmed: true });
  expect(await v028()).toEqual([]);
  // Confirmed: done, and v0.28 would pause it, as the owner was told. Hidden again: the old scout's list comes back.
  await config.setSecretHidden("work", "github", false, { confirmed: true });
  expect(await v028()).toEqual(["capability 'work/heroku-cli' key 'github' must be a secret restricted to this capability and workspace"]);
  await config.setSecretHidden("work", "github", true);
  expect(parse(await Bun.file(path).text()).houses.work.secrets.github.onlyForCapabilities).toEqual(["heroku-cli"]);
  expect(await v028()).toEqual([]);
  // Deleted (confirmed), then added again hidden: the same.
  await config.removeSecret("work", "heroku", undefined, { confirmed: true });
  expect(await v028()).toEqual(["capability 'work/heroku-cli' key 'heroku' must be a secret restricted to this capability and workspace"]);
  await config.addSecret("work", "heroku", { value: "synthetic-heroku", hosts: ["api.heroku.com"], env: "HEROKU_API_KEY", hidden: true });
  expect(await v028()).toEqual([]);
});

test("every config this release writes is one v0.28's own strict schema accepts: switches toggled, scouts on, legacy kept", async () => {
  const fresh = `version: ${CONFIG_VERSION}\nkeys:\n  claude: { provider: anthropic, value: sk-ant-api03-legacy-config-test-key }\nhouses:\n  home:\n    network: { allow: [] }\n    pets:\n      sibling: { key: claude }\n    channels: []\n`;
  for (const start of [V028_CONFIG, fresh]) {
    const { path, store: config } = await store(start);
    const name = (await config.load()).houses[0]!.name;
    await config.setHouseFeatures(name, { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
    await config.addSecret(name, "fresh", { value: "synthetic-fresh", hosts: ["api.example.net"], env: "FRESH_TOKEN" });
    await config.setSecretHidden(name, "fresh", true);
    await config.setScoutAgent(name, { agent: "claude-code-tmux", key: "claude", model: "opus" });
    await config.setScoutLimits(name, { cpus: 4, memoryMiB: 4096 });
    const parsed = v028Schemas([]).householdFile.safeParse(parse(await Bun.file(path).text()));
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(parsed.success).toBe(true);
  }
});

test("turning scouts on chooses an enabled bot's harness and key for them, and writes nothing else of scouts", async () => {
  const { path, store: config } = await store("houses:\n  work:\n    network: { allow: [] }\n    pets:\n      off: { key: other, agent: codex-app-server, enabled: false }\n      sibling: { key: claude, model: opus }\n    channels: []\nkeys:\n  claude: { provider: anthropic, value: sk-ant-api03-legacy-config-test-key }\n  other: { provider: openai, value: sk-legacy-config-test-openai }\n");
  const house = (await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).houses[0]!;
  expect(house.scoutAgent).toEqual({ agent: "claude-code-tmux", key: "claude", model: "opus" });
  const text = await Bun.file(path).text();
  expect(text).not.toContain("capabilities:");
  expect(text).not.toContain("scouts:\n");
  expect(house.legacyScouts).toBeUndefined();
});

test("deleting a bot takes it off a legacy routine list (a bot made later under its name starts strict, going back) and changes nothing else there", async () => {
  const { path, store: config } = await store();
  const before = legacyText(await Bun.file(path).text());
  await config.removePet("work", "helper");
  const text = await Bun.file(path).text();
  // The one list it was on, changed; everything else there as typed. Its name went through an alias: resolved.
  expect(legacyText(text)).toBe(before.replace("routine: [sibling, *caller]", "routine: [ sibling ]"));
  expect((await config.load()).houses[0]!.legacyScouts!.scouts.find((scout) => scout.name === "prod-ops")!.routine).toEqual(["sibling"]);
  expect(v028ScoutProblems(v028Schemas([]).householdFile.parse(parse(text))!)).toEqual([]);
});

test("a routine list shared through a YAML anchor is never narrowed behind other entries' backs: deleting its bot is refused in words, nothing changed", async () => {
  // The bot is named "browser", like a capability; one list is another scout's capabilities too (an alias of the whole
  // list), or anchors a list a third scout uses.
  const renamed = V028_CONFIG.replace("      helper: { key: claude }\n", "      browser: { key: claude }\n").replace("routine: [sibling, *caller]", "routine: [browser]");
  const variants = [
    renamed.replace("capabilities: [browser] }", "capabilities: &shared [browser] }").replace("routine: [browser]", "routine: *shared"),
    `${renamed.replace("routine: [browser]", "routine: &list [browser]")}      - { name: third, description: third, capabilities: *list }\n`,
  ];
  for (const text of variants) {
    const { path, store: config } = await store(text);
    expect(v028ScoutProblems(v028Schemas([]).householdFile.parse(parse(text))!)).toEqual([]);
    await expect(config.removePet("work", "browser")).rejects.toThrow("old scout prod-ops's routine list is shared with other entries of household.yaml (a YAML anchor or alias): Household won't take browser off it for you; nothing was changed");
    expect(await Bun.file(path).text()).toBe(text);
  }
});

test("deleting a bot never changes other old scouts or capabilities through anchors, in any workspace, whatever it edits first: refused, the file byte for byte", async () => {
  // The containing lists anchored and used by a second workspace.
  const both = V028_CONFIG.replace("    capabilities:\n      - &browser", "    capabilities: &caps\n      - &browser").replace("    scouts:\n      - { name: general", "    scouts: &both\n      - { name: general").replace("    secrets:\n      heroku:", "    secrets: &sec\n      heroku:")
    + "  lab:\n    network: { allow: [] }\n    secrets: *sec\n    pets:\n      sibling: { key: claude }\n      helper: { key: claude }\n    channels: []\n    capabilities: *caps\n    scouts: *both\n";
  // A list a volume edit (before the routine lists) narrows, reused as a scout's capabilities.
  const volume = V028_CONFIG.replace("      helper: { key: claude }\n", "      browser: { key: claude }\n").replace("routine: [sibling, *caller]", "routine: [sibling]")
    .replace("    channels: []\n", "    channels: []\n    volumes:\n      photos: { path: /x, access: read, bots: &botlist [browser] }\n").replace("capabilities: [browser] }", "capabilities: *botlist }");
  for (const [text, bot] of [[both, "helper"], [volume, "browser"]] as const) {
    const { path, store: config } = await store(text);
    expect(v028ScoutProblems(v028Schemas([]).householdFile.parse(parse(text))!)).toEqual([]);
    await expect(config.removePet("work", bot)).rejects.toThrow(`deleting ${bot} would change more of the old scouts and capabilities than`);
    expect(await Bun.file(path).text()).toBe(text);
  }
});

test("a default scout from an earlier version still becomes the General scout by config migration 1, then stays inert", async () => {
  const capabilities = "    capabilities:\n      - { name: media }\n      - { name: browser }\n";
  const { path, store: config } = await store(`houses:\n  work:\n    network: { allow: [] }\n${capabilities}    scouts:\n      - { name: qa, description: QA }\n    defaultScout: { capabilities: [media] }\n`);
  expect((await config.load()).houses[0]!.legacyScouts?.defaultScout).toBe(true);
  await config.migrate();
  expect((await config.load()).houses[0]!.legacyScouts).toEqual({ scouts: [{ name: "qa" }, { name: "general" }], capabilities: ["media", "browser"], vmKeys: [], keys: [], defaultScout: false });
  expect(await Bun.file(path).text()).not.toContain("defaultScout");
});

test("a maximum run time from an earlier version is read past and dropped from the config", async () => {
  const { path, store: config } = await store("houses:\n  work:\n    network: { allow: [] }\n    scoutLimits: { maxScouts: 3, timeoutMinutes: 60 }\n    scouts:\n      - { name: qa, description: QA, resources: { cpus: 4, timeoutMinutes: 90 } }\n");
  expect((await config.load()).houses[0]!.scoutLimits).toEqual({});
  await config.migrate();
  expect(await Bun.file(path).text()).not.toContain("timeoutMinutes");
});

test("a legacy section v0.28 refused is refused still: the frozen reader takes what v0.28 took, nothing more", async () => {
  const bad = V028_CONFIG.replace('description: "Anything on the open web"', 'description: ""');
  expect(() => parseHousehold(parse(bad), "test", knownChannelKinds(), configSchemas([]))).toThrow();
  expect(v028Schemas([]).householdFile.safeParse(parse(bad)).success).toBe(false);
});
