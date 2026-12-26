import { join } from "node:path";
import type { AgentEvent, DescribedHarness, Exec, HarnessDriver, HouseholdPlugin, PetContext, PluginContext, PluginLib, ScreenDialog } from "../../src/plugin-api";
import type { BundledPlugin } from "../../src/app/plugins";

/*
 * A harness plugin written only against the plugin API (`describe`, `activate`, `lib`), over a fake agent held in
 * memory: "Echo". Its driver talks to its bot's VM through the exec it is given only (`echo status`, `echo type`,
 * `echo enter`, …); the test's `EchoVm` plays that agent: what it shows, what was typed, what it answers. The contract
 * suite runs on it as on the built-in harnesses, and the host's and the daemon's tests turn it on and off.
 */

/** The fake agent in one bot's VM: its state, what was typed and submitted, and every command it was given. */
export class EchoVm {
  ready = true;
  busy = false;
  dialog: ScreenDialog | undefined;
  /** What sits in its input box now. */
  input = "";
  /** What it took as its person's messages, in order. */
  readonly submitted: string[] = [];
  /** Every command, in order, and whether its driver marked it as writing input. */
  readonly calls: { command: string[]; writes: boolean }[] = [];
  /** The account its model discovery answers for (a sign-in's), or none (an API key's). */
  account: string | undefined;
  /** The commands that fail (`ok: false`), by their action. */
  readonly failing = new Set<string>();
  /** Set when a key answered the dialog. */
  chosen: string | undefined;

  readonly exec: Exec = async (command, stdin, still, mark) => {
    if (still && !still()) return { ok: false, output: "", fenced: true };
    this.calls.push({ command, writes: mark?.writes === true });
    const [tool, action, arg] = command;
    if (tool !== "echo" || (action && this.failing.has(action))) return { ok: false, output: "" };
    switch (action) {
      case "status": return { ok: true, output: JSON.stringify({ ready: this.ready, busy: this.busy, dialog: this.dialog !== undefined, input: this.input }) };
      case "type": this.input += stdin ?? ""; return { ok: true, output: "" };
      case "enter":
        if (this.dialog) return { ok: true, output: "" };
        this.submitted.push(this.input); this.input = ""; this.busy = true;
        return { ok: true, output: "" };
      case "escape":
        if (this.busy) { this.busy = false; return { ok: true, output: "stopped" }; }
        return { ok: true, output: "idle" };
      case "screen": return { ok: true, output: this.dialog ? JSON.stringify(this.dialog) : "" };
      case "key":
        if (!this.dialog || !this.dialog.options.some((option) => option.key === arg)) return { ok: true, output: "no" };
        this.chosen = arg; this.dialog = undefined;
        return { ok: true, output: "taken" };
      case "models": return { ok: true, output: JSON.stringify({ account: this.account ?? null, models: [{ id: "echo-1", label: "Echo 1" }, { id: "echo-2", label: "Echo 2" }] }) };
      default: return { ok: false, output: "" };
    }
  };

  /** The commands its driver marked as writing input. */
  writes(): string[][] { return this.calls.filter((call) => call.writes).map((call) => call.command); }
}

/** What the fixture's driver does beyond the contract, as a test sets it (its environment, a throw in its code). */
export interface EchoBehaviour {
  /** Variables its `env` adds in every context, the probe's at its activation too (a test's reserved or credential name, say). */
  extraEnv?: Record<string, string>;
  /** Variables its `env` adds only at a launch (a context with instructions), never in the probe's at its activation. */
  launchEnv?: Record<string, string>;
  /** Its `env` throws. */
  envThrows?: boolean;
  /** What its `translate` saw. */
  translated?: unknown[];
  /** Told each exec handle its `isReady` is given (a test keeps one past the plugin's end). */
  onExec?: (exec: Exec) => void;
  /** What it describes, changed (a test's broken declaration). */
  describe?: (described: DescribedHarness) => unknown;
  /** Its driver, changed (a test's broken contribution). */
  driver?: (driver: HarnessDriver) => unknown;
}

const status = async (exec: Exec): Promise<{ ready: boolean; busy: boolean; dialog: boolean; input: string } | undefined> => {
  const result = await exec(["echo", "status"]);
  if (!result.ok) return undefined;
  try {
    const parsed = JSON.parse(result.output) as unknown;
    return parsed && typeof parsed === "object" ? parsed as { ready: boolean; busy: boolean; dialog: boolean; input: string } : undefined;
  } catch { return undefined; }
};

