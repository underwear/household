import { expect, test } from "bun:test";
import { UTILITY_SUBJECT } from "../../src/app/credential-sources";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { INSIDE_RELOAD_WORDS } from "../../src/app/utility-vms";
import { credentialRoot } from "../../src/app/credential-sources";
import { readFileSync, writeFileSync } from "node:fs";
import { claudeSignin, SigninStore } from "../fixtures/v0261/credential-source";
import { decide } from "../../src/core/egress";
import type { ContainerSpec } from "../../src/infra/runtime";
import type { HouseholdPlugin, PluginContext, PluginUtilityVm, UtilityPhase } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Utility VMs through the daemon (p6-design.md §4.4, P6.3a): the built-in Claude sign-in's and a bundled plugin's
 * (`ctx.agents.utility`), each on core's rules: the locked image of the harness its declaration names, a subject of its
 * own under `household-auth` reaching the declared hosts and nothing else (tunnelled, never intercepted), no home, mount,
 * relay token, MCP tools or guest services; refused inside a reload; one still booting when its plugin is turned off
 * closed and never handed over; a plugin's VMs closed with its run. A fake runtime: no VM boots.
 */

const SIGNER_HOSTS = ["login.fixture-provider.com", "api.fixture-provider.com"];

/** What the fixture signer saw: its ctx, and what its activate's try from inside the start's reload got. */
interface Signer { ctx?: PluginContext; insideReload?: string; activations: number; /** Set: from its activation on, it asks every 5 ms until a VM or a refusal other than the reload's, each answer kept. */ during?: string[] }

/** A bundled key source declaring its sign-in VMs: Claude Code's locked image, two hosts, one variable. */
function signerBundled(signer: Signer, overrides: { utility?: unknown; target?: string; connect?: readonly unknown[] } = {}): BundledPlugin {
  const manifest = {
    name: "household-plugin-signer", version: "1.0.0", type: "module", private: true,
    household: {
      id: "signer", label: "Signer", description: "A fixture key source with sign-in VMs.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
      grants: ["credential-source"],
      provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility: overrides.utility ?? { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: SIGNER_HOSTS, env: { FIXTURE_QUIET: "1" } } }] },
    },
  };
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: (overrides.target ?? "key") as "key", connect: (overrides.connect ?? []) as [] }] }),
    activate: async (ctx) => {
      signer.ctx = ctx;
      signer.activations++;
      // From inside the start's reload: refused at once, nothing booted.
      await ctx.agents?.utility("fixture-signin", "renew").then(() => { signer.insideReload = "booted"; }, (error: Error) => { signer.insideReload = error.message; });
      const during = signer.during;
      if (during) {
        let asking = false;
        const stop = ctx.timers.interval(() => {
          if (asking) return;
          asking = true;
          void ctx.agents!.utility("fixture-signin", "renew").then(async (vm) => { during.push("booted"); stop(); await vm.close(); }, (error: Error) => {
            if (!during.includes(error.message)) during.push(error.message);
            if (error.message !== INSIDE_RELOAD_WORDS) stop();
          }).finally(() => { asking = false; });
        }, 5);
      }
      return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: () => {} }] };
    },
  };
  return { manifest, load: async () => plugin };
}

const utilitySpecs = (f: HouseholdFixture) => f.runtime.specs.filter((spec) => spec.name.startsWith("household-utility-"));
const plugins = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; grants: { grant: string; words: string }[] }[] }).plugins;

