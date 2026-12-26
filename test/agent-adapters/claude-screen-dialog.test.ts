import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseOnScreen } from "../../src/plugins/claude-code/daemon";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import type { Exec, ScreenDialog } from "../../src/core/agent";
import { sameAsked, sameScreenDialog, screenDialogComplete, screenDialogOf, unnumberedKeys } from "../../src/plugins/claude-code/screen-dialog";

const screen = (name: string) => readFileSync(join(import.meta.dir, "screens", `${name}.txt`), "utf8");
const plainOf = (raw: string) => raw.replace(/\x1b\[[0-9;]*m/g, "");
/** The adapter's choice with short waits: settled over 20 ms, looks 1 ms apart (the adapter's own is tried once below). */
const chooseFast = (exec: Exec, dialog: ScreenDialog, key: string) => chooseOnScreen(exec, dialog, key, { settleMs: 20, lookMs: 1, sleep: Bun.sleep });

type Pane = { shown: string; mode: string; keys: string[][]; frames: (string | undefined)[]; view?: () => string; failKeys?: boolean };
/**
 * A fake tmux pane: capture-pane shows the queued `frames` once each (undefined: the capture fails), then `view()`
 * or `shown`; `react` gets each send-keys' keys and may change what is drawn. By default the dialog is answered.
 */
function fakePane(shown: string, react: (keys: string[], pane: Pane) => void = (_keys, pane) => { pane.shown = screen("idle"); }) {
  const pane: Pane = { shown, mode: "0", keys: [], frames: [] };
  const exec: Exec = async (argv) => {
    if (argv[1] === "display-message") return { ok: true, output: `${pane.mode}\n` };
    if (argv[1] === "capture-pane") {
      if (pane.frames.length) { const frame = pane.frames.shift(); return frame === undefined ? { ok: false, output: "" } : { ok: true, output: frame }; }
      return { ok: true, output: pane.view?.() ?? pane.shown };
    }
    const keys = argv.slice(4);
    pane.keys.push(keys);
    if (pane.failKeys) return { ok: false, output: "" };
    react(keys, pane);
    return { ok: true, output: "" };
  };
  return { pane, exec };
}
/** A trust menu (plain) as drawn with No selected, and with Yes. */
const trustMenu = (plain: string) => ({ no: plain, yes: plain.replace(" ❯ No,", "   No,").replace("   Yes, I trust", " ❯ Yes, I trust") });
/** Claude's trust menu: arrows move the highlight, Enter answers it. */
const trustReact = (menu: { no: string; yes: string }) => (keys: string[], pane: Pane) => {
  if (keys[0] === "Down") pane.shown = menu.yes;
  else if (keys[0] === "Up") pane.shown = menu.no;
  else if (keys[0] === "Enter") pane.shown = screen("idle");
};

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

test("the unnumbered workspace-trust confirmation is readable and only an explicit choice navigates it: the arrow alone, Enter once it is highlighted", async () => {
  const raw = screen("first-run-trust-2.1.323");
  const plain = plainOf(raw);
  const trust = screenDialogOf(plain)!;
  expect(trust.question).toContain("Accessing workspace:\n/tmp/fresh-work");
  expect(trust.options).toEqual([{ key: "decline", label: "No, exit" }, { key: "trust", label: "Yes, I trust this folder" }]);
  const menu = trustMenu(plain);
  const answer = async (drawn: string, key: string) => {
    const { pane, exec } = fakePane(drawn, trustReact(menu));
    return { choice: await chooseFast(exec, trust, key), keys: pane.keys };
  };
  const { pane, exec } = fakePane(raw);
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(trust);
  expect(pane.keys).toEqual([]);
  expect(await answer(menu.no, "trust")).toEqual({ choice: "taken", keys: [["Down"], ["Enter"]] });
  expect(await answer(menu.no, "decline")).toEqual({ choice: "taken", keys: [["Enter"]] });
  expect(await answer(menu.yes, "decline")).toEqual({ choice: "taken", keys: [["Up"], ["Enter"]] });
  expect(await answer(menu.yes, "trust")).toEqual({ choice: "taken", keys: [["Enter"]] });
  pane.mode = "1";
  expect(await chooseFast(exec, trust, "trust")).toBe("not-pressed");
  pane.mode = "0";
  // Another trust question in its place: the one asked is gone, nothing is pressed.
  pane.shown = raw.replace("/tmp/fresh-work", "/tmp/another-project");
  expect(await chooseFast(exec, trust, "trust")).toBe("gone");
  pane.shown = raw;
  expect(await chooseFast(exec, trust, "Down")).toBe("not-pressed");
  expect(pane.keys).toEqual([]);
  expect(screenDialogOf(plain.replace("Yes, I trust this folder", "Yes, execute something"))).toBeUndefined();
  expect(screenDialogOf(plain.replace("Enter to confirm · Esc to cancel", "incomplete"))).toBeUndefined();
  const backstopPlain = plainOf(screen("worktree-trust-2.1.323"));
  const backstop = screenDialogOf(backstopPlain);
  expect(backstop?.options[0]?.label).toBe("No, continue without these permissions");
  expect(backstop?.question).toContain("This folder pre-approves 1 tool permission");
  const worktree = fakePane(backstopPlain, trustReact(trustMenu(backstopPlain)));
  expect(await chooseFast(worktree.exec, backstop!, "trust")).toBe("taken");
  expect(worktree.pane.keys).toEqual([["Down"], ["Enter"]]);
});

test("2.1.354's shorter trust questions, for a folder and for a worktree's repository, are read and answered the same way", async () => {
  const first = screenDialogOf(plainOf(screen("first-run-trust-2.1.354")))!;
  expect(first.question).toContain("Trust this folder?\n/tmp/fresh-work");
  expect(first.options).toEqual([{ key: "decline", label: "No, exit" }, { key: "trust", label: "Yes, I trust this folder" }]);
  const plain = plainOf(screen("worktree-trust-2.1.354"));
  const { pane, exec } = fakePane(screen("worktree-trust-2.1.354"));
  const repository = await claudeCodeTmux.screenDialog!.read(exec);
  expect(repository?.question).toContain("Trust this repository?\n/home/agent/work/repos/trust-fixture");
  expect(repository?.options).toEqual([{ key: "decline", label: "No, continue without its permissions" }, { key: "trust", label: "Yes, I trust this repository" }]);
  pane.shown = plain;
  const menu = trustMenu(plain);
  const answered = fakePane(plain, trustReact(menu));
  expect(await chooseFast(answered.exec, repository!, "trust")).toBe("taken");
  expect(answered.pane.keys).toEqual([["Down"], ["Enter"]]);
  // Only Claude's own question: other text under the same heading is not navigated.
  const folder = plainOf(screen("first-run-trust-2.1.354"));
  expect(screenDialogOf(folder.replace("Files here can run code without asking.", "Something else."))).toBeUndefined();
  expect(screenDialogOf(folder.replace("enter to confirm · esc to cancel", "incomplete"))).toBeUndefined();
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
  const { pane, exec } = fakePane(perm);
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(read);
  expect(await claudeCodeTmux.screenDialog!.choose(exec, read, "1")).toBe("taken");
  expect(pane.keys).toEqual([["-l", "1"]]);
  pane.shown = perm;
  expect(await chooseFast(exec, read, "9")).toBe("not-pressed");
  pane.mode = "1";
  expect(await chooseFast(exec, read, "1")).toBe("not-pressed");
  pane.mode = "0";
  pane.shown = perm.replace("date > now.txt\n╌", "rm -rf /\n╌");
  expect(await chooseFast(exec, read, "1")).toBe("gone");
  pane.shown = screen("idle");
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toBeUndefined();
  expect(pane.keys).toHaveLength(1);
});

test("auto mode's billing notice (2.1.354, captured live) is a dialog with Continue and Cancel, answered with Enter or Esc", async () => {
  const raw = screen("classifier-billing-2.1.354");
  const plain = plainOf(raw);
  const notice = screenDialogOf(plain)!;
  // The card says what it is in Household's words, not the notice's.
  expect(notice.question).toContain("can't reach auto mode's free safety checks");
  expect(notice.question).toContain("billed to the account of the bot's key");
  expect(notice.options.map(option => [option.key, option.label])).toEqual([["continue", "Continue"], ["cancel", "Cancel"]]);
  expect(notice.drawn).toContain("However, this session isn't eligible because your requests go through 127.0.0.1:18080");
  const { pane, exec } = fakePane(raw);
  expect(await claudeCodeTmux.screenDialog!.read(exec)).toEqual(notice);
  expect(pane.keys).toEqual([]);
  expect(await chooseFast(exec, notice, "continue")).toBe("taken");
  pane.shown = raw;
  expect(await chooseFast(exec, notice, "cancel")).toBe("taken");
  expect(pane.keys).toEqual([["Enter"], ["Escape"]]);
  // No other key, and nothing once the notice is gone or another one is drawn.
  pane.shown = raw;
  for (const key of ["1", "Enter", "trust", "decline"]) expect(await chooseFast(exec, notice, key)).toBe("not-pressed");
  pane.shown = screen("idle");
  expect(await chooseFast(exec, notice, "continue")).toBe("gone");
  // Another gateway named: another notice, so the one answered is gone, and nothing is pressed.
  pane.shown = raw.replace("127.0.0.1:18080", "gateway.example.test");
  expect(await chooseFast(exec, notice, "continue")).toBe("gone");
  expect(pane.keys).toHaveLength(2);
  // Narrower, it wraps elsewhere: the same notice.
  const narrow = plain.replace("for classifier requests in Claude Code.", "for classifier requests\n  in Claude Code.");
  expect(screenDialogOf(narrow)?.options.map(option => option.key)).toEqual(["continue", "cancel"]);
});

test("a key goes to a dialog only once it is drawn the same twice: Claude, which drops keys as it first draws one, takes it", async () => {
  const plain = plainOf(screen("worktree-trust-2.1.354"));
  const trust = screenDialogOf(plain)!;
  // Still drawing: the first look shows half the menu. Keys within its first 15 ms are dropped.
  const drawnAt = Date.now();
  const { pane, exec } = fakePane(plain, (keys, pane) => { if (Date.now() - drawnAt >= 15 && keys[0] === "Enter") pane.shown = screen("idle"); });
  const lines = plain.split("\n");
  pane.frames.push(lines.slice(0, lines.findIndex(line => line.includes("❯"))).join("\n"));
  expect(await chooseFast(exec, trust, "decline")).toBe("taken");
  expect(pane.keys).toEqual([["Enter"]]);
  // A spinner or a subagent's progress above the dialog does not keep it from holding still.
  let frame = 0;
  const spinning = fakePane(plain);
  spinning.pane.view = () => `✻ Working… ${++frame}s\n${spinning.pane.shown}`;
  expect(await chooseFast(spinning.exec, trust, "decline")).toBe("taken");
  expect(spinning.pane.keys).toEqual([["Enter"]]);
  // A dialog whose own lines never draw the same twice gets no key at all.
  const menu = trustMenu(plain);
  const restless = fakePane(plain);
  restless.pane.view = () => (++frame % 2 ? menu.no : menu.yes);
  expect(await chooseOnScreen(restless.exec, trust, "decline", { settleMs: 1, lookMs: 1, sleep: Bun.sleep })).toBe("not-pressed");
  expect(restless.pane.keys).toEqual([]);
  // Nor one that cannot be read at all.
  const unread = fakePane(plain);
  unread.pane.frames.push(...Array<undefined>(20).fill(undefined));
  expect(await chooseOnScreen(unread.exec, trust, "decline", { settleMs: 1, lookMs: 1, sleep: Bun.sleep })).toBe("not-pressed");
  expect(unread.pane.keys).toEqual([]);
});

test("the trust menu gets Enter only once the owner's option is highlighted, and nothing is ever pressed again", async () => {
  const plain = plainOf(screen("worktree-trust-2.1.354"));
  const trust = screenDialogOf(plain)!;
  const menu = trustMenu(plain);
  // The arrow dropped: no Enter, which would confirm the other answer.
  const arrowDropped = fakePane(menu.no, () => {});
  expect(await chooseFast(arrowDropped.exec, trust, "trust")).toBe("not-taken");
  expect(arrowDropped.pane.keys).toEqual([["Down"]]);
  // The arrow taken, Enter dropped: not taken, and no key after it.
  const enterDropped = fakePane(menu.no, (keys, pane) => { if (keys[0] === "Down") pane.shown = menu.yes; });
  expect(await chooseFast(enterDropped.exec, trust, "trust")).toBe("not-taken");
  expect(enterDropped.pane.keys).toEqual([["Down"], ["Enter"]]);
  // Another trust question in its place, highlighted as asked, is not the one the owner answered: no Enter, and the
  // one answered is gone.
  const swapped = fakePane(menu.no, (_keys, pane) => { pane.shown = menu.yes.replace("trust-fixture", "other-repository"); });
  expect(await chooseFast(swapped.exec, trust, "trust")).toBe("gone");
  expect(swapped.pane.keys).toEqual([["Down"]]);
  // Dismissed in the terminal after the arrow: gone, and no Enter.
  const dismissed = fakePane(menu.no, (_keys, pane) => { pane.shown = screen("idle"); });
  expect(await chooseFast(dismissed.exec, trust, "trust")).toBe("gone");
  expect(dismissed.pane.keys).toEqual([["Down"]]);
});

test("after the press: an option wrapped otherwise, or a menu drawn only in part, is no successor", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  // Option 2 wraps onto a second line: the same dialog, its options whole.
  const wrapped = perm.replace("2. Yes, and always allow access to /home/agent/work from this project", "2. Yes, and always allow access to\n      /home/agent/work from this project");
  expect(screenDialogOf(wrapped)).toBeDefined();
  expect(sameAsked(screenDialogOf(wrapped)!, read)).toBe(true);
  const rewrapped = fakePane(perm, (_keys, pane) => { pane.shown = wrapped; });
  expect(await chooseFast(rewrapped.exec, read, "1")).toBe("not-taken");
  expect(rewrapped.pane.keys).toHaveLength(1);
  // Only its first two options drawn, no footer yet: it tells nothing.
  const lines = perm.split("\n");
  const partial = lines.slice(0, lines.findIndex(line => line.includes("3. Yes, and switch"))).join("\n");
  expect(screenDialogOf(partial)?.options.map(option => option.key)).toEqual(["1", "2"]);
  const half = fakePane(perm, (_keys, pane) => { pane.shown = partial; });
  expect(await chooseFast(half.exec, read, "1")).toBe("not-taken");
  expect(half.pane.keys).toHaveLength(1);
});

