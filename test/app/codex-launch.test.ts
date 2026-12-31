import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnessLayouts, placePets, type HarnessMap } from "../../src/app/agents";
import { PetPlane } from "../../src/app/pet-plane";
import type { Household, House, Pet } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";
import { HouseSkills } from "../../src/infra/house-skills";
import { tempDir } from "../helpers";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { FakeRuntime } from "./fake-runtime";

/*
 * Codex bots launch byte for byte as they did before Codex was a plugin (p6-design.md §10, P6.7: "env byte-equality"):
 * for each way a Codex bot's launch differs (an API key, a ChatGPT sign-in with and without its apps, model, effort,
 * every mode and the old aliases, a scout, a sideworker), its VM's environment, labels (the launch and env hashes, its
 * placement) and mounts equal the fixture, which was written from the release before the move, when Codex was core's
 * own adapter. Recorded again once P5.4 moved the instructions' Schedules section into the cron plugin (its prompt,
 * given through the plugin host, which this plane alone doesn't run): the seven bots' Schedules section, and the
 * launch, env and placement hashes that cover it, were the only difference (the sideworker and the two scouts equal
 * throughout; every other variable, its order, the image and the mounts equal). The two scouts' entries recorded again
 * at scouts v2 P1.3: their harness's standard scout image as made ready, no Docker disk (its disk label "none"), the
 * plain-HTTP proxy variables, and the hashes that cover them; every bot's unchanged. Then every launch's `HOUSEHOLD_COMMAND_ENV` (the names its
 * agent's own commands must get) and the env hash covering it; the launch and placement hashes unchanged. Nothing real: a fake runtime, no VM
 * booted, nothing sent to OpenAI.
 */

const FIXTURE = join(import.meta.dir, "..", "fixtures", "codex-launch.json");
const TRANSPORT = { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ house, pet }: { house: string; pet: string }) => `token-${house}-${pet}` };

const KEYS: AgentKey[] = [
  { name: "api", provider: "openai", value: "sk-proj-fixture-0123456789" },
  { name: "chatgpt", provider: "openai", value: "codex-chatgpt:acct-fixture" },
];
const pet = (fields: Partial<Pet>): Pet => ({ title: "Bot", agent: "codex-app-server", key: "api", ...fields } as Pet);
const NETWORK = { kind: "allowlist" as const, allow: [] };
/** A scout's standard scout image, approved on its card and made ready (P1.3): a checkout's, built here. */
const SCOUT_IMAGE = { image: { label: "standard scout image of codex-app-server", release: "test", built: "checkout" as const }, prepared: { kind: "built" as const, ref: "household-scout-codex-app-server", id: "sha256:scout-fixture" } };

/** Every way a Codex bot's launch differs, as bots of one workspace (a scout and a sideworker among them). */
const PETS = (base: string): Pet[] => [
  pet({ name: "plain" }),
  pet({ name: "tuned", model: "gpt-6.2-sol", reasoningEffort: "high", mode: "readOnly" }),
  pet({ name: "review", model: "gpt-6-luna", reasoningEffort: "max", mode: "autoReview" }),
  pet({ name: "alias", mode: "auto" }),
  pet({ name: "manual", model: "gpt-5.5", mode: "manual" }),
  pet({ name: "signin", key: "chatgpt", settings: { chatgptApps: "true" } }),
  pet({ name: "signin-off", key: "chatgpt", model: "gpt-6.3-astra", reasoningEffort: "ultra", settings: { chatgptApps: "false" } }),
  pet({ name: "worker", key: "chatgpt", settings: { chatgptApps: "true" }, sideworker: { parent: "signin", cwd: "/home/agent/projects/one", branch: "feature" } }),
  pet({ name: "s-meter", key: "api", scout: { definition: "meter", parent: "plain", homePath: join(base, "scout-home"), skillsPath: join(base, "scout-skills"), instructions: "", network: NETWORK, ...SCOUT_IMAGE } }),
  pet({ name: "s-apps", key: "chatgpt", settings: { chatgptApps: "true" }, scout: { definition: "apps", parent: "signin", homePath: join(base, "scout-apps"), skillsPath: join(base, "scout-skills"), instructions: "", network: NETWORK, ...SCOUT_IMAGE } }),
];

const house = (base: string): House => ({ name: "work", pets: PETS(base), channels: [], people: { owners: [] }, network: { allow: [] }, secrets: [{ name: "tool", env: "TOOL_TOKEN", hosts: ["tool.example.com"], value: "a-secret-value-1234" }] } as unknown as House);

/** Each Codex bot's launch, as a fresh plane launches it with `agents`: env, labels (but identity, made of the rest, and lineage) and mounts. */
export async function codexLaunches(agents: HarnessMap): Promise<Record<string, unknown>> {
  const base = tempDir();
  // Household's scout skill, as a release ships it: a scout's VM is never made without it.
  mkdirSync(join(base, "scout-skills", "household-scout-run"), { recursive: true });
  writeFileSync(join(base, "scout-skills", "household-scout-run", "SKILL.md"), "---\nname: household-scout-run\n---\n");
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  runtime.held.set(SCOUT_IMAGE.prepared.ref, "verified"); // its scouts' image, as made ready before the reload
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, new HouseSkills(join(base, "skills")));
  plane.useLayouts(() => harnessLayouts(agents));
  plane.builtinSkillsFrom(() => "/release/share/builtin-skills");
  const household = { keys: KEYS, houses: [house(base)] } as unknown as Household;
  const { placed, unavailable } = placePets(agents as HarnessMap<never>, household);
  expect(unavailable).toEqual([]);
  await plane.reconcile({ wanted: placed as never });
  const out: Record<string, unknown> = {};
  for (const each of placed) {
    const spec = runtime.specs.find((one) => one.labels?.["household.pet"] === each.pet)!;
    // Its identity is a hash of the rest (image, labels, mounts); its lineage is random for every new VM.
    const { "household.identity": _identity, "household.vm": _lineage, ...labels } = spec.labels ?? {};
    out[each.pet] = {
      image: spec.image,
      env: spec.env,
      labels,
      mounts: JSON.parse(JSON.stringify(spec.mounts ?? []).replaceAll(realpathSync(base), "<base>").replaceAll(base, "<base>")) as unknown,
    };
  }
  return out;
}

test("Codex bots launch byte for byte as before: env, labels and mounts of every kind of launch equal the fixture", async () => {
  // Codex from its plugin, composed as the daemon composes it with the plugin on (test/plugins/codex-kit.ts).
  const launches = await codexLaunches(withClaudeCode());
  if (process.env.WRITE_CODEX_LAUNCH_FIXTURE === "1" && !existsSync(FIXTURE)) writeFileSync(FIXTURE, `${JSON.stringify(launches, null, 2)}\n`);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  expect(Object.keys(launches)).toEqual(Object.keys(fixture));
  for (const name of Object.keys(fixture)) expect({ name, launch: launches[name] }).toEqual({ name, launch: fixture[name] });
});