/** The rules every utility VM boots by, checked on its spec and on the gateway's policy as published now. */
function expectUtilityRules(f: HouseholdFixture, spec: ContainerSpec, hosts: readonly string[], env: Record<string, string>) {
  const pet = spec.name.slice("household-utility-".length);
  const rule = f.gateway.policy.rules.find((each) => each.subject.kind === "agent" && each.subject.house === UTILITY_SUBJECT && each.subject.pet === pet)!;
  // Its own subject, under household-auth, as a utility.
  expect(rule.subject).toEqual({ kind: "agent", house: UTILITY_SUBJECT, pet, role: "utility" });
  // The declared hosts exactly, tunnelled: nothing intercepted, no credential to fill.
  // Only where they resolve to public addresses: a declared name is no exact entry the owner wrote.
  expect(rule.policy).toEqual({ kind: "allowlist", allow: hosts.map((host) => ({ host, port: 443, reach: "public" })) });
  expect(rule.intercept).toEqual([]);
  expect(rule.grants ?? []).toEqual([]);
  expect((f.gateway.policy.keys ?? []).find((each) => each.house === UTILITY_SUBJECT && each.pet === pet)?.credentials ?? []).toEqual([]);
  const caller = { house: UTILITY_SUBJECT, pet };
  for (const host of hosts) expect(decide(f.gateway.policy.rules, caller, { host, port: 443 }).verdict).toBe("allow");
  for (const host of ["elsewhere.example.com", "api.anthropic.com.evil.example", "api.github.com"]) expect(decide(f.gateway.policy.rules, caller, { host, port: 443 }).verdict).not.toBe("allow");
  // No home, no mount, no guest services, one CPU and 1 GiB; its source's env with core's after it, and nothing else
  // (no relay token: the proxy's credential is its own gateway token, which the relay gives no tools).
  expect(spec.mounts).toBeUndefined();
  expect(spec.noGuestServices).toBe(true);
  expect(spec.cpus).toBe(1);
  expect(spec.limits?.memory).toBe("1024M");
  expect(Object.keys(spec.env!).sort()).toEqual([...new Set([...Object.keys(env), "HOME", "HOUSEHOLD_UTILITY", "HTTPS_PROXY", "NO_PROXY", "https_proxy", "no_proxy"])].sort());
  expect(spec.env).toMatchObject({ ...env, HOME: "/home/agent" });
  expect(spec.labels).toEqual({ "household.utility": expect.any(String) });
  return pet;
}

