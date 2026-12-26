import { expect, test } from "bun:test";
import { sendOutcome, sendRecord, type AgentAdapter, type Exec, type ExecResult, type ModelsKey, type PetContext, type ScreenDialog } from "../../src/core/agent";
import { eventsOf } from "../../src/core/harness-contract";
import { CORE_LAUNCH_NAMES, harnessEnvProblem } from "../../src/core/harness-env";

/*
 * The harness contract suite (p6-design.md §2.3), run on every harness alike: the built-in ones and a plugin's, each
 * over a fake of its agent (a screen, a bridge) that knows which commands change it. P6.5a's rows: readiness, sending
 * (refused while a dialog shows, `stuck` and never submitted once one opens mid-send), stopping (never a key after its
 * guard refuses), `translate` tolerant of junk, an environment free of what a harness may not set, model discovery
 * refusing another account's key. P6.5b's failure rows (§2.8, N1): a fence or a backup's freeze at each command of a send,
 * a stop and a dialog's answer (and, for a plugin's harness, its activation ending there): before anything that writes
 * was spawned, refused (`fenced`) with nothing typed; once something was, never refused, never typed twice, `sent` only
 * when its agent took it; and every command that changes what its agent shows or holds marked as writing.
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
  /** Core decides what came of its sends, stops and answers from their commands (a plugin's harness, p6-design.md §2.8). */
  decided?: true;
  /** Puts a dialog it answers from the chat on the fake's screen (`screenDialog`), and gives it. */
  choosing?: (fake: FakeAgent) => ScreenDialog;
  /** A plugin's harness: a fresh adapter of it, and how to end its activation (its plugin turned off). */
  ending?: () => Promise<{ agent: AgentAdapter; end(): Promise<unknown> }>;
}

/** How a command is refused or cut short: fenced before it runs, frozen before it runs (a backup), or run across a freeze. */
const FAULTS = ["fenced", "frozen", "across"] as const;
type Fault = (typeof FAULTS)[number];

/** `exec` with its `at`th command (from 0) met by `fault` (`before`: run first, as a plugin's end would come). */
function faulty(exec: Exec, at: number, fault: Fault | "before", before?: () => void): Exec {
  let index = 0;
  return async (command, stdin, still, mark) => {
    const mine = index++ === at;
    if (mine && fault === "before") { before?.(); return exec(command, stdin, still, mark); }
    if (!mine) return exec(command, stdin, still, mark);
    if (fault === "fenced") return { ok: false, output: "", fenced: true };
    if (fault === "frozen") return { ok: false, output: "", frozen: true, unrun: true };
    await exec(command, stdin, still, mark);
    return { ok: false, output: "", frozen: true };
  };
}

