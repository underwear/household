import { expect, test } from "bun:test";
import type { AgentAdapter, Exec, ExecResult, ModelsKey, PetContext } from "../../src/core/agent";
import { eventsOf } from "../../src/core/harness-contract";
import { CORE_LAUNCH_NAMES, harnessEnvProblem } from "../../src/core/harness-env";

/*
 * The harness contract suite (p6-design.md §2.3), run on every harness alike: the built-in ones and a plugin's, each
 * over a fake of its agent (a screen, a bridge) that knows which commands change it. P6.5a's rows: readiness, sending
 * (refused while a dialog shows, `stuck` and never submitted once one opens mid-send), stopping (never a key after its
 * guard refuses), `translate` tolerant of junk, an environment free of what a harness may not set, model discovery
 * refusing another account's key. The failure rows (a fence or a freeze at each exec index, unmarked writers) are P6.5b's.
 */

/** A fake of one bot's agent, as the suite drives it. */
export interface FakeAgent {
  exec: Exec;
  /** Waiting for input, its input empty, no dialog. */
  ready(): void;
  /** At work on a turn. */
  busy(): void;
  /** A dialog on its screen (or held by its bridge). */
  dialog(): void;
  /** Everything it took as its person's messages, in order. */
  submitted(): string[];
  /** Whether `command` changes what it shows or holds (types, presses, submits, stops). */
  isWriter(command: string[]): boolean;
  /** Every command it was given, in order. */
  calls(): string[][];
}

/** One harness as the suite runs it: its adapter, a fresh fake of its agent, what it may do beyond the minimum. */
export interface HarnessKit {
  agent: () => AgentAdapter | Promise<AgentAdapter>;
  fake(): FakeAgent;
  /** It types first and submits after (a screen): a dialog opening between the two leaves the message `stuck`. */
  typesThenSubmits: boolean;
  /** Its model discovery: a key its fake answers for, one of another account, and the fake set up to answer. */
  models?: { own: ModelsKey; other: ModelsKey; answering(fake: FakeAgent): void };
  /** Payloads it takes that the suite should see make events (each at least one). */
  payloads?: unknown[];
}

/** Junk a bot may post to its events endpoint: none of it may make a harness throw or give a malformed event. */
const JUNK: unknown[] = [null, undefined, 0, 1, "", "x", true, [], [1, 2], {}, { kind: "turn-finished" }, { hook_event_name: 5 }, { hook_event_name: "Stop", last_assistant_message: { nested: true } },
  { method: 42 }, { method: "item/completed", params: "x" }, { type: "said", text: {} }, JSON.parse('{"__proto__": {"polluted": true}}'), { a: { b: { c: { d: { e: {} } } } } }];

const yes = () => true;

const contexts = (agent: AgentAdapter): PetContext[] => {
  const base: PetContext = { caCertPath: "/etc/household/ca.pem", eventsUrl: "http://10.0.0.1:7342/events", mcpUrl: "http://10.0.0.1:7342/mcp", instructions: "You are a bot.", model: agent.defaultModel };
  const settings = Object.fromEntries((agent.settings ?? []).map((setting) => [setting.key, setting.options.at(-1)!.id]));
  // A reasoning effort its default model takes (or one any would name), as a pet sets it.
  const reasoningEffort = agent.modelOptions?.(agent.defaultModel).supportedReasoningEfforts?.at(-1)?.reasoningEffort ?? "high";
  return [
    base,
    { ...base, reasoningEffort },
    { ...base, settings, ...(agent.modes ? { mode: agent.modes.options.at(-1)!.id } : {}) },
    { ...base, home: "/home/agent/.sideworkers/w", workspace: "/home/agent/work/repo", settings },
    { ...base, scout: true, home: agent.home, workspace: "/work", additionalDirectories: ["/volumes/notes"] },
    ...(agent.modes?.options ?? []).map((option) => ({ ...base, mode: option.id })),
  ];
};

/** Every placeholder variable `agent` declares (its key kinds' and source uses'): core sets them, the harness never does. */
const keyNames = (agent: AgentAdapter) => new Set([...agent.keys.flatMap((kind) => Object.keys(kind.env)), ...(agent.accepts ?? []).flatMap((use) => Object.keys(use.env("acct-probe")))]);