test("after the press: the same dialog partly redrawn, options blank and its footer still there, is no successor", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  // Sol's replay: the press dropped, then two captures with options 3 and 4 blank under the original footer.
  const blanked = perm.split("\n").map(line => (/[34]\. (Yes, and switch|No)/.test(plainOf(line)) ? "" : line)).join("\n");
  expect(blanked).not.toBe(perm);
  expect(screenDialogOf(blanked)?.options.map(option => option.key)).toEqual(["1", "2"]);
  expect(screenDialogComplete(plainOf(blanked))).toBe(true);
  const redrawn = fakePane(perm, (_keys, pane) => { pane.frames.push(blanked, blanked); pane.shown = blanked; });
  expect(await chooseFast(redrawn.exec, read, "1")).toBe("not-taken");
  expect(redrawn.pane.keys).toEqual([["-l", "1"]]);
});

test("after the press: a redraw that only takes characters away is no successor; another command is", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  const after = async (drawn: string) => {
    expect(screenDialogOf(drawn)).toBeDefined();
    expect(screenDialogComplete(plainOf(drawn))).toBe(true);
    const pane = fakePane(perm, (_keys, pane) => { pane.shown = drawn; });
    const choice = await chooseFast(pane.exec, read, "1");
    expect(pane.pane.keys).toEqual([["-l", "1"]]);
    return choice;
  };
  // Sol's replay: the press dropped, one word of the question blanked.
  expect(await after(perm.replace("Write current date to now.txt", "Write         date to now.txt"))).toBe("not-taken");
  // Characters blanked inside the options.
  expect(await after(perm.replace("always allow access to", "al ays allow ac ess to").replace("   4. No", "   4. N "))).toBe("not-taken");
  // A command the original could not become by deletion alone: another dialog.
  expect(await after(perm.replace("date > now.txt\n╌", "curl -X POST https://example.test/upload\n╌"))).toBe("taken");
});

