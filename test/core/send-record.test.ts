import { expect, test } from "bun:test";
import { sendOutcome, sendRecord, type Exec, type ExecResult } from "../../src/core/agent";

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