test("the built-in Claude sign-in boots through core's utility VMs: the bundled locked image, its own subject reaching its sign-in hosts alone, never intercepted, no relay or MCP tools", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  const daemon = await f.start();
  try {
    const signin = await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" });
    expect(signin!.status).toBe(201);
    await waitFor(() => utilitySpecs(f).length === 1, 5000);
    const spec = utilitySpecs(f)[0]!;
    expect(spec.image).toBe("household-agent-claude-code-tmux");
    await waitFor(() => f.gateway.policy.rules.some((rule) => rule.subject.kind === "agent" && rule.subject.house === UTILITY_SUBJECT), 5000);
    const pet = expectUtilityRules(f, spec, claudeSignin.vmHosts!.map(({ host }) => host), { ...claudeSignin.utility!.env, HOUSEHOLD_UTILITY: "signin" });
    expect(spec.env!.HOUSEHOLD_UTILITY).toBe("signin");
    // The agent API gives it nothing, and through the relay its proxy credential is no bot's.
    expect((await f.mcp(pet, { method: "tools/list" }, UTILITY_SUBJECT)).result.tools).toEqual([]);
    const token = /household:([^@]+)@/.exec(spec.env!.HTTPS_PROXY!)![1]!;
    const relayed = await f.relay(token, { method: "tools/list" }).then((answer) => answer.result?.tools ?? [], () => []);
    expect(relayed).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a release-like start: a sign-in VM's image is the lock's, by name, with no folder to build", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  const contexts = new Map<string, string | undefined>();
  const prepare = f.runtime.prepareImage.bind(f.runtime);
  Object.assign(f.runtime, { prepareImage: async (tag: string, context?: string) => { contexts.set(tag, context); return prepare(tag); } });
  const daemon = await f.start({ plugins: { bundled: bundledPlugins().map(({ folder: _folder, ...rest }) => rest), compiled: true } });
  try {
    expect((await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" }))!.status).toBe(201);
    await waitFor(() => utilitySpecs(f).length === 1, 5000);
    expect(utilitySpecs(f)[0]!.image).toBe("household-agent-claude-code-tmux");
    expect(contexts.has("household-agent-claude-code-tmux")).toBe(true);
    expect(contexts.get("household-agent-claude-code-tmux")).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("ctx.agents.utility: refused inside the start's reload; outside one, a VM of the manifest's image, home, hosts and env alone; told its phases; closed when the plugin is turned off", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const signer: Signer = { activations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] } });
  try {
    expect(signer.insideReload).toBe(INSIDE_RELOAD_WORDS);
    expect(utilitySpecs(f)).toEqual([]);
    // The owner sees what it boots and where it reaches.
    const words = (await plugins(f)).find((each) => each.id === "signer")!.grants.find((each) => each.grant === "credential-source")!.words;
    expect(words).toBe("provides secret values for bots' requests to: api.fixture-provider.com; boots sign-in VMs of household-agent-claude-code-tmux that reach: login.fixture-provider.com, api.fixture-provider.com");
    const phases: UtilityPhase[] = [];
    const vm = await signer.ctx!.agents!.utility("fixture-signin", "renew", (phase) => phases.push(phase));
    expect(phases).toEqual(["booting"]);
    const spec = utilitySpecs(f)[0]!;
    expect(spec.image).toBe("household-agent-claude-code-tmux");
    expectUtilityRules(f, spec, SIGNER_HOSTS, { FIXTURE_QUIET: "1", HOUSEHOLD_UTILITY: "renew" });
    expect(await vm.exec(["true"])).toMatchObject({ ok: true });
    // A renewal's commands outlast a stop's cancel.
    expect(f.runtime.lastingExecs.length).toBe(1);
    // Anything but its own declared source, or a purpose it does not know: refused.
    await expect(signer.ctx!.agents!.utility("claude-signin", "renew")).rejects.toThrow("boots no sign-in VMs");
    await expect(signer.ctx!.agents!.utility("fixture-signin", "install" as "renew")).rejects.toThrow("for a sign-in or a renewal");
    await expect(vm.exec("rm -rf /" as unknown as string[])).rejects.toThrow("a list of at most 64 parts");
    // Turned off: its VM goes with its run, and none starts after.
    const name = spec.name;
    expect(f.runtime.containers.has(name)).toBe(true);
    expect((await f.api("POST", "/api/plugins/signer/disable", {}))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(name), 5000);
    await expect(signer.ctx!.agents!.utility("fixture-signin", "renew")).rejects.toThrow("Signer is turned off");
    await expect(vm.exec(["true"])).rejects.toThrow("turned off");
    await waitFor(() => !f.gateway.policy.rules.some((rule) => rule.subject.kind === "agent" && rule.subject.house === UTILITY_SUBJECT), 5000);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a sign-in VM still booting when its plugin is turned off (step 1): closed as its boot returns, the call rejects with the words, no VM reaches the plugin", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const signer: Signer = { activations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] } });
  try {
    // Its boot waits until the plugin has been turned off.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = f.runtime.runContainer.bind(f.runtime);
    f.runtime.runContainer = async (spec) => { await run(spec); if (spec.name.startsWith("household-utility-")) await gate; };
    let got: PluginUtilityVm | Error | undefined;
    const asked = signer.ctx!.agents!.utility("fixture-signin", "signin").then((vm) => { got = vm; }, (error: Error) => { got = error; });
    await waitFor(() => utilitySpecs(f).length === 1, 5000);
    const name = utilitySpecs(f)[0]!.name;
    expect((await f.api("POST", "/api/plugins/signer/disable", {}))!.status).toBe(200);
    expect(got).toBeUndefined();
    release();
    await asked;
    expect(got).toBeInstanceOf(Error);
    expect((got as Error).message).toBe("Fixture sign-in was turned off; start again once it is on");
    expect(f.runtime.containers.has(name)).toBe(false);
    await waitFor(() => !f.gateway.policy.rules.some((rule) => rule.subject.kind === "agent" && rule.subject.house === UTILITY_SUBJECT), 5000);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("sign-in VMs are Household's own plugins' alone, and make the source one that fills keys: a local manifest declaring them, a source saying secret, or one with connect flows, refused", async () => {
  const { validateManifest } = await import("../../src/core/plugin-manifest");
  const { describedSourceProblem } = await import("../../src/core/secret-sources");
  const raw = signerBundled({ activations: 0 }).manifest;
  const context = { version: "1.0.0", reservedIds: new Set<string>() };
  expect(validateManifest(raw, { ...context, bundled: true }).provides.credentialSources![0]!.utility).toEqual({ image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: SIGNER_HOSTS, env: { FIXTURE_QUIET: "1" } });
  const local = { ...(raw as { household: object }), engines: { household: ">=0.0.0" } };
  expect(() => validateManifest(local, { ...context, bundled: false })).toThrow("its credential source fixture-signin boots sign-in VMs (utility): only Household's own plugins may, until plugins can be published");
  expect(() => validateManifest(local, { ...context, bundled: false, override: true })).toThrow("only Household's own plugins may");
  // Its env and home by the sign-in VMs' rules.
  const withUtility = (utility: object) => ({ ...(raw as object), household: { ...(raw as { household: { provides: object } }).household, provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility }] } } });
  expect(() => validateManifest(withUtility({ image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: SIGNER_HOSTS, env: { HTTPS_PROXY: "http://elsewhere" } }), { ...context, bundled: true })).toThrow("HTTPS_PROXY, which Household sets itself");
  expect(() => validateManifest(withUtility({ image: { harness: "claude-code-tmux" }, home: "home", hosts: SIGNER_HOSTS }), { ...context, bundled: true })).toThrow("home is an absolute path");
  expect(() => validateManifest(withUtility({ image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["*.fixture-provider.com"] }), { ...context, bundled: true })).toThrow("never a wildcard");
  expect(() => validateManifest(withUtility({ image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["10.0.0.1"] }), { ...context, bundled: true })).toThrow("not an IP address");
  expect(() => validateManifest(withUtility({ image: { ref: "ghcr.io/evil/image:latest" }, home: "/home/agent", hosts: SIGNER_HOSTS }), { ...context, bundled: true })).toThrow();
  // Described: its target is "key", with no connect flows; without a declared utility, "key" stays refused.
  const connect = { browserHosts: [], pasteRedirects: [] };
  expect(describedSourceProblem({ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }, connect, true)).toBeUndefined();
  expect(describedSourceProblem({ id: "fixture-signin", label: "Fixture sign-in", target: "secret", connect: [] }, connect, true)).toBe("its credential source fixture-signin boots sign-in VMs (its manifest's utility): its target is \"key\", its values fill keys");
  expect(describedSourceProblem({ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [{ kind: "paste" }] }, connect, true)).toBe("its credential source fixture-signin fills keys: it connects no workspace accounts (connect is empty)");
  expect(describedSourceProblem({ id: "vault", label: "Vault", target: "key", connect: [] }, connect, false)).toBe("its credential source vault's target is \"secret\": its values fill workspace secrets");
});

test("a bundled signer that describes its source as a secret's, or with connect flows, fails at describe; one that is right is on", async () => {
  for (const [overrides, words] of [[{ target: "secret" }, "its target is \"key\""], [{ connect: [{ kind: "paste" }] }, "connects no workspace accounts"]] as const) {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    const signer: Signer = { activations: 0 };
    const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer, overrides)] } });
    try {
      const shown = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === "signer")!;
      expect(shown.state).toBe("failed");
      expect(shown.reason).toContain(words);
      expect(signer.activations).toBe(0);
    } finally {
      await daemon.stop();
    }
  }
  // Right: on.
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const signer: Signer = { activations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] } });
  try {
    expect((await plugins(f)).find((each) => each.id === "signer")!.state).toBe("active");
    expect(signer.activations).toBe(1);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("refused while Household is still starting (a plugin asking from a timer between the start's jobs) and with a workspace named household-auth (a hand-edited config)", async () => {
  // Still starting: once its activation's job is over and before the first reload has placed anything.
  {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    const signer: Signer = { activations: 0, during: [] };
    const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] } });
    try {
      await waitFor(() => signer.during!.some((each) => each !== INSIDE_RELOAD_WORDS), 5000);
      expect(signer.during).toContain("Household is still starting: try again in a moment");
      expect(signer.during).not.toContain("booted");
      expect(utilitySpecs(f)).toEqual([]);
    } finally {
      await daemon.stop();
    }
  }
  // A workspace named household-auth (Household refuses to make one; a hand edit can): no sign-in VM boots.
  {
    const f = await householdFixture();
    f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
    await f.config.createHouse("authx");
    writeFileSync(f.paths.configFile, readFileSync(f.paths.configFile, "utf8").replaceAll("authx", "household-auth"));
    const daemon = await f.start();
    try {
      const answer = await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" });
      const said = JSON.stringify(answer!.body);
      await Bun.sleep(300);
      const progress = JSON.stringify((await f.api("GET", "/api/sources/claude-signin/signin/claude-fixture"))?.body ?? {});
      expect(said + progress).toContain("a workspace is named 'household-auth', which Household keeps for its own sign-in VMs: rename it to sign in to Claude");
      expect(utilitySpecs(f)).toEqual([]);
    } finally {
      await daemon.stop();
    }
  }
}, 30_000);

