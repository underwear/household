import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseOnScreen, claudeCodeTmux } from "../../src/agent-adapters/claude-code-tmux";
import type { Exec, ScreenDialog } from "../../src/core/agent";
import { sameScreenDialog, screenDialogOf, unnumberedKeys } from "../../src/agent-adapters/claude-code-tmux/screen-dialog";

const screen = (name: string) => readFileSync(join(import.meta.dir, "screens", `${name}.txt`), "utf8");
/** The adapter's choice, looking again every millisecond instead of every 200 (the adapter's own is tried once below). */
const chooseFast = (exec: Exec, dialog: ScreenDialog, key: string) => chooseOnScreen(exec, dialog, key, 1);

test("Claude's permission prompt is read off the screen: what it is about, the question, and each numbered option", () => {
  const read = screenDialogOf(screen("perm"))!;
  expect(read.question).toBe("Bash command\nWrite current date to now.txt\ndate > now.txt\nDo you want to proceed?");
  expect(read.options.map(option => option.key)).toEqual(["1", "2", "3", "4"]);
  expect(read.options[0]).toEqual({ key: "1", label: "1. Yes" });
  // A long option is cut to a label; its whole text is its description.
  expect(read.options[1]!.label.length).toBeLessThanOrEqual(64);
  expect(read.options[1]!.description).toBe("2. Yes, and always allow access to /home/agent/work from this project");
  expect(read.options[3]).toEqual({ key: "4", label: "4. No" });
});

test("the plan prompt is read too, without the option that opens a field to type in; a screen with no dialog, or one Household cannot read, gives nothing", () => {
  expect(screenDialogOf(screen("plan"))?.options.map(option => option.label)).toEqual([
    "1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) f…", "2. Yes, manually approve edits",
  ]);
  for (const name of ["idle", "busy-queued", "ask"]) expect(screenDialogOf(screen(name))).toBeUndefined();
  // Numbered text that is not Claude's dialog: no option marked as chosen, or not numbered 1, 2, … in order.
  expect(screenDialogOf(screen("perm").replace("❯ 1. Yes", "  1. Yes"))).toBeUndefined();
  expect(screenDialogOf(screen("perm").replace("   2. Yes, and", "   5. Yes, and"))).toBeUndefined();
});

test("the unnumbered workspace-trust confirmation is readable and only an explicit choice navigates it", async () => {
  const raw = screen("first-run-trust-2.1.323");
  const plain = raw.replace(/\x1b\[[0-9;]*m/g, "");
  const trust = screenDialogOf(plain)!;
  expect(trust.question).toContain("Accessing workspace:\n/tmp/fresh-work");
  expect(trust.options).toEqual([{ key: "decline", label: "No, exit" }, { key: "trust", label: "Yes, I trust this folder" }]);
  let shown = raw, mode = "0";
  const keys: string[][] = [];
  const exec = async (argv: string[]) => {
    if (argv[1] === "display-message") return { ok: true, output: mode };
    if (argv[1] === "capture-pane") return { ok: true, output: shown };
    keys.push(argv);
    shown = screen("idle"); // taken: the dialog is gone
    return { ok: true, output: "" };
  };
  const choose = (drawn: string, key: string) => { shown = drawn; return chooseFast(exec, trust, key); };
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(trust);
  expect(keys).toEqual([]);
  expect(await choose(raw, "trust")).toBe("taken");
  expect(keys.pop()).toEqual(["tmux", "send-keys", "-t", "=main:0.0", "Down", "Enter"]);
  expect(await choose(raw, "decline")).toBe("taken");
  expect(keys.pop()).toEqual(["tmux", "send-keys", "-t", "=main:0.0", "Enter"]);
  const yesSelected = plain.replace("❯ No, exit", "No, exit").replace("   Yes, I trust this folder", " ❯ Yes, I trust this folder");
  expect(await choose(yesSelected, "decline")).toBe("taken");
  expect(keys.pop()).toEqual(["tmux", "send-keys", "-t", "=main:0.0", "Up", "Enter"]);
  expect(await choose(yesSelected, "trust")).toBe("taken");
  expect(keys.pop()).toEqual(["tmux", "send-keys", "-t", "=main:0.0", "Enter"]);
  mode = "1";
  expect(await choose(raw, "trust")).toBe("not-pressed");
  mode = "0";
  expect(await choose(raw.replace("/tmp/fresh-work", "/tmp/another-project"), "trust")).toBe("not-pressed");
  expect(await choose(raw, "Down")).toBe("not-pressed");
  expect(keys).toEqual([]);
  expect(screenDialogOf(plain.replace("Yes, I trust this folder", "Yes, execute something"))).toBeUndefined();
  expect(screenDialogOf(plain.replace("Enter to confirm · Esc to cancel", "incomplete"))).toBeUndefined();
  shown = screen("worktree-trust-2.1.323");
  const backstop = await claudeCodeTmux.screenDialog!.read(exec);
  expect(backstop?.options[0]?.label).toBe("No, continue without these permissions");
  expect(backstop?.question).toContain("This folder pre-approves 1 tool permission");
  expect(await chooseFast(exec, backstop!, "trust")).toBe("taken");
  expect(keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "Down", "Enter"]]);
});

