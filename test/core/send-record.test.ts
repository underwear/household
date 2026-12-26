import { expect, test } from "bun:test";
import { sameDriver, sendOutcome, sendRecord, type AgentAdapter, type CallRecord, type Exec, type ExecResult } from "../../src/core/agent";
import { choiceDecided, interruptCut, interruptDecided, sendCut, sendDecided } from "../../src/core/harness-contract";

const RAN: ExecResult = { ok: true, output: "" };
const FROZEN: ExecResult = { ok: false, output: "", frozen: true, unrun: true };
const ACROSS: ExecResult = { ok: false, output: "", frozen: true }; // ran across a freeze: spawned, its outcome unknown
const FENCED: ExecResult = { ok: false, output: "", fenced: true };
const WRITES = { writes: true } as const;

/** A send's commands, each answered in turn (`true`: marked as writing input): what the record makes of them. */
async function after(steps: [ExecResult | "throws", boolean][]): Promise<"frozen" | "fenced" | undefined> {
  const answers = steps.map(([answer]) => answer);
  const exec: Exec = async () => { const answer = answers.shift()!; if (answer === "throws") throw new Error("lost"); return answer; };
  const record = sendRecord(exec);
  for (const [, writes] of steps) await record.exec(["cmd"], undefined, undefined, writes ? WRITES : undefined).catch(() => undefined);
  return record.retrySafe();
}

test("a send's retry is safe only when a typing command was refused before it ran and no typing command was spawned", async () => {
  // Codex: its status read ran, its one typing command was frozen before it ran: nothing typed.
  expect(await after([[RAN, false], [FROZEN, true]])).toBe("frozen");
  expect(await after([[RAN, false], [FENCED, true]])).toBe("fenced");
  // Claude: frozen at its paste (its buffer loaded, which types nothing).
  expect(await after([[RAN, false], [RAN, false], [FROZEN, true]])).toBe("frozen");
  // Claude: the paste ran, the read before Enter was frozen: the text sits in the box.
  expect(await after([[RAN, false], [RAN, true], [FROZEN, false]])).toBeUndefined();
  expect(await after([[RAN, false], [RAN, true], [FROZEN, true]])).toBeUndefined();
  // A typing command that ran across a freeze, or threw: it may have typed.
  expect(await after([[RAN, false], [ACROSS, true], [FROZEN, true]])).toBeUndefined();
  expect(await after([["throws", true], [FROZEN, true]])).toBeUndefined();
  // One typed after the refusal (a driver going on regardless).
  expect(await after([[FROZEN, true], [RAN, true]])).toBeUndefined();
  // Nothing refused: what the driver said stands.
  expect(await after([[RAN, false], [RAN, true]])).toBeUndefined();
  expect(await after([[ACROSS, false]])).toBeUndefined();
});

test("fail-safe: a refused command its driver did not mark never makes a retry safe, so a driver that marks nothing keeps its stuck", async () => {
  // An unmarked command that ran (it may have typed: it is not marked either way), then a frozen read.
  expect(await after([[RAN, false], [FROZEN, false]])).toBeUndefined();
  expect(await after([[FROZEN, false]])).toBeUndefined();
  expect(await after([[RAN, false], [FENCED, false]])).toBeUndefined();
  const exec: Exec = async (command) => (command[0] === "paste" ? RAN : FROZEN);
  const record = sendRecord(exec);
  await record.exec(["paste"]); // a writer its driver forgot to mark
  await record.exec(["read"]);
  expect(sendOutcome({ status: "stuck", reason: "cannot read the session after the paste" }, record)).toEqual({ status: "stuck", reason: "cannot read the session after the paste" });
});

test("a typing command still in flight counts as spawned", async () => {
  let release!: () => void;
  const exec: Exec = async (command) => command[0] === "type" ? new Promise<ExecResult>((done) => { release = () => done(RAN); }) : FROZEN;
  const record = sendRecord(exec);
  const typing = record.exec(["type"], undefined, undefined, WRITES);
  await record.exec(["enter"], undefined, undefined, WRITES);
  expect(record.retrySafe()).toBeUndefined();
  release();
  await typing;
  expect(record.retrySafe()).toBeUndefined();
});

test("the outcome: only a stuck the record allows becomes refused, kept for a retry", async () => {
  const record = sendRecord(async () => FROZEN);
  await record.exec(["send"], undefined, undefined, WRITES);
  expect(sendOutcome({ status: "stuck", reason: "Codex did not acknowledge the input" }, record)).toEqual({ status: "refused", reason: "its VM is paused for a backup; nothing was typed" });
  expect(sendOutcome({ status: "sent" }, record)).toEqual({ status: "sent" });
  expect(sendOutcome({ status: "refused", reason: "not ready" }, record)).toEqual({ status: "refused", reason: "not ready" });
  expect(sendOutcome({ status: "stuck", reason: "x" }, undefined)).toEqual({ status: "stuck", reason: "x" });
});

/** A record of a call whose commands were answered as `steps` (`true`: marked as writing input). */
async function recorded(steps: [ExecResult | "throws", boolean][]) {
  const answers = steps.map(([answer]) => answer);
  const exec: Exec = async () => { const answer = answers.shift()!; if (answer === "throws") throw new Error("lost"); return answer; };
  const record = sendRecord(exec);
  for (const [, writes] of steps) await record.exec(["cmd"], undefined, undefined, writes ? WRITES : undefined).catch(() => undefined);
  return record;
}

