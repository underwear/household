import { knownChannelKinds } from "../../src/app/kinds";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { expect, test } from "bun:test";
import type { AgentAdapter } from "../../src/core/agent";
import { agentCheck, agentOf, placePets } from "../../src/app/agents";
import type { Household } from "../../src/core/household";

import { ConfigStore } from "../../src/infra/config-store";
import { join } from "node:path";
import { tempDir } from "../helpers";

const base = claudeCodeTmux;
const agent: AgentAdapter = {
  ...base,
  name: "reasoner",
  models: ["small", "big"],
  defaultModel: "small",
  acceptsReasoningEffort: (model, effort) => model === "big" && ["low", "high"].includes(effort),
  modelOptions: (model) => ({ id: model, label: model, ...(model === "big" ? { supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }, { reasoningEffort: "high", description: "Thorough" }] } : {}) }),
};
const agents = new Map([[agent.name, agent], [base.name, base]]);
const keys = [{ name: "test", provider: "anthropic" as const, value: "sk-ant-oat01-fixture" }];
const pet = { name: "pet", agent: agent.name, model: "big", key: "test" };

test("placement preserves explicit effort and omission retains native defaults", () => {
  expect(agentOf(agents, pet, keys)).not.toHaveProperty("reasoningEffort");
  expect(agentOf(agents, { ...pet, reasoningEffort: "high" }, keys)).toMatchObject({ reasoningEffort: "high" });
  const household: Household = { daemon: {}, keys, houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ ...pet, reasoningEffort: "low" }], people: { owners: [] }, channels: [] }] };
  expect(placePets(agents, household).placed[0]).toMatchObject({ reasoningEffort: "low" });
});

test("effort validation uses the selected model and rejects agents without support", () => {
  expect(agentOf(agents, { ...pet, reasoningEffort: "turbo" }, keys)).toMatchObject({ problem: expect.stringContaining("low, high") });
  expect(agentOf(agents, { ...pet, model: "small", reasoningEffort: "high" }, keys)).toMatchObject({ problem: expect.stringContaining("leave reasoningEffort out") });
  expect(agentOf(agents, { name: "pet", agent: base.name, key: "test", reasoningEffort: "turbo" }, keys)).toMatchObject({ problem: expect.stringContaining("unsupported reasoning effort") });
});

test("unsupported effort edits and model switches leave persisted config unchanged", async () => {
  const config = new ConfigStore(join(tempDir(), "household.yaml"), knownChannelKinds, [], agentCheck(agents));
  await config.addKey("test", keys[0]!);
  await config.createHouse("work");
  await config.addPet("work", "pet", { agent: agent.name, model: "big", key: "test", reasoningEffort: "high" });
  await expect(config.updatePet("work", "pet", { reasoningEffort: "turbo" })).rejects.toThrow("unsupported reasoning effort");
  await expect(config.updatePet("work", "pet", { model: "small" })).rejects.toThrow("unsupported reasoning effort");
  expect((await config.load()).houses[0]!.pets[0]).toMatchObject({ model: "big", reasoningEffort: "high" });
  await config.updatePet("work", "pet", { model: "small", reasoningEffort: null });
  expect((await config.load()).houses[0]!.pets[0]).not.toHaveProperty("reasoningEffort");
});

test("each pet is placed with the system prompt of its role", () => {
  const scout = { ...pet, name: "scout-1", scout: { definition: "general", parent: "pet", instructions: "Be careful.", homePath: "/tmp", network: { kind: "allowlist", allow: [] } } } as never;
  const worker = { ...pet, name: "pet-w1", sideworker: { parent: "pet", cwd: "/home/agent/work" } } as never;
  const household: Household = { daemon: {}, keys, houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, pets: [pet, worker, scout], people: { owners: [] }, channels: [] }] };
  const [placedPet, placedWorker, placedScout] = placePets(agents, household).placed;
  expect(placedPet!.instructions).toStartWith("Household runs you in a VM");
  expect(placedWorker!.instructions).toStartWith("You are sideworker pet-w1, dispatched by bot pet in workspace work");
  expect(placedScout!.instructions).toStartWith("You are scout general of workspace work, in a VM of your own that is deleted when you finish. Bot pet handed you one task");
  expect(placedScout!.instructions).not.toContain("Be careful."); // the standard scout has no owner's instructions: its brief is its task
  // The plugins' sections for the workspace go into each one's prompt, for the roles they name; none: as before.
  const asked: string[] = [];
  const [withPet, withWorker, withScout] = placePets(agents, household, undefined, (house) => { asked.push(house.name); return [{ title: "Notes", for: "bot-and-helpers", text: "- Notes." }]; }).placed;
  expect(asked).toEqual(["work", "work", "work"]);
  expect(withPet!.instructions).toBe(placedPet!.instructions!.replace("\n\nScouts\n", "\n\nNotes\n- Notes.\n\nScouts\n"));
  expect(withWorker!.instructions).toContain("\n\nNotes\n- Notes.\n\n");
  expect(withScout!.instructions).toBe(placedScout!.instructions);
});

test("with the HTTP previews plugin not on, its agents are told nothing of previews, not even that they are off; on, as before", () => {
  const worker = { ...pet, name: "pet-w1", sideworker: { parent: "pet", cwd: "/home/agent/work" } } as never;
  const household: Household = { daemon: {}, keys, houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, features: { preview: false }, pets: [pet, worker], people: { owners: [] }, channels: [] }] };
  // Its plugin on, its switch off: "Off in this workspace" names it, for the bot and its sideworker, as before.
  const on = placePets(agents, household, undefined, Object.assign(() => [], { unavailable: () => [] })).placed;
  expect(on[0]!.instructions).toContain("Off in this workspace\n- Scouts, HTTP previews, Inboxes: your human can turn them on");
  expect(on[1]!.instructions).toContain("Off in this workspace\n- HTTP previews: your human can turn them on");
  // Its plugin off (or not working): nothing of it, the others named as ever; a sideworker, with nothing else off, no such line.
  const off = placePets(agents, household, undefined, Object.assign(() => [], { unavailable: () => ["preview" as const] })).placed;
  expect(off[0]!.instructions).toContain("Off in this workspace\n- Scouts, Inboxes: your human can turn them on");
  expect(off[0]!.instructions).not.toContain("HTTP previews");
  expect(off[1]!.instructions).not.toContain("Off in this workspace");
  expect(off[1]!.instructions).not.toContain("HTTP previews");
  // Its switch on while its plugin is off: nothing either (no section, no tools, no "off").
  const switchedOn = placePets(agents, { ...household, houses: [{ ...household.houses[0]!, features: { preview: true } }] }, undefined, Object.assign(() => [], { unavailable: () => ["preview" as const] })).placed;
  expect(switchedOn.map((each) => each.instructions!.includes("HTTP previews"))).toEqual([false, false]);
  // Plugin on, switch on: its section (as the plugin host hands it over), never named as off; for the bot and its sideworker.
  const section = { title: "HTTP previews", for: "bot-and-helpers" as const, text: "- To show your human an HTTP app running in your VM, use `preview_open`." };
  const both = placePets(agents, { ...household, houses: [{ ...household.houses[0]!, features: { preview: true } }] }, undefined, Object.assign(() => [section], { unavailable: () => [] })).placed;
  for (const each of both) {
    expect(each.instructions).toContain("\n\nHTTP previews\n- To show your human");
    expect(each.instructions).not.toMatch(/Off in this workspace\n- [^\n]*HTTP previews/);
  }
});
