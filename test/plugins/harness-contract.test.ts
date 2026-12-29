import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeCodeBundled } from "./claude-code-kit";
import { screenDialogOf } from "../../src/plugins/claude-code/screen-dialog";
import { codexBundled } from "./codex-kit";
import { knownAgents, knownCredentialSources } from "../../src/app/agents";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { AgentAdapter, Exec } from "../../src/core/agent";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { expect, test } from "bun:test";
import { echoBundled, EchoVm, type EchoBehaviour } from "./fixture-harness";
import { harnessContract, unmarkedWriters, type FakeAgent } from "./harness-contract";

/*
 * The harness contract suite (./harness-contract.ts) on Claude Code and Codex (their bundled plugins, through the plugin host)
 * and the fixture plugin harness Echo.
 */

// ---- Claude Code: a fake tmux pane ------------------------------------------------------------------------------

const READY = ` ▐▛███▜▌   Claude Code v2.1.296
──────────────────────────────
❯
──────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`;
const screen = (name: string) => readFileSync(join(import.meta.dir, "..", "agent-adapters", "screens", `${name}.txt`), "utf8");

function claudePane(): FakeAgent & { permission: () => void } {
  let shown = READY, buffer = "", pasted = false;
  const calls: string[][] = [], submitted: string[] = [];
  const busy = screen("busy-queued"), asking = screen("perm");
  const exec: Exec = async (command, stdin) => {
    calls.push(command);
    if (command.includes("load-buffer")) buffer = stdin ?? "";
    if (command.includes("paste-buffer")) pasted = true;
    if (command.includes("send-keys") && command.includes("Enter") && pasted) { submitted.push(buffer); pasted = false; buffer = ""; shown = busy; }
    if (command.includes("send-keys") && command.includes("Escape") && shown === busy) shown = READY;
    // A numbered key typed on its permission dialog answers it: the input box is back.
    if (command.includes("send-keys") && command.includes("-l") && shown === asking) shown = READY;
    const output = command.includes("capture-pane") ? (pasted && shown === READY ? READY.replace("❯\n", `❯ ${buffer.replace(/\n/g, "\n  ")}\n`) : shown) : command.includes("display-message") ? "0" : "";
    return { ok: true, output };
  };
  return {
    exec, calls: () => calls, submitted: () => submitted,
    ready: () => { shown = READY; }, busy: () => { shown = busy; }, dialog: () => { shown = screen("ask"); }, permission: () => { shown = asking; },
    isWriter: (command) => command.includes("paste-buffer") || command.includes("send-keys"),
  };
}

// ---- Codex: a fake control bridge -------------------------------------------------------------------------------

function codexBridge(): FakeAgent & { account?: string } {
  const state = { ready: true, busy: false, dialog: false };
  const calls: string[][] = [], submitted: string[] = [];
  const fake: FakeAgent & { account?: string } = {
    exec: async (command, stdin) => {
      calls.push(command);
      const action = command.at(-1);
      if (action === "status") return { ok: true, output: JSON.stringify(state) };
      if (action === "send") {
        if (!state.ready || state.dialog) return { ok: true, output: JSON.stringify({ sent: false }) };
        submitted.push((JSON.parse(stdin ?? "{}") as { text: string }).text); state.busy = true;
        return { ok: true, output: JSON.stringify({ sent: true }) };
      }
      if (action === "interrupt") { const was = state.busy; state.busy = false; return { ok: true, output: JSON.stringify({ status: was ? "stopped" : "idle" }) }; }
      if (action === "models") return { ok: true, output: JSON.stringify({ authType: fake.account ? "chatgpt" : "apiKey", accountId: fake.account ?? null, models: [{ id: "gpt-6.1-terra", label: "Terra" }] }) };
      return { ok: false, output: "" };
    },
    calls: () => calls, submitted: () => submitted,
    ready: () => { Object.assign(state, { ready: true, busy: false, dialog: false }); },
    busy: () => { Object.assign(state, { ready: true, busy: true, dialog: false }); },
    dialog: () => { Object.assign(state, { ready: true, busy: true, dialog: true }); },
    isWriter: (command) => ["send", "interrupt"].includes(command.at(-1) ?? ""),
  };
  return fake;
}

// ---- Echo: the fixture plugin's harness, through the plugin host ---------------------------------------------

function echoAgent(vm: EchoVm): FakeAgent {
  return {
    exec: vm.exec, calls: () => vm.calls.map((call) => call.command), submitted: () => vm.submitted,
    ready: () => { vm.ready = true; vm.busy = false; vm.dialog = undefined; vm.input = ""; },
    busy: () => { vm.ready = true; vm.busy = true; },
    dialog: () => { vm.dialog = { question: "Go on?", options: [{ key: "1", label: "Yes" }] }; },
    isWriter: (command) => ["type", "enter", "escape", "key"].includes(command[1] ?? ""),
  };
}