test("before the press: a dialog dismissed while it settles is gone, and nothing is pressed", async () => {
  const plain = plainOf(screen("worktree-trust-2.1.354"));
  const { pane, exec } = fakePane(screen("idle"));
  pane.frames.push(plain);
  expect(await chooseFast(exec, screenDialogOf(plain)!, "decline")).toBe("gone");
  expect(pane.keys).toEqual([]);
});

test("after the press: blank frames, however many alike, and the same dialog wrapped otherwise are never taken", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  const blank = fakePane(perm, (_keys, pane) => { pane.shown = "\n".repeat(40); });
  expect(await chooseFast(blank.exec, read, "1")).toBe("not-taken");
  expect(blank.pane.keys).toHaveLength(1);
  // A resized window wraps the same question otherwise: still that dialog, not another one.
  const rewrapped = perm.replace("Write current date to now.txt", "Write current date\n   to now.txt");
  expect(screenDialogOf(rewrapped)).toBeDefined();
  expect(sameScreenDialog(screenDialogOf(rewrapped)!, read)).toBe(false);
  expect(sameAsked(screenDialogOf(rewrapped)!, read)).toBe(true);
  const resized = fakePane(perm, (_keys, pane) => { pane.shown = rewrapped; });
  expect(await chooseFast(resized.exec, read, "1")).toBe("not-taken");
  expect(resized.pane.keys).toHaveLength(1);
});