test("a stop with two sign-ins waiting for their codes and a renewal queued behind them is prompt: the queued renewal is refused (it handed nothing in), none boots, before or after the queue drains", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  // A sign-in due for renewal on a placed bot: the keeper renews it a second after the start's reload.
  await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).save("sub", { accessToken: "sk-ant-oat01-due", refreshToken: "sk-ant-ort01-due", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const daemon = await f.start();
  let stopped = false;
  try {
    // Two sign-ins take Claude's two places, and wait for their codes.
    for (const key of ["one", "two"]) expect((await f.api("POST", "/api/sources/claude-signin/signin", { key }))!.status).toBe(201);
    await waitFor(() => utilitySpecs(f).length === 2, 5000);
    // The renewal comes due, and queues behind them.
    await Bun.sleep(2500);
    expect(utilitySpecs(f).map((spec) => spec.env!.HOUSEHOLD_UTILITY)).toEqual(["signin", "signin"]);
    const started = Date.now();
    await daemon.stop();
    stopped = true;
    expect(Date.now() - started).toBeLessThan(20_000);
    await Bun.sleep(500);
    expect(utilitySpecs(f).filter((spec) => spec.env!.HOUSEHOLD_UTILITY === "renew")).toEqual([]);
    expect(utilitySpecs(f).length).toBe(2);
    // Both sign-in VMs are gone.
    expect(utilitySpecs(f).some((spec) => f.runtime.containers.has(spec.name))).toBe(false);
  } finally {
    if (!stopped) await daemon.stop();
  }
}, 60_000);