/** The Echo harness as core runs it: the fixture plugin turned on in a plugin host, its composed adapter. */
async function echoHarness(behaviour: EchoBehaviour = {}): Promise<AgentAdapter> {
  return (await echoHost(behaviour)).agent;
}

/** The fixture plugin turned on in a plugin host: its harness's composed adapter, and the host (to turn it off). */
async function echoHost(behaviour: EchoBehaviour = {}): Promise<{ agent: AgentAdapter; host: PluginHost }> {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled: [echoBundled(behaviour)], legacy: LEGACY_GRANTS, records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (value) => value,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], harnesses: knownAgents().keys() }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    harnessSources: () => new Map(knownCredentialSources().map((source) => [source.id, source])),
  });
  host.discover();
  await host.prepare({});
  host.parsed();
  await host.activateAll();
  return { agent: host.harnessAdapters().get("echo-harness")!, host };
}

/** Household's bundled harness plugin `id` turned on in a plugin host: its harness's composed adapter, and the host (to turn it off). */
async function bundledHost(bundled: BundledPlugin, harness: string): Promise<{ agent: AgentAdapter; host: PluginHost }> {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled: [bundled], legacy: LEGACY_GRANTS, records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (value) => value,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], harnesses: knownAgents().keys() }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    harnessSources: () => new Map(knownCredentialSources().map((source) => [source.id, source])),
  });
  host.discover();
  await host.prepare({});
  host.parsed();
  await host.activateAll();
  const agent = host.harnessAdapters().get(harness);
  if (!agent) throw new Error(`${harness} did not come on: ${JSON.stringify(host.list())}`);
  return { agent, host };
}
/** The bundled Claude Code plugin turned on in a plugin host. */
const claudeHost = () => bundledHost(claudeCodeBundled(), "claude-code-tmux");
/** The bundled Codex plugin turned on in a plugin host. */
const codexHost = () => bundledHost(codexBundled(), "codex-app-server");

/** An Echo screen with a dialog it answers from the chat. */
const echoDialog = (fake: FakeAgent) => { const vm = (fake as FakeAgent & { vm: EchoVm }).vm; vm.dialog = { question: "Go on?", options: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }] }; return vm.dialog; };

/** A Claude Code pane showing its permission dialog (answered from the chat by a numbered key): that dialog as core reads it. */
const claudeDialog = (fake: FakeAgent) => { (fake as ReturnType<typeof claudePane>).permission(); return screenDialogOf(screen("perm").replace(/\x1b\[[0-9;]*m/g, ""))!; };

harnessContract("Claude Code", {
  agent: async () => (await claudeHost()).agent, fake: claudePane, typesThenSubmits: true,
  payloads: [{ hook_event_name: "Stop", last_assistant_message: "done", session_id: "s" }, { hook_event_name: "SessionStart", source: "startup", model: "opus" }],
  decided: true, choosing: claudeDialog,
  ending: async () => { const { agent, host } = await claudeHost(); return { agent, end: () => host.reconcile({ "claude-code": { enabled: false } }) }; },
});

harnessContract("Codex", {
  agent: async () => (await codexHost()).agent, fake: codexBridge, typesThenSubmits: false,
  models: { own: { provider: "openai", kind: "subscription", account: "acct-1" }, other: { provider: "openai", kind: "subscription", account: "acct-2" }, answering: (fake) => { (fake as ReturnType<typeof codexBridge>).account = "acct-1"; } },
  payloads: [{ method: "household/failed", params: {} }],
  decided: true,
  ending: async () => { const { agent, host } = await codexHost(); return { agent, end: () => host.reconcile({ codex: { enabled: false } }) }; },
});

harnessContract("Echo (a plugin's harness)", {
  agent: echoHarness, fake: () => { const vm = new EchoVm(); return Object.assign(echoAgent(vm), { vm }); }, typesThenSubmits: true,
  models: { own: { provider: "echo", kind: "sign-in", account: "acct-1" }, other: { provider: "echo", kind: "sign-in", account: "acct-2" }, answering: (fake) => { (fake as FakeAgent & { vm: EchoVm }).vm.account = "acct-1"; } },
  payloads: [{ type: "said", text: "hi" }, { type: "started" }],
  decided: true, choosing: echoDialog,
  ending: async () => { const { agent, host } = await echoHost(); return { agent, end: () => host.reconcile({ echo: { enabled: false } }) }; },
});

test("the suite finds a harness that writes without marking it: an Echo whose send marks nothing", async () => {
  const unmarking = await echoHarness({ driver: (driver) => ({ ...driver, send: (exec: Exec, text: string, canSubmit: () => boolean) => driver.send((command, stdin, still) => exec(command, stdin, still), text, canSubmit) }) });
  const fake = () => { const vm = new EchoVm(); return Object.assign(echoAgent(vm), { vm }); };
  expect(await unmarkedWriters(unmarking, fake)).toEqual([["echo", "type"], ["echo", "enter"]]);
  expect(await unmarkedWriters(await echoHarness(), fake, echoDialog)).toEqual([]);
});