test("a plugin's send as core decides it: refused whatever it says once something was refused and nothing written was spawned; never refused once typing began after a refusal", async () => {
  const stuck = { status: "stuck", reason: "no Enter" } as const, refused = { status: "refused", reason: "the box is not empty" } as const;
  // A read refused before anything written: refused, whatever the driver says (even with no writer marked or refused).
  expect(sendDecided(stuck, await recorded([[FENCED, false]]))).toEqual({ status: "refused", reason: "sending was stopped before anything was typed" });
  expect(sendDecided(stuck, await recorded([[RAN, false], [FROZEN, false]]))).toEqual({ status: "refused", reason: "its VM is paused for a backup; nothing was typed" });
  expect(sendDecided(stuck, await recorded([[ACROSS, false]]))).toMatchObject({ status: "refused" });
  // A `sent` stands (taken back, an unmarked writer's message would be typed twice).
  expect(sendDecided({ status: "sent" }, await recorded([[FENCED, false]]))).toEqual({ status: "sent" });
  // Typing began: its stuck stands, and its refused after a refusal is stuck.
  expect(sendDecided(stuck, await recorded([[RAN, true], [FENCED, false]]))).toEqual(stuck);
  expect(sendDecided(refused, await recorded([[RAN, true], [FROZEN, true]]))).toEqual({ status: "stuck", reason: "the box is not empty (once typing had begun)" });
  expect(sendDecided(refused, await recorded([[ACROSS, true]]))).toMatchObject({ status: "stuck" });
  // A refusal of its own with nothing refused stands, typed or not (a bridge that declined what it was sent).
  expect(sendDecided(refused, await recorded([[RAN, false], [RAN, true]]))).toEqual(refused);
  expect(sendDecided(refused, await recorded([[RAN, false]]))).toEqual(refused);
  // A throw: refused while nothing was typed, stuck once it was.
  expect(sendDecided(undefined, await recorded([[RAN, false]]))).toMatchObject({ status: "refused" });
  expect(sendDecided(undefined, await recorded([["throws", true]]))).toMatchObject({ status: "stuck" });
  // Cut off: the same.
  expect(sendCut(await recorded([[RAN, false]]), "its harness stopped")).toEqual({ status: "refused", reason: "its harness stopped before anything was typed" });
  expect(sendCut(await recorded([[RAN, true]]), "its harness stopped")).toEqual({ status: "stuck", reason: "its harness stopped once typing had begun" });
});

test("a plugin's stop and dialog answer as core decides them: fenced while nothing was pressed after a refusal; never fenced once a key went", async () => {
  expect(interruptDecided({ status: "failed" }, await recorded([[FENCED, false]]))).toEqual({ status: "fenced" });
  expect(interruptDecided({ status: "stopped" }, await recorded([[RAN, false], [FROZEN, true]]))).toEqual({ status: "fenced" });
  expect(interruptDecided({ status: "fenced" }, await recorded([[RAN, true], [FENCED, false]]))).toEqual({ status: "failed" });
  expect(interruptDecided({ status: "stopped" }, await recorded([[RAN, true]]))).toEqual({ status: "stopped" });
  expect(interruptDecided(undefined, await recorded([[RAN, false]]))).toEqual({ status: "failed" });
  expect(interruptCut(await recorded([[RAN, false]]))).toEqual({ status: "fenced" });
  expect(interruptCut(await recorded([[RAN, true]]))).toEqual({ status: "failed" });
  expect(choiceDecided("not-taken", await recorded([[FENCED, false]]))).toBe("fenced");
  expect(choiceDecided("taken", await recorded([[RAN, true]]))).toBe("taken");
  expect(choiceDecided(undefined, await recorded([[RAN, false]]))).toBe("fenced");
  expect(() => choiceDecided("fenced", recordOf(true))).toThrow("whether its key was pressed is unknown");
  expect(() => choiceDecided(undefined, recordOf(true))).toThrow("whether its key was pressed is unknown");
});

/** A record that says only whether something written was spawned (nothing refused). */
const recordOf = (typed: boolean): CallRecord => ({ exec: async () => RAN, retrySafe: () => undefined, typed: () => typed, refusedAny: () => undefined });

test("two adapters drive alike when they are one object, or the same harness of the same run of its plugin's code; never across runs", () => {
  const base = { name: "echo-harness" } as AgentAdapter;
  expect(sameDriver(base, base)).toBe(true);
  // Core's own (no run): by identity only.
  expect(sameDriver(base, { ...base })).toBe(false);
  const run1 = { ...base, generation: 1 } as AgentAdapter;
  expect(sameDriver(run1, { ...base, generation: 1 } as AgentAdapter)).toBe(true);
  expect(sameDriver(run1, { ...base, generation: 2 } as AgentAdapter)).toBe(false);
  expect(sameDriver(run1, { ...base, name: "other", generation: 1 } as AgentAdapter)).toBe(false);
  expect(sameDriver(run1, base)).toBe(false);
});
