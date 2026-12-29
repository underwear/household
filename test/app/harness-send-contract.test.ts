import { expect, test } from "bun:test";
import { bundledHarnesses } from "../../src/app/plugins";
import type { AgentAdapter } from "../../src/core/agent";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { codexAppServer } from "../plugins/codex-kit";
import { sendOutcome, sendRecord, type Exec, type ExecResult } from "../../src/core/agent";

/*
 * The send contract every harness keeps (p6-design §2.3, §2.8): a backup's freeze (or a fence) landing at any command
 * of a send gives `refused` (kept, retried) while nothing was typed, and never once something was: then the driver's
 * `stuck` stands, or `sent` if the input was submitted. And every command that writes to the input is marked
 * `writes`: an unmarked writer would let core take a half-typed message for one never typed. Every harness Household
 * ships (its bundled plugins' since P6.6 and P6.7), as the daemon composes it.
 */

const FROZEN: ExecResult = { ok: false, output: "", frozen: true, unrun: true };
const RULE = "─".repeat(40);

/** A harness's VM, faked: what each command answers, and its input as a value (what typing changes). */
interface FakeVm { run(command: string[], stdin?: string): ExecResult; input(): string; submitted(): boolean }

const fakes: Record<string, () => FakeVm> = {
  "claude-code-tmux": () => {
    let box = "", loaded = "", submitted = false;
    return {
      run(command, stdin) {
        const words = command.join(" ");
        if (words.includes("display-message")) return { ok: true, output: "0" };
        if (words.includes("capture-pane")) return { ok: true, output: `${RULE}\n❯ ${box}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)` };
        if (words.includes("load-buffer")) { loaded = stdin ?? ""; return { ok: true, output: "" }; }
        if (words.includes("paste-buffer")) { box = loaded; return { ok: true, output: "" }; }
        if (words.includes("send-keys") && words.endsWith("Enter")) { submitted = box !== ""; box = ""; return { ok: true, output: "" }; }
        return { ok: false, output: "" };
      },
      input: () => `${box}|${submitted}`,
      submitted: () => submitted,
    };
  },
  "codex-app-server": () => {
    let submitted = false;
    return {
      run(command) {
        const action = command.at(-1);
        if (action === "status") return { ok: true, output: JSON.stringify({ ready: true, busy: false, dialog: false }) };
        if (action === "send") { submitted = true; return { ok: true, output: JSON.stringify({ sent: true }) }; }
        return { ok: false, output: "" };
      },
      input: () => String(submitted),
      submitted: () => submitted,
    };
  },
};

/** The harnesses Household ships, as the daemon composes them with their plugins on. */
const shipped = new Map<string, AgentAdapter>([[claudeCodeTmux.name, claudeCodeTmux], [codexAppServer.name, codexAppServer]]);

/** One send to a fresh fake VM, every command from index `freezeAt` on refused (frozen before it runs). */
async function sendFrozenAt(name: string, freezeAt: number) {
  const vm = fakes[name]!();
  const agent = shipped.get(name)!;
  let index = 0;
  const unmarked: string[] = [];
  const exec: Exec = async (command, stdin, _still, mark) => {
    if (index++ >= freezeAt) return FROZEN;
    const before = vm.input();
    const result = vm.run(command, stdin);
    if (vm.input() !== before && mark?.writes !== true) unmarked.push(command.join(" "));
    return result;
  };
  const record = sendRecord(exec);
  const result = sendOutcome(await agent.send(record.exec, "hello there", () => true), record);
  return { result, commands: index, typed: vm.input() !== fakes[name]!().input(), submitted: vm.submitted(), unmarked };
}

test("every harness Household ships has a fake VM here, so none escapes the send contract", () => {
  expect(bundledHarnesses().map((each) => each.name).sort()).toEqual([...shipped.keys()].sort());
  expect([...shipped.keys()].filter((name) => !fakes[name])).toEqual([]);
});

for (const name of shipped.keys()) {
  test(`${name}: a freeze at each command of a send gives refused before anything is typed and never after; every writer is marked`, async () => {
    if (!fakes[name]) throw new Error(`no fake VM for harness ${name}`);
    const whole = await sendFrozenAt(name, Number.POSITIVE_INFINITY);
    expect([whole.result.status, whole.submitted, whole.unmarked]).toEqual(["sent", true, []]);
    for (let at = 0; at < whole.commands; at++) {
      const { result, typed, submitted, unmarked } = await sendFrozenAt(name, at);
      expect([at, unmarked]).toEqual([at, []]);
      // Typed: never refused (stuck, or sent when submitted). Nothing typed: refused, a retry is safe.
      expect([at, result.status]).toEqual([at, typed ? (submitted ? "sent" : "stuck") : "refused"]);
    }
  }, 30_000);
}
