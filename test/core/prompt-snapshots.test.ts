import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOUSE_FEATURES, type HouseFeatures } from "../../src/core/house-features";
import { systemPrompt, type PromptContext, type PromptRole } from "../../src/core/prompts";

/**
 * Every agent's whole system prompt, per role and per workspace feature switch (and the other things a prompt
 * depends on: scheduled restarts, shared folders, a one-way channel), pinned word for word. Pinned at the commit before
 * the prompt's sections could be contributed (P3.2), and unchanged by it. `PIN_PROMPTS=1 bun test <this file>` writes
 * the file again from what the code says now: only for a change that means to change a prompt.
 */
const SNAPSHOT = join(import.meta.dir, "fixtures", "prompts.json");

const ALL: HouseFeatures = { scouts: true, preview: true, sideworkers: true, inboxes: true, httpChannels: true };
const NONE: HouseFeatures = { scouts: false, preview: false, sideworkers: false, inboxes: false, httpChannels: false };
const roles: Record<string, PromptRole> = {
  bot: { kind: "pet" },
  sideworker: { kind: "sideworker", name: "sibling-w1", parent: "sibling", house: "work", cwd: "/home/agent/projects/app", branch: "w1" },
  scout: { kind: "scout", name: "prod-ops", parent: "sibling", house: "work", instructions: "Read first, change nothing.\n" },
};

const scenarios: Record<string, PromptContext> = {};
for (const [name, role] of Object.entries(roles)) {
  scenarios[`${name}: every feature on`] = { role, features: ALL };
  scenarios[`${name}: every feature off`] = { role, features: NONE };
  for (const feature of Object.keys(HOUSE_FEATURES) as (keyof HouseFeatures)[]) scenarios[`${name}: ${feature} off`] = { role, features: { ...ALL, [feature]: false } };
  scenarios[`${name}: shared folders`] = { role, features: ALL, volumes: [{ name: "photos", access: "read" }, { name: "projects", access: "write" }] };
}
scenarios["bot: scheduled restarts"] = { role: roles.bot!, features: ALL, lifecycle: { enabled: true, every: "daily", at: "04:00", notice: 5 } };
scenarios["bot: a one-way channel"] = { role: roles.bot!, features: NONE, oneWay: true };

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