/** The Echo harness as `describe` gives it. */
export function echoDescribed(lib: PluginLib): DescribedHarness {
  void lib;
  return {
    name: "echo-harness",
    label: "Echo",
    description: "A test harness that answers what it is told.",
    setup: [{ provider: "echo", label: "Echo", description: "Your bots run Echo, on an Echo key.", keys: [{ id: "echo-key", label: "Echo key", description: "A key from Echo's console.", name: "echo", steps: ["Open [Echo's console](https://console.echo-fixture.net/keys) and make a key.", "Paste it here."], field: "Echo key", placeholder: "echo-k-…", prefix: "echo-k-", wrong: "That is not an Echo key: it starts with echo-k-." }] }],
    home: "/home/agent",
    attach: ["echo", "attach"],
    terminalSnapshot: ["echo", "snapshot"],
    models: ["echo-1", "echo-2"],
    defaultModel: "echo-1",
    acceptsModel: (id: string) => /^echo-\d+$/.test(id),
    acceptsReasoningEffort: (model: string, effort: string) => model === "echo-2" && ["low", "high"].includes(effort),
    modes: { options: [{ id: "ask", label: "Ask first" }, { id: "free", label: "Free" }], default: "ask", aliases: { careful: "ask" } },
    settings: [
      { key: "voice", label: "Voice", description: "How it answers.", options: [{ id: "plain", label: "Plain" }, { id: "loud", label: "Loud" }], defaultLabel: "plain" },
      { key: "connectors", label: "Account connectors", checkbox: true, petOnly: true, needsAccountConnectors: true, options: [{ id: "true", label: "Enabled" }, { id: "false", label: "Disabled" }], defaultLabel: "disabled" },
    ],
    keys: [{ provider: "echo", kind: "API key", match: { prefix: "echo-k-", minLength: 12 }, env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder" }, wire: [{ target: "api.echo-fixture.net", header: "authorization", prefix: "Bearer " }] }],
    credentialHeaders: [{ target: "api.echo-fixture.net", headers: ["authorization", "x-api-key"] }, { target: "connectors.echo-fixture.net", headers: ["authorization"] }],
    expectedMisses: [{ status: 404, method: "GET", host: "api.echo-fixture.net", path: "/v1/settings" }],
    dialogWaitMs: 300_000,
  };
}

/** The Echo harness's driver over its bot's VM (`exec` only), as `activate` gives it. */
export function echoDriver(behaviour: EchoBehaviour = {}): HarnessDriver {
  return {
    name: "echo-harness",
    env(context: PetContext) {
      if (behaviour.envThrows) throw new Error("echo could not make its environment");
      return {
        NODE_EXTRA_CA_CERTS: context.caCertPath,
        HOUSEHOLD_EVENTS_URL: context.eventsUrl,
        HOUSEHOLD_MCP_URL: context.mcpUrl,
        HOUSEHOLD_INSTRUCTIONS: context.instructions,
        HOUSEHOLD_MODEL: context.model,
        ECHO_MODE: context.mode ?? "ask",
        ...(context.reasoningEffort ? { ECHO_EFFORT: context.reasoningEffort } : {}),
        ...(context.settings?.voice ? { ECHO_VOICE: context.settings.voice } : {}),
        ...(context.home ? { HOME: context.home } : {}),
        ...behaviour.extraEnv,
        ...(context.instructions ? behaviour.launchEnv : {}),
      };
    },
    async isReady(exec) {
      behaviour.onExec?.(exec);
      const state = await status(exec);
      return { ready: state?.ready === true && !state.dialog && state.input === "" };
    },
    async isIdle(exec) {
      const state = await status(exec);
      return state?.ready === true && !state.busy && !state.dialog;
    },
    translate(payload): AgentEvent[] {
      behaviour.translated?.push(payload);
      const given = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
      if (given.type === "said" && typeof given.text === "string") return [{ kind: "turn-finished", text: given.text }];
      if (given.type === "started") return [{ kind: "session-started" }];
      return [];
    },
    async send(exec, text, canSubmit) {
      if (!canSubmit()) return { status: "refused", reason: "a dialog is open" };
      const state = await status(exec);
      if (!state) return { status: "refused", reason: "Echo's screen cannot be read" };
      if (state.dialog) return { status: "refused", reason: "a dialog is on screen", blockedBy: "dialog" };
      if (state.input !== "") return { status: "refused", reason: "the input box is not empty" };
      const typed = await exec(["echo", "type"], text, undefined, { writes: true });
      if (!typed.ok) return { status: typed.fenced ? "refused" : "stuck", reason: "the text could not be typed" };
      const after = await status(exec);
      if (!canSubmit() || !after || after.dialog) return { status: "stuck", reason: "a dialog opened while the text was typed" };
      const entered = await exec(["echo", "enter"], undefined, undefined, { writes: true });
      return entered.ok ? { status: "sent" } : { status: "stuck", reason: "Enter could not be pressed" };
    },
    async interrupt(exec, still) {
      if (still && !still()) return { status: "fenced" };
      const state = await status(exec);
      if (!state?.busy) return { status: "idle" };
      const result = await exec(["echo", "escape"], undefined, still, { writes: true });
      if (result.fenced) return { status: "fenced" };
      return { status: result.ok && result.output === "stopped" ? "stopped" : "failed" };
    },
    async dialogVisible(exec) {
      const state = await status(exec);
      return state === undefined ? undefined : state.dialog;
    },
    screenDialog: {
      async read(exec) {
        const result = await exec(["echo", "screen"]);
        if (!result.ok || !result.output) return undefined;
        try { return JSON.parse(result.output) as ScreenDialog; } catch { return undefined; }
      },
      async choose(exec, dialog, key, still) {
        const now = await exec(["echo", "screen"]);
        if (!now.ok || !now.output) return "gone";
        if (now.output !== JSON.stringify(dialog)) return "not-pressed";
        const pressed = await exec(["echo", "key", key], undefined, still, { writes: true });
        if (pressed.fenced) return "fenced";
        return pressed.ok && pressed.output === "taken" ? "taken" : "not-taken";
      },
    },
    async listModels(exec, key) {
      const result = await exec(["echo", "models"]);
      const parsed = result.ok ? JSON.parse(result.output) as { account: string | null; models: { id: string; label: string }[] } : undefined;
      if (!parsed || key.provider !== "echo" || (parsed.account ?? undefined) !== key.account) throw new Error("Echo's model discovery is unavailable for this account");
      return parsed.models;
    },
  };
}

/** The Echo plugin module: `describe` and `activate`, its driver acting as `behaviour` says. */
export function echoPlugin(behaviour: EchoBehaviour = {}): HouseholdPlugin {
  return {
    describe: (lib: PluginLib) => ({ harnesses: [behaviour.describe ? behaviour.describe(echoDescribed(lib)) as DescribedHarness : echoDescribed(lib)] }),
    activate: (_ctx: PluginContext) => ({ harnesses: [behaviour.driver ? behaviour.driver(echoDriver(behaviour)) as HarnessDriver : echoDriver(behaviour)] }),
  };
}

/** Every variable the Echo driver sets (its manifest's `envNames`). */
export const ECHO_ENV_NAMES = ["NODE_EXTRA_CA_CERTS", "HOUSEHOLD_EVENTS_URL", "HOUSEHOLD_MCP_URL", "HOUSEHOLD_INSTRUCTIONS", "HOUSEHOLD_MODEL", "ECHO_MODE", "ECHO_EFFORT", "ECHO_VOICE", "HOME"];

/** The Echo plugin's manifest (package.json's value), bundled: id `echo`, its harness `echo-harness`. */
export const ECHO_MANIFEST = {
  name: "household-plugin-echo", version: "1.0.0", type: "module", private: true,
  household: {
    id: "echo", label: "Echo", description: "Bots run Echo in their VMs.", defaultEnabled: true,
    entry: { daemon: "./daemon.ts" }, grants: ["harness"],
    provides: { harnesses: [{
      name: "echo-harness", providers: ["echo", "anthropic"], wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], image: { context: "./image" }, reservedEnv: ["ECHO_"],
      accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] },
      envNames: ECHO_ENV_NAMES, files: { skills: ".echo/skills", workspaceSkills: ".echo/skills", instructions: "ECHO.md", session: ".echo-session" },
    }] },
  },
};