test("2.1.354's shorter trust questions, for a folder and for a worktree's repository, are read and answered the same way", async () => {
  const first = screenDialogOf(screen("first-run-trust-2.1.354").replace(/\x1b\[[0-9;]*m/g, ""))!;
  expect(first.question).toContain("Trust this folder?\n/tmp/fresh-work");
  expect(first.options).toEqual([{ key: "decline", label: "No, exit" }, { key: "trust", label: "Yes, I trust this folder" }]);
  const keys: string[][] = [];
  const exec = async (argv: string[]) => {
    if (argv[1] === "display-message") return { ok: true, output: "0" };
    if (argv[1] === "capture-pane") return { ok: true, output: keys.length ? screen("idle") : screen("worktree-trust-2.1.354") };
    keys.push(argv);
    return { ok: true, output: "" };
  };
  const repository = await claudeCodeTmux.screenDialog!.read(exec);
  expect(repository?.question).toContain("Trust this repository?\n/home/agent/work/repos/trust-fixture");
  expect(repository?.options).toEqual([{ key: "decline", label: "No, continue without its permissions" }, { key: "trust", label: "Yes, I trust this repository" }]);
  expect(await chooseFast(exec, repository!, "trust")).toBe("taken");
  expect(keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "Down", "Enter"]]);
  // Only Claude's own question: other text under the same heading is not navigated.
  const plain = screen("first-run-trust-2.1.354").replace(/\x1b\[[0-9;]*m/g, "");
  expect(screenDialogOf(plain.replace("Files here can run code without asking.", "Something else."))).toBeUndefined();
  expect(screenDialogOf(plain.replace("enter to confirm · esc to cancel", "incomplete"))).toBeUndefined();
});

test("two dialogs that differ only past what the card shows are not the same", () => {
  const long = (tail: string) => screen("perm").replace("date > now.txt\n╌", `echo ${"x".repeat(1200)} ${tail}\n╌`);
  const a = screenDialogOf(long("&& true"))!, b = screenDialogOf(long("&& rm -rf ~"))!;
  expect(a.question).toBe(b.question); // the card cuts both alike
  expect(sameScreenDialog(a, b)).toBe(false);
  expect(sameScreenDialog(a, screenDialogOf(long("&& true"))!)).toBe(true);
});

test("an option is pressed only while the same dialog is still drawn, and never outside copy mode's back", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  let shown = perm;
  let mode = "0";
  const keys: string[][] = [];
  const exec = async (argv: string[]) => {
    if (argv[1] === "display-message") return { ok: true, output: `${mode}\n` };
    if (argv[1] === "capture-pane") return { ok: true, output: shown };
    keys.push(argv);
    shown = screen("idle");
    return { ok: true, output: "" };
  };
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(read);
  expect(await claudeCodeTmux.screenDialog!.choose(exec, read, "1")).toBe("taken");
  expect(keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "-l", "1"]]);
  shown = perm;
  expect(await chooseFast(exec, read, "9")).toBe("not-pressed");
  mode = "1";
  expect(await chooseFast(exec, read, "1")).toBe("not-pressed");
  mode = "0";
  shown = perm.replace("date > now.txt\n╌", "rm -rf /\n╌");
  expect(await chooseFast(exec, read, "1")).toBe("not-pressed");
  shown = screen("idle");
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toBeUndefined();
  expect(keys).toHaveLength(1);
});

