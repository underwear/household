import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOUSE_FEATURES, KEPT_SWITCHES } from "../../src/core/house-features";
import { systemPrompt, type PromptContext, type PromptFeatures, type PromptRole } from "../../src/core/prompts";
import { CRON_PROMPT } from "../../src/plugins/cron/prompt";
import { MEMORY_PROMPT } from "../../src/plugins/memory/prompt";
import { PREVIEW_PROMPT } from "../../src/plugins/preview/prompt";
import { INBOX_PROMPT } from "../../src/plugins/inbox/prompt";

/**
 * Every agent's whole system prompt, per role and per workspace feature switch (and the other things a prompt
 * depends on: scheduled restarts, shared folders, a one-way channel), pinned word for word. Pinned at the commit before
 * the prompt's sections could be contributed (P3.2), and unchanged by it; memory's section is its plugin's since P3.6
 * (on, as by default, in every scenario but those that say it is off); HTTP previews' is its plugin's since P5.10, after
 * memory's (the plugins' sections in id order), wherever the workspace has previews on; scheduled tasks' since P5.4,
 * before memory's, with Household's line on what a firing task means while that plugin runs; Inboxes' since P5.6, first
 * of the plugins' where Household's own Inbox section stood (`promptFirst`), wherever the workspace has inboxes on: the
 * file is the one pinned before P5.6, so no bot's instructions changed with the move. `PIN_PROMPTS=1 bun test <this file>` writes
 * the file again from what the code says now: only for a change that means to change a prompt.
 */
const SNAPSHOT = join(import.meta.dir, "fixtures", "prompts.json");

const ALL: PromptFeatures = { scouts: true, preview: true, sideworkers: true, inboxes: true };
const NONE: PromptFeatures = { scouts: false, preview: false, sideworkers: false, inboxes: false };
const roles: Record<string, PromptRole> = {
  bot: { kind: "pet" },
  sideworker: { kind: "sideworker", name: "sibling-w1", parent: "sibling", house: "work", cwd: "/home/agent/projects/app", branch: "w1" },
  scout: { kind: "scout", name: "prod-ops", parent: "sibling", house: "work", instructions: "Read first, change nothing.\n" },
};

/**
 * The plugins' sections as the plugin host hands them over (`promptSections`): Inboxes' first where the workspace has
 * inboxes on (`promptFirst`, its section following `inboxes`), then in id order: scheduled tasks' (its plugin on and
 * running, its switch on), memory's (its plugin on, its switch on), then HTTP previews' where the workspace has previews
 * on (the registry has it follow `preview`). test/app/plugin-prompt-order.test.ts holds the host to this order.
 */
const memory = [{ ...MEMORY_PROMPT }];
type On = { memory?: boolean; cronSection?: boolean; cronRunning?: boolean };
const sections = (features: PromptFeatures, on: On) => [...(features.inboxes ? [{ ...INBOX_PROMPT }] : []), ...(on.cronSection !== false ? [{ ...CRON_PROMPT }] : []), ...(on.memory !== false ? memory : []), ...(features.preview ? [{ ...PREVIEW_PROMPT }] : [])];
const scenarios: Record<string, PromptContext> = {};
const at = (role: PromptRole, features: PromptFeatures, rest: Partial<PromptContext> = {}, on: On = {}): PromptContext => {
  const contributed = sections(features, on);
  return { role, features, ...rest, ...(contributed.length ? { contributed } : {}), ...(on.cronRunning !== false ? { scheduledTasks: true } : {}) };
};
for (const [name, role] of Object.entries(roles)) {
  scenarios[`${name}: every feature on`] = at(role, ALL);
  scenarios[`${name}: every feature off`] = at(role, NONE);
  for (const feature of [...Object.keys(HOUSE_FEATURES), ...Object.keys(KEPT_SWITCHES)] as (keyof PromptFeatures)[]) scenarios[`${name}: ${feature} off`] = at(role, { ...ALL, [feature]: false });
  scenarios[`${name}: shared folders`] = at(role, ALL, { volumes: [{ name: "photos", access: "read" }, { name: "projects", access: "write" }] });
  // Memory off (its plugin off, or its switch off in the workspace): no section of it.
  scenarios[`${name}: memory off`] = at(role, ALL, {}, { memory: false });
  scenarios[`${name}: memory and inboxes off`] = at(role, { ...ALL, inboxes: false }, {}, { memory: false });
  // Scheduled tasks' switch off in the workspace (the plugin running): no section of it, Household's line on a firing task kept.
  scenarios[`${name}: scheduled tasks switched off`] = at(role, ALL, {}, { cronSection: false });
  // The plugin off (or failed): neither.
  scenarios[`${name}: scheduled tasks plugin off`] = at(role, ALL, {}, { cronSection: false, cronRunning: false });
}
scenarios["bot: scheduled restarts"] = at(roles.bot!, ALL, { lifecycle: { enabled: true, every: "daily", at: "04:00", notice: 5 } });
scenarios["bot: a one-way channel"] = at(roles.bot!, NONE, { oneWay: true });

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