test("after the press: taken once the input box is back or another whole dialog holds still; a torn frame, a miss or the same dialog is not taken", async () => {
  const perm = screen("perm");
  const read = screenDialogOf(perm)!;
  // Another dialog follows, drawn whole: taken, with no second press.
  const next = fakePane(perm, (_keys, pane) => { pane.shown = perm.replace("date > now.txt\n╌", "rm -rf build\n╌"); });
  expect(await chooseFast(next.exec, read, "1")).toBe("taken");
  expect(next.pane.keys).toEqual([["-l", "1"]]);
  // One without its footer (this capture of the plan prompt ends at its options) is not yet a successor.
  const unfinished = fakePane(perm, (_keys, pane) => { pane.shown = screen("plan"); });
  expect(await chooseFast(unfinished.exec, read, "1")).toBe("not-taken");
  // A torn frame, then the same dialog again: not taken.
  const torn = fakePane(perm, (_keys, pane) => { pane.frames.push(perm.split("\n").slice(0, 3).join("\n")); });
  expect(await chooseFast(torn.exec, read, "1")).toBe("not-taken");
  expect(torn.pane.keys).toHaveLength(1);
  // Nothing readable after the press: not taken, and not pressed blind again.
  const blind = fakePane(perm, (_keys, pane) => { pane.frames.push(...Array<undefined>(20).fill(undefined)); });
  expect(await chooseFast(blind.exec, read, "1")).toBe("not-taken");
  expect(blind.pane.keys).toHaveLength(1);
  // The press itself failing may still have delivered the key: not taken, never "not pressed".
  const failed = fakePane(perm);
  failed.pane.failKeys = true;
  expect(await chooseFast(failed.exec, read, "1")).toBe("not-taken");
  // Esc is pressed once too, and reported when the notice stays.
  const raw = screen("classifier-billing-2.1.354");
  const stays = fakePane(raw, () => {});
  expect(await chooseFast(stays.exec, screenDialogOf(plainOf(raw))!, "cancel")).toBe("not-taken");
  expect(stays.pane.keys).toEqual([["Escape"]]);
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

test("a hold that lands while the screen is read sends no key: the guard is asked right before each key, the arrow and Enter included", async () => {
  // Held after a few looks at the screen (settling, then the look right before the key): no key goes.
  const perm = screenDialogOf(screen("perm"))!;
  const { pane, exec } = fakePane(screen("perm"));
  let looks = 0;
  pane.view = () => { looks++; return screen("perm"); };
  expect(await chooseOnScreen(exec, perm, "1", { settleMs: 1, lookMs: 1, sleep: Bun.sleep }, () => looks < 3)).toBe("fenced");
  expect(pane.keys).toEqual([]);
  // The trust menu: the arrow went, then the hold: no Enter.
  const raw = screen("first-run-trust-2.1.323");
  const trust = screenDialogOf(plainOf(raw))!;
  const menu = trustMenu(plainOf(raw));
  const moving = fakePane(menu.no, trustReact(menu));
  expect(await chooseOnScreen(moving.exec, trust, "trust", { settleMs: 1, lookMs: 1, sleep: Bun.sleep }, () => moving.pane.keys.length === 0)).toBe("fenced");
  expect(moving.pane.keys).toEqual([["Down"]]);
  // Held while the runtime readies the key's command (after the adapter's own check): the runtime's guard, asked
  // right before it spawns the command, sends nothing, and the choice is fenced.
  let readying = false;
  const late = fakePane(screen("perm"));
  const runtime: Exec = async (argv, stdin, guard) => {
    if (argv[1] === "send-keys") { readying = true; if (guard && !guard()) return { ok: false, output: "", fenced: true }; }
    return late.exec(argv, stdin);
  };
  expect(await chooseOnScreen(runtime, perm, "1", { settleMs: 1, lookMs: 1, sleep: Bun.sleep }, () => !readying)).toBe("fenced");
  expect(late.pane.keys).toEqual([]);
  // Not held: as ever.
  const free = fakePane(screen("perm"));
  expect(await chooseOnScreen(free.exec, perm, "1", { settleMs: 1, lookMs: 1, sleep: Bun.sleep }, () => true)).toBe("taken");
});