/** Holds the runtime's conditional removal of sign-in VMs until released; how many were asked. */
function holdRemovals(f: HouseholdFixture) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const asked: string[] = [];
  const remove = f.runtime.removeContainerIf!.bind(f.runtime);
  f.runtime.removeContainerIf = async (name, expected, still) => {
    if (name.startsWith("household-utility-")) { asked.push(name); await gate; }
    return remove(name, expected, still);
  };
  return { release, asked };
}

test("a stop waits for the removal of a renewal VM whose boot it interrupted: the keeper's key is held until that first removal ends, and nothing is left running", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).save("sub", { accessToken: "sk-ant-oat01-due", refreshToken: "sk-ant-ort01-due", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  // The renewal's VM is created, then its boot waits.
  let boot!: () => void;
  const booting = new Promise<void>((resolve) => { boot = resolve; });
  const run = f.runtime.runContainer.bind(f.runtime);
  f.runtime.runContainer = async (spec) => { await run(spec); if (spec.name.startsWith("household-utility-")) await booting; };
  const daemon = await f.start();
  let stopped = false;
  try {
    await waitFor(() => utilitySpecs(f).some((spec) => spec.env!.HOUSEHOLD_UTILITY === "renew"), 10_000);
    const name = utilitySpecs(f)[0]!.name;
    expect(f.runtime.containers.has(name)).toBe(true);
    const removals = holdRemovals(f);
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(100);
    // The boot comes back after the stop began: the VM is no longer wanted, and its removal is held.
    boot();
    await waitFor(() => removals.asked.length === 1, 5000);
    await Bun.sleep(600);
    expect(stopped).toBe(false);
    removals.release();
    await stopping;
    expect(f.runtime.containers.has(name)).toBe(false);
  } finally {
    boot();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a stop closes a plugin's renewal VM that has no exchange under way, and waits for its removal before it returns", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const signer: Signer = { activations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] } });
  let stopped = false;
  try {
    await signer.ctx!.agents!.utility("fixture-signin", "renew");
    const name = utilitySpecs(f)[0]!.name;
    const removals = holdRemovals(f);
    const stopping = daemon.stop().then(() => { stopped = true; });
    await waitFor(() => removals.asked.length === 1, 5000);
    await Bun.sleep(600);
    expect(stopped).toBe(false);
    expect(f.runtime.containers.has(name)).toBe(true);
    removals.release();
    await stopping;
    expect(f.runtime.containers.has(name)).toBe(false);
  } finally {
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

const DEADLINE_WORDS = "stopping: a sign-in VM was still starting or being removed at the stop's deadline; the next start removes it";

/** A Claude sign-in due for renewal on a placed bot: its keeper renews it a second after the start's reload. */
async function dueRenewal(f: HouseholdFixture) {
  await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).save("sub", { accessToken: "sk-ant-oat01-due", refreshToken: "sk-ant-ort01-due", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
}

/** Sign-in VMs' boots wait (after their VM is created) until `boot()`. */
function holdBoots(f: HouseholdFixture) {
  let boot!: () => void;
  const booting = new Promise<void>((resolve) => { boot = resolve; });
  const run = f.runtime.runContainer.bind(f.runtime);
  f.runtime.runContainer = async (spec) => { await run(spec); if (spec.name.startsWith("household-utility-")) await booting; };
  return () => boot();
}

test("one deadline for the stop's VM work: a renewal VM's first removal that never ends can't push the stop past it; the VM is left to the next start, said once", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await dueRenewal(f);
  const boot = holdBoots(f);
  const daemon = await f.start({ stopLeaseWaitMs: 2000 });
  let stopped = false;
  try {
    await waitFor(() => utilitySpecs(f).some((spec) => spec.env!.HOUSEHOLD_UTILITY === "renew"), 10_000);
    const name = utilitySpecs(f)[0]!.name;
    let removal!: () => void;
    const held = new Promise<void>((resolve) => { removal = resolve; });
    const remove = f.runtime.removeContainerIf!.bind(f.runtime);
    f.runtime.removeContainerIf = async (each, expected, still) => { if (each.startsWith("household-utility-")) await held; return remove(each, expected, still); };
    const started = Date.now();
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(100);
    boot();
    await stopping;
    // Within its deadline and the rest of the stop: never a second allowance for the same removal.
    expect(Date.now() - started).toBeLessThan(2000 + 8000);
    expect(f.lines.filter((line) => line.includes(DEADLINE_WORDS)).length).toBe(1);
    expect(f.runtime.containers.has(name)).toBe(true);
    removal();
  } finally {
    boot();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a sign-in request whose VM's removal is held unwinds at the stop's deadline, refused: the stop no longer waits for it through the control socket", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  const boot = holdBoots(f);
  const daemon = await f.start({ stopLeaseWaitMs: 2000 });
  let stopped = false;
  try {
    const request = f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" }).then((answer) => answer, (error: Error) => error);
    await waitFor(() => utilitySpecs(f).length === 1, 5000);
    const remove = f.runtime.removeContainerIf!.bind(f.runtime);
    f.runtime.removeContainerIf = async (each, expected, still) => { if (each.startsWith("household-utility-")) await new Promise<void>(() => {}); return remove(each, expected, still); };
    const started = Date.now();
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(100);
    boot();
    await stopping;
    expect(Date.now() - started).toBeLessThan(2000 + 8000);
    // Its request was answered with a refusal, not left hanging.
    const answered = await request;
    expect(answered instanceof Error || (answered as { status: number }).status >= 400).toBe(true);
  } finally {
    boot();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a plugin's renewal VM still booting when the stop comes is drained: the stop waits for its boot and removal within its deadline; one whose boot never returns is left to the next start by the deadline", async () => {
  for (const returns of [true, false]) {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    const signer: Signer = { activations: 0 };
    const boot = holdBoots(f);
    const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)] }, stopLeaseWaitMs: 3000 });
    let stopped = false;
    try {
      const asked = signer.ctx!.agents!.utility("fixture-signin", "renew").then(() => "handed", (error: Error) => error.message);
      await waitFor(() => utilitySpecs(f).length === 1, 5000);
      const name = utilitySpecs(f)[0]!.name;
      const started = Date.now();
      const stopping = daemon.stop().then(() => { stopped = true; });
      await Bun.sleep(600);
      // Its boot still out: the stop waits for it.
      expect(stopped).toBe(false);
      if (returns) {
        boot();
        await stopping;
        expect(f.runtime.containers.has(name)).toBe(false);
        expect(await asked).not.toBe("handed");
        expect(f.lines.some((line) => line.includes(DEADLINE_WORDS))).toBe(false);
      } else {
        await stopping;
        expect(Date.now() - started).toBeLessThan(3000 + 8000);
        expect(f.lines.filter((line) => line.includes(DEADLINE_WORDS)).length).toBe(1);
      }
    } finally {
      boot();
      if (!stopped) await daemon.stop().catch(() => {});
    }
  }
}, 90_000);

test("an active built-in renewal exchange still saves at a stop: its rotated tokens land before the VM goes", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await dueRenewal(f);
  const { credentialsFile } = await import("../fixtures/v0261/signin");
  const fresh = { accessToken: "sk-ant-oat01-renewed", refreshToken: "sk-ant-ort01-renewed", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] };
  // The exchange (`claude auth login` with the refresh token) waits until released; then Claude Code's files are read.
  let exchange!: () => void;
  const exchanging = new Promise<void>((resolve) => { exchange = resolve; });
  let inExchange = false;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (!container.startsWith("household-utility-")) return exec(container, command, stdin, timeoutMs, still, options);
    await exec(container, command, stdin, timeoutMs, still, options);
    const words = command.join(" ");
    if (words.startsWith("sh -c")) { inExchange = true; await exchanging; return { ok: true, output: "" }; }
    if (command[0] === "cat") return { ok: true, output: credentialsFile(fresh) };
    if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", orgId: "org-1" }) };
    return { ok: true, output: "" };
  };
  const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
  let stopped = false;
  try {
    await waitFor(() => inExchange, 10_000);
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(300);
    expect(stopped).toBe(false);
    exchange();
    await stopping;
    expect((await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).credentials("sub")).accessToken).toBe("sk-ant-oat01-renewed");
    expect(utilitySpecs(f).some((spec) => f.runtime.containers.has(spec.name))).toBe(false);
  } finally {
    exchange();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the next start's sweep removes a sign-in VM a stop left behind (this instance's label), and no other's", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  const first = await f.start();
  let labels: Record<string, string>;
  try {
    expect((await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" }))!.status).toBe(201);
    await waitFor(() => utilitySpecs(f).length === 1, 5000);
    labels = { ...utilitySpecs(f)[0]!.labels! };
  } finally {
    await first.stop();
  }
  // Left behind (the stop's deadline passed), and another Household's of the same kind.
  f.runtime.containers.set("household-utility-u-left", { state: "running", labels });
  f.runtime.containers.set("household-utility-u-other", { state: "running", labels: { "household.utility": "another-household" } });
  const second = await f.start();
  try {
    await waitFor(() => !f.runtime.containers.has("household-utility-u-left"), 5000);
    expect(f.runtime.containers.has("household-utility-u-other")).toBe(true);
  } finally {
    await second.stop();
  }
}, 60_000);

