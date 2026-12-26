import { expect, test } from "bun:test";
import { knownCredentialSources } from "../../src/app/agents";
import { backupContributors } from "../../src/app/backup-data";
import { UTILITY_SUBJECT } from "../../src/app/credential-sources";
import { bundledPlugins } from "../../src/app/plugins";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { waitFor } from "../helpers";
import { echoBundled, signinEchoBundled } from "../plugins/fixture-harness";
import { householdFixture } from "./household-fixture";

/*
 * Credential sources and their sign-in VMs without their harness (p6-design.md A.2.5, A.3, P6.5c2's gate rows): with
 * the harness a source's sign-ins reach absent from the daemon's live map (in P6.6: Claude Code off, or failed), the
 * daemon still starts the source, and a sign-in boots the bundled, locked image of that harness, its user's home, with
 * no lookup in the registry. Nothing real: a fake runtime, no VM booted.
 */

test("sources without harnesses: with no claude-code-tmux among core's harnesses, both sources are known, Claude's is started, and a backup declares it left out with its words", async () => {
  expect(knownCredentialSources().map((source) => source.id)).toEqual(["claude-signin", "codex-chatgpt"]);
  expect(backupContributors(knownCredentialSources()).find((each) => each.id === "claude-signin")!.data).toEqual({ kind: "excluded", label: "Claude sign-in", why: "each renewal (every few hours) kills the tokens before it, so a copy is dead within hours" });
  const f = await householdFixture();
  f.agents.delete("claude-code-tmux");
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?code=true&state=fixture" : "READY");
  // Claude Code as a plugin (P6.6's shape), off: the harness the source's sign-ins reach is in no live map.
  await f.config.setPlugin("claude-code", { enabled: false });
  const contexts = new Map<string, string>();
  const prepare = f.runtime.prepareImage.bind(f.runtime);
  Object.assign(f.runtime, { prepareImage: async (tag: string, context: string) => { contexts.set(tag, context); return prepare(tag); } });
  // What the registry is asked by name: the live map's core part is the fixture's map.
  const asked: string[] = [];
  const get = f.agents.get.bind(f.agents);
  f.agents.get = (name: string) => { asked.push(name); return get(name); };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signinEchoBundled()] } });
  try {
    asked.length = 0;
    // The source was started (its sign-in flow is there), and a code sign-in boots its VM.
    const signin = await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" });
    expect(signin!.status).toBe(201);
    await waitFor(() => f.runtime.specs.some((spec) => spec.name.startsWith("household-utility-")), 5000);
    const vm = { spec: f.runtime.specs.find((spec) => spec.name.startsWith("household-utility-"))! };
    // The bundled plugin's image of that harness, from its folder (a release pulls it by the lock's digest, by name).
    expect(vm.spec.image).toBe("household-agent-claude-code-tmux");
    expect(contexts.get("household-agent-claude-code-tmux")).toMatch(/test\/fixtures\/echo-harness\/image$/);
    // Its source's home and env, core's after them.
    expect(vm.spec.env).toMatchObject({ HOME: "/home/agent", HOUSEHOLD_UTILITY: "signin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
    expect(vm.spec.env!.HTTPS_PROXY).toContain("household:");
    // It went to no registry for it.
    expect(asked).not.toContain("claude-code-tmux");
    expect(f.gateway.policy.tokens.some((entry) => entry.house === UTILITY_SUBJECT)).toBe(true);
    expect(claudeSignin.utility).toEqual({ image: "claude-code-tmux", home: "/home/agent", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("the admin is told every installed harness's reserved prefixes, its plugin on or off (/api/me)", async () => {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled()] } });
  try {
    const me = (await f.api("GET", "/api/me"))!.body as { reservedEnv: string[] };
    expect(me.reservedEnv).toEqual(expect.arrayContaining(["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "ECHO_"]));
    // (The refusal itself is the config check's, over this registry: harness-facts.test.ts; the fixture's store runs none.)
    await f.config.setPlugin("echo", { enabled: false });
    await f.reload();
    expect(((await f.api("GET", "/api/me"))!.body as { reservedEnv: string[] }).reservedEnv).toContain("ECHO_");
  } finally {
    await daemon.stop();
  }
}, 30_000);