/** The commands a fake was given that change what its agent shows or holds, and that the driver did not mark as writing. */
export async function unmarkedWriters(agent: AgentAdapter, fake: () => FakeAgent, choosing?: (fake: FakeAgent) => ScreenDialog): Promise<string[][]> {
  const unmarked: string[][] = [];
  const watched = (each: FakeAgent): Exec => async (command, stdin, still, mark) => {
    if (each.isWriter(command) && mark?.writes !== true) unmarked.push(command);
    return each.exec(command, stdin, still, mark);
  };
  const sending = fake();
  sending.ready();
  await agent.send(watched(sending), "hello there", () => true);
  if (agent.interrupt) {
    const stopping = fake();
    stopping.busy();
    await agent.interrupt(watched(stopping), () => true);
  }
  if (choosing && agent.screenDialog) {
    const answering = fake();
    const dialog = choosing(answering);
    await agent.screenDialog.choose(watched(answering), dialog, dialog.options[0]!.key, () => true);
  }
  return unmarked;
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

  test(`${name}: every command that changes what its agent shows or holds is marked as writing input`, async () => {
    expect(await unmarkedWriters(await kit.agent(), kit.fake, kit.choosing)).toEqual([]);
  });

  test(`${name}: a fence or a freeze at each command of a send: refused with nothing typed before anything that writes; after, never refused, never typed twice, sent only when taken`, async () => {
    const agent = await kit.agent();
    const probe = kit.fake();
    probe.ready();
    await agent.send(probe.exec, "hello there", yes);
    const count = probe.calls().length;
    expect(count).toBeGreaterThan(0);
    for (let at = 0; at < count; at++) for (const fault of FAULTS) {
      const fake = kit.fake();
      fake.ready();
      // As delivery sends: the commands recorded, its outcome decided from them (P-6).
      const record = sendRecord(faulty(fake.exec, at, fault));
      const result = sendOutcome(await agent.send(record.exec, "hello there", yes), record);
      const written = fake.calls().filter((command) => fake.isWriter(command)).length > 0;
      const row = { at, fault, written, status: result.status };
      expect(row).toEqual({ ...row, status: written ? (result.status === "sent" ? "sent" : "stuck") : "refused" });
      if (result.status === "sent") expect(fake.submitted()).toEqual(["hello there"]);
      if (result.status !== "refused") continue;
      // Kept and tried again: typed once.
      expect(await agent.send(fake.exec, "hello there", yes)).toEqual({ status: "sent" });
      expect(fake.submitted()).toEqual(["hello there"]);
    }
  }, 60_000);

  test(`${name}: a fence or a freeze at each command of a stop: fenced only while no key went${kit.decided ? ", and fenced whenever none did" : ""}`, async () => {
    const agent = await kit.agent();
    if (!agent.interrupt) return;
    const probe = kit.fake();
    probe.busy();
    await agent.interrupt(probe.exec, yes);
    const count = probe.calls().length;
    expect(count).toBeGreaterThan(0);
    for (let at = 0; at < count; at++) for (const fault of FAULTS) {
      const fake = kit.fake();
      fake.busy();
      const result = await agent.interrupt(faulty(fake.exec, at, fault), yes);
      const pressed = fake.calls().filter((command) => fake.isWriter(command)).length > 0;
      const row = { at, fault, pressed, status: result.status };
      if (pressed) expect(row.status).not.toBe("fenced");
      else if (kit.decided) expect(row).toEqual({ ...row, status: "fenced" });
    }
  }, 60_000);

  if (kit.choosing) {
    const choosing = kit.choosing;
    test(`${name}: a fence or a freeze at each command of a dialog's answer: fenced while no key went; never once one did`, async () => {
      const agent = await kit.agent();
      expect(agent.screenDialog).toBeDefined();
      const probe = kit.fake();
      const shown = choosing(probe);
      expect(await agent.screenDialog!.choose(probe.exec, shown, shown.options[0]!.key, yes)).toBe("taken");
      const count = probe.calls().length;
      expect(count).toBeGreaterThan(0);
      for (let at = 0; at < count; at++) for (const fault of FAULTS) {
        const fake = kit.fake();
        const dialog = choosing(fake);
        const result = await agent.screenDialog!.choose(faulty(fake.exec, at, fault), dialog, dialog.options[0]!.key, yes).catch(() => "unknown" as const);
        const pressed = fake.calls().filter((command) => fake.isWriter(command)).length > 0;
        const row = { at, fault, pressed, result };
        if (pressed) expect(row.result).not.toBe("fenced");
        else if (kit.decided) expect(row).toEqual({ ...row, result: "fenced" });
      }
    }, 60_000);
  }

  if (kit.ending) {
    const ending = kit.ending;
    test(`${name}: its plugin turned off at each command of a send: refused with nothing typed before anything that writes went; stuck after, never typed again`, async () => {
      const probe = kit.fake();
      probe.ready();
      const first = await ending();
      await first.agent.send(probe.exec, "hello there", yes);
      await first.end();
      const count = probe.calls().length;
      expect(count).toBeGreaterThan(0);
      for (let at = 0; at < count; at++) {
        const { agent, end } = await ending();
        const fake = kit.fake();
        fake.ready();
        let off: Promise<unknown> | undefined;
        // Turned off right before the command is handed to the runtime: its guard (asked as it spawns) refuses it.
        const record = sendRecord(faulty(fake.exec, at, "before", () => { off = end(); }));
        const result = sendOutcome(await agent.send(record.exec, "hello there", yes), record);
        await off;
        const written = fake.calls().filter((command) => fake.isWriter(command)).length > 0;
        const row = { at, written, status: result.status };
        expect(row).toEqual({ ...row, status: written ? "stuck" : "refused" });
        expect(fake.submitted().length).toBeLessThanOrEqual(written ? 1 : 0);
      }
    }, 60_000);
  }
}
