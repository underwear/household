import { expect, test } from "bun:test";
import { dataLines, keptLines, placementLines, queuedLine, storageLines, subjectLine } from "../../src/cli/status";

test("`house status` names each network subject, an agent by its role", () => {
  expect(subjectLine({ kind: "house", name: "work" })).toBe("workspace work");
  expect(subjectLine({ kind: "agent", house: "work", pet: "sc-1", role: "scout" })).toBe("agent (scout) work");
  expect(subjectLine({ kind: "agent", house: "household-auth", pet: "u-1", role: "utility" })).toBe("agent (utility) household-auth");
});

test("a daemon older than the CLI reports scouts and sign-in VMs in the old shapes: they read the same, never undefined", () => {
  expect(subjectLine({ kind: "scout", name: "work", pet: "sc-1" })).toBe("agent (scout) work");
  expect(subjectLine({ kind: "household", name: "household-auth", pet: "u-1" })).toBe("agent (utility) household-auth");
  expect(subjectLine({ kind: "something-new", house: "work" })).toBe("something-new work");
  for (const line of [subjectLine({ kind: "scout", name: "work" }), subjectLine({ kind: "household", name: "household-auth" })]) expect(line).not.toContain("undefined");
});

test("`house status` lists the kept VMs, how their deletions go, and records of them it cannot read", () => {
  expect(keptLines({})).toEqual([]);
  expect(keptLines({
    kept: [{ house: "work", pet: "chair", state: "stopped", vm: "id:c" }, { house: "work", pet: "desk", state: "gone", deletion: { state: "failed", note: "disk busy" } }],
    deletionRecords: { entries: 2, broken: false },
  })).toEqual([
    "bot work/chair: stopped, not in the config: delete it with `house bot remove work chair` or add it back (its VM and Docker disk are kept until then)",
    "bot work/desk: being deleted, the last try failed (disk busy); each reload tries again, `house kept retry work desk` now",
    "2 record(s) of what to delete cannot be read: nothing is deleted for them",
  ]);
  expect(keptLines({ deletionRecords: { entries: 0, broken: true } })).toEqual(["the records of what to delete cannot be read: nothing is deleted (house doctor)"]);
});

test("`house status` says why the daemon runs no msb command when its microsandbox storage moved", () => {
  const moved = "microsandbox's storage moved while Household runs (sandboxes /a → /b); restart Household after stopping its bots";
  expect(storageLines({ storageMoved: moved })).toEqual([`microsandbox: ${moved}`]);
  expect(storageLines({})).toEqual([]);
});

test("house status says which bots cannot run as configured, what each needs, and which run on their last working settings", () => {
  expect(placementLines({})).toEqual([]);
  expect(placementLines({
    unavailable: [{ house: "work", pet: "sibling", needs: "harness", reason: "unknown harness 'tester'" }],
    onLast: [{ house: "work", pet: "chair", needs: "model", reason: "unknown model 'opus-typo'" }],
  })).toEqual([
    "bot work/sibling: unavailable: needs its harness: unknown harness 'tester' (stopped; its messages, memory and grants are kept until this is fixed)",
    "bot work/chair: runs on its last working settings: its model as configured is wrong: unknown model 'opus-typo'",
  ]);
  // A workspace whose config cannot apply: said once, for the workspace, never for each of its bots.
  expect(placementLines({
    workspacesKept: [{ house: "work", reason: "an owner on telegram: wrong", last: true }, { house: "home", reason: "an owner on telegram: wrong", last: false }],
    unavailable: [{ house: "home", pet: "cat", needs: "workspace", reason: "an owner on telegram: wrong" }],
  })).toEqual([
    "workspace work: kept at its last working config: an owner on telegram: wrong (what you add or change waits until this is fixed; what you remove goes at once)",
    "workspace home: not started: an owner on telegram: wrong (it has not run since Household started, so its bots wait, stopped with everything of theirs kept, until this is fixed)",
  ]);
});

test("a message handed to a bot or a scout: queued behind what waits, or kept until one that can't run can, never an undefined count", () => {
  expect(queuedLine("work/sibling", { activity: "busy", queued: 2 }, "bot")).toBe("queued for work/sibling (bot is busy, 2 waiting)");
  expect(queuedLine("scout-1", { activity: "idle", queued: 1 }, "scout")).toBe("queued for scout-1 (it is idle, 1 waiting)");
  for (const [target, who] of [["work/sibling", "bot"], ["scout-1", "scout"]] as const) {
    const line = queuedLine(target, { activity: "idle", waiting: true }, who);
    expect(line).toBe(`queued for ${target}: the ${who} can't run right now (\`house status\` says why); it gets this once it can`);
  }
});

test("`house status` says what data the database's migration left as it was, and points at doctor", () => {
  const problem = "the data of notes is version 3, newer than this Household knows (1): it is left as it is; update Household, or restore a backup from before";
  expect(dataLines({ dataProblems: [problem] })).toEqual([`data: ${problem} (house doctor)`]);
  expect(dataLines({})).toEqual([]);
});
