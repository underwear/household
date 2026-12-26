import { expect, test } from "bun:test";
import type { PlacedPet } from "../../src/app/agents";
import { PetPlane } from "../../src/app/pet-plane";
import type { AgentAdapter } from "../../src/core/agent";
import { CORE_LAUNCH_NAMES, harnessEnvProblem } from "../../src/core/harness-env";
import { FakeRuntime } from "./fake-runtime";

/*
 * What core puts into a bot's launch beside its harness (p6-design.md §2.5): every such name is one a harness may not
 * set (the env checks stay in step with the launch), and a harness variable that is also one of the bot's secrets' is
 * refused at launch, named, never put silently over the other.
 */

const TRANSPORT = { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ pet }: { pet: string }) => `token-${pet}` };

const harness = (env: Record<string, string>): AgentAdapter => ({
  name: "bare", label: "Bare", imageContext: "/adapters/bare", home: "/home/agent", env: () => env,
  models: ["m"], defaultModel: "m", providers: ["anthropic"],
  keys: [{ provider: "anthropic", kind: "API key", match: { prefix: "sk-" }, env: { BARE_KEY: "household-bare-key" }, wire: [] }],
  keyProblem: "not a key", credentialHeaders: [],
  isReady: async () => ({ ready: true }), translate: () => [], send: async () => ({ status: "sent" }), dialogVisible: async () => false,
});

const placed = (agent: AgentAdapter, more: Partial<PlacedPet> = {}): PlacedPet => ({ house: "work", pet: "sibling", agent, model: "m", key: "k", keyUse: { kind: "API key", env: { BARE_KEY: "household-bare-key" }, wire: [] }, ...more });

test("every variable core puts into a launch is one a harness may not set", async () => {
  const runtime = new FakeRuntime();
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  await plane.reconcile({ wanted: [placed(harness({}))] });
  const env = runtime.specs.find((spec) => spec.name === "household.work.sibling")!.env!;
  const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: new Set(["BARE_KEY"]) };
  expect(Object.keys(env).length).toBeGreaterThan(5);
  for (const name of Object.keys(env)) expect({ name, refused: harnessEnvProblem({ [name]: "x" }, rules) !== undefined }).toEqual({ name, refused: true });
});

test("a harness variable that is also one of the bot's secrets' is refused at launch, named and never its value; nothing is launched", async () => {
  const runtime = new FakeRuntime();
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const secret = { name: "tool", hosts: [{ host: "tool.example.com", port: 443 }], header: "authorization", env: "TOOL_SETTING", placeholder: "household-secret-tool" };
  const result = await plane.reconcile({ wanted: [placed(harness({ TOOL_SETTING: "harness-value" }), { secrets: [secret] })] });
  expect(result.started).toEqual([]);
  expect(result.failed.map(({ pet, what, error }) => [pet, what, (error as Error).message])).toEqual([["sibling", "place", "its harness Bare sets TOOL_SETTING, which is also the variable of one of its secrets or keys: give that secret or key another variable"]]);
  expect(runtime.specs).toEqual([]);
  // A scout's capability key in its VM counts the same.
  const scout = await plane.reconcile({ wanted: [placed(harness({ CAP_KEY: "x" }), { pet: "scout-1", scout: { env: { CAP_KEY: "a-real-value" } } as unknown as PlacedPet["scout"] })] });
  expect(scout.failed.map(({ error }) => (error as Error).message)).toEqual(["its harness Bare sets CAP_KEY, which is also the variable of one of its secrets or keys: give that secret or key another variable"]);
});