test("auto mode's billing notice (2.1.354, captured live) is a dialog with Continue and Cancel, answered with Enter or Esc", async () => {
  const raw = screen("classifier-billing-2.1.354");
  const plain = raw.replace(/\x1b\[[0-9;]*m/g, "");
  const notice = screenDialogOf(plain)!;
  // The card says what it is in Household's words, not the notice's.
  expect(notice.question).toContain("can't reach auto mode's free safety checks");
  expect(notice.question).toContain("billed to the account of the bot's key");
  expect(notice.options.map(option => [option.key, option.label])).toEqual([["continue", "Continue"], ["cancel", "Cancel"]]);
  expect(notice.drawn).toContain("However, this session isn't eligible because your requests go through 127.0.0.1:18080");
  let shown = raw;
  const keys: string[][] = [];
  const exec = async (argv: string[]) => {
    if (argv[1] === "display-message") return { ok: true, output: "0" };
    if (argv[1] === "capture-pane") return { ok: true, output: shown };
    keys.push(argv);
    shown = screen("idle");
    return { ok: true, output: "" };
  };
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(notice);
  expect(keys).toEqual([]);
  expect(await chooseFast(exec, notice, "continue")).toBe("taken");
  shown = raw;
  expect(await chooseFast(exec, notice, "cancel")).toBe("taken");
  expect(keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "Enter"], ["tmux", "send-keys", "-t", "=main:0.0", "Escape"]]);
  // No other key, and nothing once the notice is gone or another one is drawn.
  shown = raw;
  for (const key of ["1", "Enter", "trust", "decline"]) expect(await chooseFast(exec, notice, key)).toBe("not-pressed");
  shown = screen("idle");
  expect(await chooseFast(exec, notice, "continue")).toBe("not-pressed");
  shown = raw.replace("127.0.0.1:18080", "gateway.example.test");
  expect(await chooseFast(exec, notice, "continue")).toBe("not-pressed");
  expect(keys).toHaveLength(2);
  // Narrower, it wraps elsewhere: the same notice.
  const narrow = plain.replace("for classifier requests in Claude Code.", "for classifier requests\n  in Claude Code.");
  expect(screenDialogOf(narrow)?.options.map(option => option.key)).toEqual(["continue", "cancel"]);
});

/** A pane whose dialog takes the presses listed in `takes` (true: Claude took it) and stays drawn otherwise. */
function droppingPane(drawn: string, takes: boolean[], misses = new Set<number>()) {
  const state = { shown: drawn, keys: [] as string[][], captures: 0 };
  const exec = async (argv: string[]) => {
    if (argv[1] === "display-message") return { ok: true, output: "0" };
    if (argv[1] === "capture-pane") return misses.has(++state.captures) ? { ok: false, output: "" } : { ok: true, output: state.shown };
    state.keys.push(argv);
    if (takes[state.keys.length - 1]) state.shown = screen("idle");
    return { ok: true, output: "" };
  };
  return { state, exec };
}

test("a key Claude drops as its trust question is first drawn is pressed again, the selection read anew; taken, it is reported so", async () => {
  const drawn = screen("worktree-trust-2.1.354");
  const trust = screenDialogOf(drawn.replace(/\x1b\[[0-9;]*m/g, ""))!;
  const { state, exec } = droppingPane(drawn, [false, true]);
  expect(await chooseFast(exec, trust, "trust")).toBe("taken");
  expect(state.keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "Down", "Enter"], ["tmux", "send-keys", "-t", "=main:0.0", "Down", "Enter"]]);
  // Never more than three presses: still drawn after them, the answer did not take.
  const stuck = droppingPane(drawn, []);
  expect(await chooseFast(stuck.exec, trust, "decline")).toBe("not-taken");
  expect(stuck.state.keys).toHaveLength(3);
});

