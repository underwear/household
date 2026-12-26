import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOUSE_FEATURES, type HouseFeatures } from "../../src/core/house-features";
import { systemPrompt, type PromptContext, type PromptRole } from "../../src/core/prompts";
import { CRON_PROMPT } from "../../src/plugins/cron/prompt";
import { MEMORY_PROMPT } from "../../src/plugins/memory/prompt";

/**
 * Every agent's whole system prompt, per role and per workspace feature switch (and the other things a prompt
 * depends on: scheduled restarts, shared folders, a one-way channel), pinned word for word. Pinned at the commit before
 * the prompt's sections could be contributed (P3.2), and unchanged by it; memory's section is its plugin's since P3.6
 * (on, as by default, in every scenario but those that say it is off), and scheduled tasks' since P5.4 (likewise: its
 * section, and Household's line on what a firing task means while the plugin runs). `PIN_PROMPTS=1 bun test <this file>` writes
 * the file again from what the code says now: only for a change that means to change a prompt.
 */
const SNAPSHOT = join(import.meta.dir, "fixtures", "prompts.json");

const ALL: HouseFeatures = { scouts: true, preview: true, sideworkers: true, inboxes: true };
const NONE: HouseFeatures = { scouts: false, preview: false, sideworkers: false, inboxes: false };
const roles: Record<string, PromptRole> = {
  bot: { kind: "pet" },
  sideworker: { kind: "sideworker", name: "sibling-w1", parent: "sibling", house: "work", cwd: "/home/agent/projects/app", branch: "w1" },
  scout: { kind: "scout", name: "prod-ops", parent: "sibling", house: "work", instructions: "Read first, change nothing.\n" },
};

/**
 * The scheduled tasks and memory plugins on, their switches on: their sections, in id order, as the plugin host hands
 * them over (`promptSections`), and scheduled tasks running.
 */
const plugins = { contributed: [{ ...CRON_PROMPT }, { ...MEMORY_PROMPT }], scheduledTasks: true };
const scenarios: Record<string, PromptContext> = {};
for (const [name, role] of Object.entries(roles)) {
  scenarios[`${name}: every feature on`] = { role, features: ALL, ...plugins };
  scenarios[`${name}: every feature off`] = { role, features: NONE, ...plugins };
  for (const feature of Object.keys(HOUSE_FEATURES) as (keyof HouseFeatures)[]) scenarios[`${name}: ${feature} off`] = { role, features: { ...ALL, [feature]: false }, ...plugins };
  scenarios[`${name}: shared folders`] = { role, features: ALL, volumes: [{ name: "photos", access: "read" }, { name: "projects", access: "write" }], ...plugins };
  // Memory off (its plugin off, or its switch off in the workspace): no section of it.
  scenarios[`${name}: memory off`] = { role, features: ALL, contributed: [{ ...CRON_PROMPT }], scheduledTasks: true };
  scenarios[`${name}: memory and inboxes off`] = { role, features: { ...ALL, inboxes: false }, contributed: [{ ...CRON_PROMPT }], scheduledTasks: true };
  // Scheduled tasks' switch off in the workspace (the plugin running): no section of it, Household's line on a firing task kept.
  scenarios[`${name}: scheduled tasks switched off`] = { role, features: ALL, contributed: [{ ...MEMORY_PROMPT }], scheduledTasks: true };
  // The plugin off (or failed): neither.
  scenarios[`${name}: scheduled tasks plugin off`] = { role, features: ALL, contributed: [{ ...MEMORY_PROMPT }] };
}
scenarios["bot: scheduled restarts"] = { role: roles.bot!, features: ALL, lifecycle: { enabled: true, every: "daily", at: "04:00", notice: 5 }, ...plugins };
scenarios["bot: a one-way channel"] = { role: roles.bot!, features: NONE, oneWay: true, ...plugins };

const now = Object.fromEntries(Object.entries(scenarios).map(([name, context]) => [name, systemPrompt(context)]));
if (process.env.PIN_PROMPTS === "1") writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`);
const pinned = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, string>;

for (const name of Object.keys(scenarios)) {
  test(`the system prompt, word for word: ${name}`, () => {
    expect(now[name]).toBe(pinned[name]!);
  });
}

test("the snapshot names no scenario this file does not run", () => {
  expect(Object.keys(pinned).sort()).toEqual(Object.keys(scenarios).sort());
});
