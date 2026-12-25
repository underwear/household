import { expect, test } from "bun:test";
import { sendRecord, type Exec, type ExecResult } from "../../src/core/agent";

const RAN: ExecResult = { ok: true, output: "" };
const FROZEN: ExecResult = { ok: false, output: "", frozen: true, unrun: true };
const ACROSS: ExecResult = { ok: false, output: "", frozen: true }; // ran across a freeze: spawned, its outcome unknown
const FENCED: ExecResult = { ok: false, output: "", fenced: true };
const WRITES = { writes: true } as const;

/** A send's commands, each answered in turn: what the record makes of them. */
async function after(steps: [ExecResult | "throws", boolean][]): Promise<"frozen" | "fenced" | undefined> {
  const answers = steps.map(([answer]) => answer);
  const exec: Exec = async () => { const answer = answers.shift()!; if (answer === "throws") throw new Error("lost"); return answer; };
  const record = sendRecord(exec);
  for (const [, writes] of steps) await record.exec(["cmd"], undefined, undefined, writes ? WRITES : undefined).catch(() => undefined);
  return record.retrySafe();
}

test("a send's retry is safe only when a command was refused before it ran and nothing that writes input was spawned", async () => {
  // Codex: its status read ran, its one typing command was frozen before it ran: nothing typed.
  expect(await after([[RAN, false], [FROZEN, true]])).toBe("frozen");
  expect(await after([[RAN, false], [FENCED, true]])).toBe("fenced");
  // Claude: frozen before the paste (its buffer loaded, which types nothing).
  expect(await after([[RAN, false], [RAN, false], [FROZEN, true]])).toBe("frozen");
  // Claude: the paste ran, the read before Enter was frozen: the text sits in the box.
  expect(await after([[RAN, false], [RAN, true], [FROZEN, false]])).toBeUndefined();
  // A typing command that ran across a freeze, or threw: it may have typed.
  expect(await after([[RAN, false], [ACROSS, true], [FROZEN, false]])).toBeUndefined();
  expect(await after([["throws", true], [FROZEN, false]])).toBeUndefined();
  // One typed after the refusal (a driver going on regardless).
  expect(await after([[FROZEN, false], [RAN, true]])).toBeUndefined();
  // Nothing refused: what the driver said stands.
  expect(await after([[RAN, false], [RAN, true]])).toBeUndefined();
  expect(await after([[ACROSS, false]])).toBeUndefined();
});

test("a typing command still in flight counts as spawned", async () => {
  let release!: () => void;
  const exec: Exec = async (command) => command[0] === "type" ? new Promise<ExecResult>((done) => { release = () => done(RAN); }) : FROZEN;
  const record = sendRecord(exec);
  const typing = record.exec(["type"], undefined, undefined, WRITES);
  await record.exec(["read"]);
  expect(record.retrySafe()).toBeUndefined();
  release();
  await typing;
  expect(record.retrySafe()).toBeUndefined();
});