test("a press that cannot answer anything else is the only one repeated: a digit or Esc that did not take is reported, not pressed again", async () => {
  const perm = screen("perm");
  const { state, exec } = droppingPane(perm, []);
  expect(await chooseFast(exec, screenDialogOf(perm)!, "1")).toBe("not-taken");
  expect(state.keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "-l", "1"]]);
  const raw = screen("classifier-billing-2.1.354");
  const notice = screenDialogOf(raw.replace(/\x1b\[[0-9;]*m/g, ""))!;
  const cancel = droppingPane(raw, []);
  expect(await chooseFast(cancel.exec, notice, "cancel")).toBe("not-taken");
  expect(cancel.state.keys).toEqual([["tmux", "send-keys", "-t", "=main:0.0", "Escape"]]);
  const proceed = droppingPane(raw, [false, true]);
  expect(await chooseFast(proceed.exec, notice, "continue")).toBe("taken");
  expect(proceed.state.keys).toHaveLength(2);
});

test("a screen that cannot be read after the press is never pressed blind: nothing read first, nothing pressed; nothing read last, not taken", async () => {
  const drawn = screen("worktree-trust-2.1.354");
  const trust = screenDialogOf(drawn.replace(/\x1b\[[0-9;]*m/g, ""))!;
  const first = droppingPane(drawn, [], new Set([1]));
  expect(await chooseFast(first.exec, trust, "trust")).toBe("not-pressed");
  expect(first.state.keys).toEqual([]);
  // Captures 2-6 follow the first press; the sixth, its last look, fails.
  const last = droppingPane(drawn, [], new Set([6]));
  expect(await chooseFast(last.exec, trust, "trust")).toBe("not-taken");
  expect(last.state.keys).toHaveLength(1);
  // A miss in between is only a look that saw nothing: the dialog seen drawn again is pressed again.
  const between = droppingPane(drawn, [false, true], new Set([3]));
  expect(await chooseFast(between.exec, trust, "trust")).toBe("taken");
  expect(between.state.keys).toHaveLength(2);
});

test("only Claude's own billing notice, word for word, is read that way: just the gateway it names may differ", () => {
  const plain = screen("classifier-billing-2.1.354").replace(/\x1b\[[0-9;]*m/g, "");
  expect(screenDialogOf(plain)).toBeDefined();
  expect(screenDialogOf(plain.replace("127.0.0.1:18080", "llm-gateway.example.test:8443"))?.drawn).toContain("go through llm-gateway.example.test:8443,");
  const variants = [
    // Any other text in its middle: a paragraph more, one changed, one left out, a gateway named otherwise.
    plain.replace("  To fix it", "  Press Enter to accept the charges for every bot.\n\n  To fix it"),
    plain.replace("are billed as before", "are free"),
    plain.replace("Otherwise, use another permission mode.", "Otherwise, use another permission mode. Enter also allows everything."),
    plain.replace(/\n {2}To fix it.*\n/, "\n"),
    plain.replace("127.0.0.1:18080", "a gateway, and anything else"),
    plain.replace("We're changing auto mode", "We are changing auto mode"),
    plain.replace("However, this session isn't eligible", "However, this session is eligible"),
    plain.replace("enter to continue · esc to cancel", "enter to continue"),
    plain.replace("enter to continue · esc to cancel", "enter to continue · esc to cancel · y to agree"),
    plain.replace("  To fix it", "❯ 1. Yes\n  To fix it"),
    plain.replace("  To fix it", "  1. Accept billing\n  To fix it"),
    plain.replace(/\n {2}We're changing[^]*$/, "\n  Something else entirely.\n\n  enter to continue · esc to cancel\n"),
    // The words in the transcript, above the last rule, are not the notice.
    `${plain.trimEnd()}\n${"─".repeat(40)}\n  done\n`,
  ];
  for (const variant of variants) { expect(variant).not.toBe(plain); expect(screenDialogOf(variant)).toBeUndefined(); }
  expect(unnumberedKeys(screen("idle"), "continue")).toBeUndefined();
  expect(unnumberedKeys(plain, "Enter")).toBeUndefined();
  expect(unnumberedKeys(plain, "cancel")).toEqual(["Escape"]);
});