/**
 * Echo as the harness a credential source's sign-ins reach (`CredentialSource.harness`): plugin `claude-code`, its
 * harness named `claude-code-tmux` (as the Claude Code plugin's is), running on Household's Claude sign-ins too, the
 * account in its placeholders, its connectors' host joined only for a bot that turns them on. For a host whose core
 * harnesses lack `claude-code-tmux` (P6.6's).
 */
export const SIGNIN_ECHO_MANIFEST = {
  ...ECHO_MANIFEST, name: "household-plugin-claude-code",
  household: { ...ECHO_MANIFEST.household, id: "claude-code", provides: { harnesses: [{ ...ECHO_MANIFEST.household.provides.harnesses[0]!, name: "claude-code-tmux" }] } },
};
export const signinEcho = (behaviour: EchoBehaviour = {}): EchoBehaviour => ({
  ...behaviour,
  describe: (described) => {
    const signin: DescribedHarness = {
      ...described, name: "claude-code-tmux",
      accepts: [{
        source: "claude-signin", kind: "sign-in", withoutToken: "empty", accountConnectors: true,
        env: (account: string) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: `echo-household-signin-${account}` }),
        wire: [{ target: "api.echo-fixture.net", header: "authorization", prefix: "Bearer " }],
        connectorWire: [{ target: "connectors.echo-fixture.net", header: "authorization", prefix: "Bearer " }],
      }],
    };
    return behaviour.describe ? behaviour.describe(signin) : signin;
  },
  driver: (driver) => { const named = { ...driver, name: "claude-code-tmux" }; return behaviour.driver ? behaviour.driver(named) : named; },
});
/** That plugin as Household would ship it. */
export const signinEchoBundled = (behaviour: EchoBehaviour = {}): BundledPlugin => echoBundled(signinEcho(behaviour), SIGNIN_ECHO_MANIFEST);

/** The Echo plugin as Household ships its own: its manifest, its module, its folder (its image's context). */
export function echoBundled(behaviour: EchoBehaviour = {}, manifest: unknown = ECHO_MANIFEST): BundledPlugin {
  return { manifest, load: async () => echoPlugin(behaviour), folder: () => join(import.meta.dir, "..", "fixtures", "echo-harness") };
}