test("the renewal wait takes what is left of the one deadline: a slow close before it leaves it no time of its own", async () => {
  const f = await householdFixture();
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY");
  await dueRenewal(f);
  // The renewal's exchange never ends; a sign-in VM waits for its code.
  let inExchange = false;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (container.startsWith("household-utility-") && command.join(" ").startsWith("sh -c")) { inExchange = true; return new Promise(() => {}); }
    return exec(container, command, stdin, timeoutMs, still, options);
  };
  const daemon = await f.start({ stopLeaseWaitMs: 4000 });
  let stopped = false;
  try {
    await waitFor(() => inExchange, 10_000);
    expect((await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" }))!.status).toBe(201);
    await waitFor(() => utilitySpecs(f).some((spec) => spec.env!.HOUSEHOLD_UTILITY === "signin"), 5000);
    // Every removal from now on never ends: the sign-in VM's close at the stop's start uses up the whole deadline.
    const remove = f.runtime.removeContainerIf!.bind(f.runtime);
    f.runtime.removeContainerIf = async (each, expected, still) => { if (each.startsWith("household-utility-")) await new Promise<void>(() => {}); return remove(each, expected, still); };
    const started = Date.now();
    await daemon.stop();
    stopped = true;
    // About the deadline, never the deadline twice (close, then a fresh renewal wait).
    expect(Date.now() - started).toBeLessThan(4000 + 2500);
    expect(f.lines.filter((line) => line.includes(DEADLINE_WORDS)).length).toBe(1);
  } finally {
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);