export function harnessContract(name: string, kit: HarnessKit): void {
  test(`${name}: ready when its agent waits for input; not ready when what it reads fails`, async () => {
    const agent = await kit.agent();
    const fake = kit.fake();
    fake.ready();
    expect((await agent.isReady(fake.exec)).ready).toBe(true);
    const failing: Exec = async () => ({ ok: false, output: "" });
    expect((await agent.isReady(failing)).ready).toBe(false);
    const garbled: Exec = async () => ({ ok: true, output: "\u0000{not what it shows" });
    expect((await agent.isReady(garbled)).ready).toBe(false);
  });

  test(`${name}: a message is typed and submitted once while it waits for input`, async () => {
    const agent = await kit.agent();
    const fake = kit.fake();
    fake.ready();
    expect(await agent.send(fake.exec, "hello there", yes)).toEqual({ status: "sent" });
    expect(fake.submitted()).toEqual(["hello there"]);
  });

  test(`${name}: refused, nothing typed, while a dialog shows or its caller says no`, async () => {
    const agent = await kit.agent();
    const fake = kit.fake();
    fake.dialog();
    expect((await agent.send(fake.exec, "x", yes)).status).toBe("refused");
    expect(fake.calls().filter((command) => fake.isWriter(command))).toEqual([]);
    const other = kit.fake();
    other.ready();
    expect((await agent.send(other.exec, "x", () => false)).status).toBe("refused");
    expect(other.calls().filter((command) => other.isWriter(command))).toEqual([]);
    expect(other.submitted()).toEqual([]);
  });

  if (kit.typesThenSubmits) {
    test(`${name}: a dialog that opens once the text is typed leaves the message stuck, never submitted (it is never typed again)`, async () => {
      const agent = await kit.agent();
      const fake = kit.fake();
      fake.ready();
      const typed = () => fake.calls().some((command) => fake.isWriter(command));
      const result = await agent.send(fake.exec, "x", () => !typed());
      expect(result.status).toBe("stuck");
      expect(fake.submitted()).toEqual([]);
    });
  }

  test(`${name}: a stop never presses a key once its guard refuses`, async () => {
    const agent = await kit.agent();
    if (!agent.interrupt) return;
    const fake = kit.fake();
    fake.busy();
    expect(await agent.interrupt(fake.exec, () => false)).toEqual({ status: "fenced" });
    expect(fake.calls().filter((command) => fake.isWriter(command))).toEqual([]);
    // Held while the runtime readies its first key (the guard asked right before it spawns it): nothing goes.
    const held = kit.fake();
    held.busy();
    let readying = false;
    const runtime: Exec = async (command, stdin, guard, mark): Promise<ExecResult> => {
      if (held.isWriter(command)) { readying = true; if (guard && !guard()) return { ok: false, output: "", fenced: true }; }
      return held.exec(command, stdin, guard, mark);
    };
    expect(await agent.interrupt(runtime, () => !readying)).toEqual({ status: "fenced" });
    expect(held.calls().filter((command) => held.isWriter(command))).toEqual([]);
    // A stop of one at work does stop it.
    const working = kit.fake();
    working.busy();
    expect((await agent.interrupt(working.exec, yes)).status).toBe("stopped");
  });

  test(`${name}: what a bot posts is translated without a throw, every event as the contract has it`, async () => {
    const agent = await kit.agent();
    for (const payload of [...JUNK, ...(kit.payloads ?? [])]) {
      const events = agent.translate(payload);
      expect(Array.isArray(events)).toBe(true);
      expect(eventsOf(events)).toEqual(events);
    }
    for (const payload of kit.payloads ?? []) expect(agent.translate(payload).length).toBeGreaterThan(0);
  });

  test(`${name}: its environment sets nothing a harness may not (a proxy, core's names, a key's placeholder, a credential or endpoint)`, async () => {
    const agent = await kit.agent();
    const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: keyNames(agent) };
    for (const context of contexts(agent)) expect({ context, problem: harnessEnvProblem(agent.env(context), rules) }).toEqual({ context, problem: undefined });
  });

  if (kit.models) {
    const models = kit.models;
    test(`${name}: its model discovery answers for its own key's account and refuses another's`, async () => {
      const agent = await kit.agent();
      expect(agent.listModels).toBeDefined();
      const fake = kit.fake();
      models.answering(fake);
      expect((await agent.listModels!(fake.exec, models.own)).length).toBeGreaterThan(0);
      await expect(agent.listModels!(fake.exec, models.other)).rejects.toThrow();
    });
  }
}
