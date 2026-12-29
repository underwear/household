import type { CommitGuard, DescribedHarness, Exec, HarnessDriver, HarnessKeyKind, HarnessSourceUse, HouseholdPlugin, PluginContext, ScreenChoice, ScreenDialog, SendResult, SubmissionWait } from "../../plugin-api/index.ts";
import { HOME } from "./actions.ts";
import { readAnthropicAllowance } from "./allowance.ts";
import { answerFor, askOf } from "./dialogs.ts";
import { translateHook } from "./translate.ts";
import { sameAsked, sameScreenDialog, screenDialogComplete, screenDialogOf, screenDialogRegion, showsMore, trustSelection, unnumberedKeys } from "./screen-dialog.ts";

/*
 * The Claude Code harness (p6-design.md §2, §3.3): interactive Claude Code in tmux session `main` of its bot's VM,
 * bypass mode, no first-run dialogs. What it declares is `describe`'s (`CLAUDE_CODE`); its driver, which talks to the
 * session through the exec handle it is given, is `activate`'s, its waits on `ctx.timers`. Its image is `./image`
 * (guest files only: nothing here imports from it). Its manifest names its files, the variables it sets, its keys' hosts.
 */

/** How the driver waits between looks at its session: `ctx.timers.sleep`, which ends with the plugin. */
export type Sleep = (ms: number) => Promise<void>;

/**
 * Placeholder in the shape of a `claude setup-token` OAuth token (a subscription's). Claude Code sends it as
 * `Authorization: Bearer …` to api.anthropic.com; the gateway swaps in the real token there.
 */
export const PLACEHOLDER_TOKEN = `sk-ant-oat01-household-placeholder-${"x".repeat(71)}AA`;
/**
 * Placeholder in the shape of an Anthropic API key. Claude Code sends it as `x-api-key`; the gateway swaps in the
 * real key. The entrypoint approves it in ~/.claude.json on every start (its last 20 characters), so no "use this
 * API key?" dialog, also in a home from before.
 */
export const PLACEHOLDER_API_KEY = `sk-ant-api03-household-placeholder-${"x".repeat(71)}AA`;

const ANTHROPIC = "api.anthropic.com";
/** Where claude calls the account's claude.ai connectors (`/v1/mcp/<server>`), on the same token. */
const MCP_PROXY = "mcp-proxy.anthropic.com";

const BEARER = { header: "authorization", prefix: "Bearer " } as const;

/**
 * The Anthropic keys it runs on, by their values: a subscription's OAuth token (`claude setup-token`'s: inference only),
 * or an API key. A sign-in Household holds is `SIGNIN_USE`.
 */
const KEY_KINDS: HarnessKeyKind[] = [
  { provider: "anthropic", kind: "subscription", match: { prefix: "sk-ant-oat" }, env: { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN }, wire: [{ target: ANTHROPIC, ...BEARER }], help: "from `claude setup-token`" },
  { provider: "anthropic", kind: "API key", match: { prefix: "sk-ant-api" }, env: { ANTHROPIC_API_KEY: PLACEHOLDER_API_KEY }, wire: [{ target: ANTHROPIC, header: "x-api-key", prefix: "" }] },
];

/**
 * The scopes of a Claude sign-in Household holds (the sign-in source's `SIGNIN_SCOPES`, which a test holds this equal
 * to): a fixed literal beside the placeholder (p6-design.md A.1), the same for every account.
 */
export const SIGNIN_SCOPES = "user:inference user:mcp_servers";

/**
 * A sign-in Household holds (credential source `claude-signin`, by its id), connectors and all. A token from the env has
 * no scopes claude can read: it is told the sign-in's, so it loads the connectors. The connectors' proxy gets the token
 * only for a bot that turned them on (core/agent.ts placedKeyUse).
 */
const SIGNIN_USE: HarnessSourceUse = {
  source: "claude-signin", kind: "sign-in", accountConnectors: true, withoutToken: "empty",
  env: () => ({ CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN, CLAUDE_CODE_OAUTH_SCOPES: SIGNIN_SCOPES }),
  wire: [{ target: ANTHROPIC, ...BEARER }], connectorWire: [{ target: MCP_PROXY, ...BEARER }],
};

/**
 * Claude's whole-paste transport envelope: a prompt pasted whole may come back as `<pasted_content id="…">…</pasted_content>`,
 * the id possibly repeated on the closing tag. Only a complete, matching pair is unwrapped; content tags never are.
 */
const PASTE_ENVELOPE = /^<pasted_content id=(["'])([^"']+)\1>([\s\S]*)<\/pasted_content(?: id=\1\2\1)?>$/;

/** The limit of its PermissionRequest hook (claude-settings.json's `timeout`, in seconds): how long a dialog may wait. */
const PERMISSION_HOOK_TIMEOUT_S = 1860;

const PANE = "=main:0.0";
const CAPTURE = ["tmux", "capture-pane", "-p", "-e", "-t", PANE];

// First-run overlays can occupy the area below an otherwise drawn input box. Never scan the
// transcript or the draft for these phrases: a person may legitimately quote any of them.
const FIRST_RUN = [
  "Do you trust the files in this folder", "Select login method", "Bypass Permissions mode",
  "Make auto mode your default", "Teach auto mode about your environment?", "Choose the text style",
  "Detected a custom API key",
];

/**
 * The input box: `❯` lines between two full-width rules. Every dialog (question, permission, plan, form) takes
 * its place, so its absence is the dialog marker (claude 2.1.296 screens in test/agent-adapters). Past prompts are not
 * between rules; a dialog's own menu line under a rule (`❯ 4. Chat about this`) has none below it.
 */
const INPUT_BOX = /^─{20,}\n❯([^]*?)\n─{20,}$/m;

/**
 * What an empty input box of Claude Code's looks like: nothing, or only its own ghost text, which is never typed. That
 * is how it draws every placeholder and hint of its own, whatever the words: "Press up to edit queued messages" while
 * queued messages wait, `Try "…"` at a start, "Once fixed, send a message" after an API error (a gateway's refusal, a
 * lapsed sign-in), a suggested next prompt. Ghost text is dim, or in its muted grays (`GHOST_GRAYS`, the 256-colour ones;
 * `GHOST_BRIGHT_BLACK`, the basic one); a person's text, the same words too, is drawn plain.
 */
const GHOST_GRAYS = [242, 244, 246];
const GHOST_BRIGHT_BLACK = 90;
const plainScreen = (screen: string) => screen.replace(/\x1b\[[0-9;]*m/g, "");

/** What the input box holds (`""`: empty, its ghost text too), or undefined when no input box is on screen: a dialog is. */
export function inputBox(screen: string): string | undefined {
  // Keep attributes long enough to distinguish ghost text from someone typing the same words.
  const plain = plainScreen(screen);
  const match = INPUT_BOX.exec(plain);
  if (match && FIRST_RUN.some(dialog => plain.slice(match.index + match[0].length).includes(dialog))) return undefined;
  const typed = match?.[1]!.trim();
  const firstLine = match ? plain.slice(0, match.index).split("\n").length : 0;
  const rawInput = match ? screen.split("\n").slice(firstLine, firstLine + match[1]!.split("\n").length).join("\n") : "";
  if (typed && ghostInput(rawInput)) return "";
  return typed;
}

/** All of it ghost text (above): dim or muted. tmux's reverse-video cursor can split its first letter from the rest. */
function ghostInput(raw: string): boolean {
  let dim = false, muted = false, prompt = false, first = true, seen = false;
  for (const token of raw.matchAll(/\x1b\[([0-9;]*)m|([^\x1b])/gu)) {
    if (token[1] !== undefined) {
      const codes = token[1].split(";").map(Number);
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code === 0) { dim = false; muted = false; }
        else if (code === 2) dim = true;
        else if (code === 22) dim = false;
        else if (code === 39 || (code! >= 30 && code! <= 37) || (code! >= 90 && code! <= 97)) muted = code === GHOST_BRIGHT_BLACK;
        else if (code === 38 || code === 48) {
          if (codes[i + 1] === 5) { if (code === 38) muted = GHOST_GRAYS.includes(codes[i + 2]!); i += 2; }
          else if (codes[i + 1] === 2) { if (code === 38) muted = false; i += 4; }
        }
      }
      continue;
    }
    const char = token[2]!;
    if (!prompt) { if (char === "❯") prompt = true; continue; }
    if (/\s/u.test(char)) continue;
    if (first) { first = false; continue; }
    seen = true;
    if (!dim && !muted) return false;
  }
  return seen;
}

/** claude's status line while it works on a turn. */
const WORKING = "esc to interrupt";
/** Only the footer describes the current turn; the transcript and draft may quote the same words. */
function footer(screen: string): string {
  const plain = plainScreen(screen);
  const box = INPUT_BOX.exec(plain);
  return box === null ? "" : plain.slice(box.index + box[0].length);
}
const working = (screen: string) => footer(screen).includes(WORKING);
// This temporary hint replaces the status footer even during a running turn. It cannot prove idle,
// but it is not proof of a working turn either (interrupt must not press Escape solely for this hint).
const idleUncertain = (screen: string) => footer(screen).includes("paste again to expand");
const nativeIdle = (screen: string) => !working(screen) && !idleUncertain(screen);
/** After Escape, claude shows it waits for input within this many looks, this far apart. */
const STOP_LOOKS = 10;
const STOP_LOOK_MS = 300;

/** Waiting for input: no turn going on, and its input box on screen (no dialog); undefined when it is not. */
function idleBox(screen: string | undefined): string | undefined {
  return screen === undefined || working(screen) ? undefined : inputBox(screen);
}

/**
 * Escape, once, and only on a claude that works (never Ctrl-C: a third in a row closes it), after leaving tmux's
 * copy mode (a scrolled pane would take the key, and its screen is not claude's): then it should show it waits
 * for input.
 */
async function interrupt(sleep: Sleep, exec: Exec, still: CommitGuard = () => true): Promise<{ status: "stopped" | "idle" | "failed" | "fenced"; leftover?: string }> {
  const mode = await exec(["tmux", "display-message", "-p", "-t", PANE, "#{pane_in_mode}"]);
  if (mode.ok && mode.output.trim() === "1") {
    if (!still()) return { status: "fenced" };
    if ((await exec(["tmux", "send-keys", "-t", PANE, "-X", "cancel"], undefined, still, { writes: true })).fenced) return { status: "fenced" };
  }
  const before = await screen(exec);
  if (before === undefined) return { status: "failed" };
  if (idleBox(before) !== undefined) return { status: "idle" };
  // Asked right before the key, after every read: one held meanwhile gets none.
  if (!still()) return { status: "fenced" };
  // The guard goes with the key too: the runtime asks it right before it spawns the command (after its own waits).
  const escape = await exec(["tmux", "send-keys", "-t", PANE, "Escape"], undefined, still, { writes: true });
  if (escape.fenced) return { status: "fenced" };
  if (!escape.ok) return { status: "failed" };
  for (let look = 0; look < STOP_LOOKS; look++) {
    await sleep(STOP_LOOK_MS);
    const box = idleBox(await screen(exec));
    if (box !== undefined) return { status: "stopped", ...(box ? { leftover: box } : {}) };
  }
  return { status: "failed" };
}

/**
 * How long `choose` waits and looks: a dialog must be drawn the same twice `settleMs` apart before a key goes to it.
 * `sleep`: how it waits.
 */
export interface ChooseTiming { settleMs: number; lookMs: number; sleep: Sleep }
const timing = (sleep: Sleep): ChooseTiming => ({ settleMs: 300, lookMs: 200, sleep });
/** Bounds, in looks: settling (about 3 s), the trust menu's highlight moving, and the dialog going (about 2 s). */
const SETTLE_LOOKS = 10;
const HIGHLIGHT_LOOKS = 10;
const OUTCOME_LOOKS = 10;

/** One look at the pane: whether the input box is there, else the dialog it shows (and its own lines), if any. */
type Look = { plain: string; box: boolean; dialog?: ScreenDialog; region?: string; complete?: boolean };
async function look(exec: Exec): Promise<Look | undefined> {
  const raw = await screen(exec);
  if (raw === undefined) return undefined;
  const plain = plainScreen(raw), box = inputBox(raw) !== undefined;
  const dialog = box ? undefined : screenDialogOf(plain);
  return { plain, box, ...(dialog ? { dialog, region: screenDialogRegion(plain)!, complete: screenDialogComplete(plain) } : {}) };
}
/** That very dialog, character for character: a key may go to it. */
const showing = (seen: Look | undefined, dialog: ScreenDialog) => !!seen?.dialog && sameScreenDialog(seen.dialog, dialog);
async function paneFree(exec: Exec): Promise<boolean> {
  const mode = await exec(["tmux", "display-message", "-p", "-t", PANE, "#{pane_in_mode}"]);
  return mode.ok && mode.output.trim() === "0";
}

/**
 * Watches whether `dialog` has gone, one look after another: at once when the input box is back, or when two looks
 * in a row show the same other dialog, drawn whole (its footer there) and showing something this one did not (a
 * question or an option of its own). A miss, a blank, torn, partly drawn or unknown frame, or this dialog redrawn,
 * wrapped otherwise or with options blanked tells nothing, however often it repeats.
 */
function goneWatch(dialog: ScreenDialog) {
  let other: ScreenDialog | undefined;
  return (seen: Look | undefined): boolean => {
    if (seen?.box) return true;
    const next = seen?.dialog && seen.complete && showsMore(seen.dialog, dialog) ? seen.dialog : undefined;
    const twice = !!next && !!other && sameAsked(next, other);
    other = next;
    return twice;
  };
}

/**
 * Presses `key` on `dialog`, once, and says whether Claude took it. Claude drops keys that reach a dialog in the
 * moment it is first drawn, and tmux taking a key is no proof that Claude did; a key pressed twice could answer
 * the next dialog, which the bot may arrange. So: wait until the dialog's own lines are drawn the same on two looks
 * apart, check copy mode, read, press; on the trust menu, send the arrow alone and Enter only once the highlight
 * sits on the owner's option. Taken only when the input box is back or another dialog holds; still drawn, or
 * nothing conclusive, is not taken. Gone before anything was pressed is `gone`. Nothing is ever pressed again.
 * `still` is asked right before each key, after every read: refused, nothing more is pressed (`fenced`).
 */
export async function chooseOnScreen(exec: Exec, dialog: ScreenDialog, key: string, timing: ChooseTiming, still: CommitGuard = () => true): Promise<ScreenChoice> {
  if (!dialog.options.some(option => option.key === key)) return "not-pressed";
  // Settled: that dialog, its own lines drawn the same on two looks `settleMs` apart.
  const goneBefore = goneWatch(dialog);
  let before = await look(exec);
  for (let settle = 0; ; settle++) {
    if (goneBefore(before)) return "gone";
    if (settle === SETTLE_LOOKS) return "not-pressed";
    await timing.sleep(timing.settleMs);
    const again = await look(exec);
    if (showing(again, dialog) && showing(before, dialog) && again!.region === before!.region) break;
    before = again;
  }
  // Copy mode, then the screen, then the key: nothing slow in between.
  if (!(await paneFree(exec))) return "not-pressed";
  const now = await look(exec);
  if (now?.box) return "gone";
  if (!now || !showing(now, dialog)) return "not-pressed";
  const unnumbered = unnumberedKeys(now.plain, key);
  let confirm = unnumbered ?? (/^\d$/.test(key) ? ["-l", key] : undefined);
  if (!confirm) return "not-pressed";
  const [arrow, enter] = unnumbered?.length === 2 ? unnumbered : [];
  if (arrow && enter) {
    // The trust menu: the arrow alone, then Enter only once `❯` sits on the owner's option of that very dialog.
    if (!still()) return "fenced";
    const moved = await exec(["tmux", "send-keys", "-t", PANE, arrow], undefined, still, { writes: true });
    if (moved.fenced) return "fenced";
    if (!moved.ok) return "not-taken";
    confirm = [enter];
    const goneMoving = goneWatch(dialog);
    for (let at = 0; ; at++) {
      if (at === HIGHLIGHT_LOOKS) return "not-taken";
      await timing.sleep(timing.lookMs);
      if (!(await paneFree(exec))) return "not-taken";
      const moved = await look(exec);
      // Gone before Enter (dismissed in the terminal, say): the arrow answers nothing, so nothing was answered.
      if (goneMoving(moved)) return "gone";
      if (showing(moved, dialog) && trustSelection(moved!.plain) === key) break;
    }
  }
  // A failed exec may still have delivered the key: from here on, never "not pressed".
  if (!still()) return "fenced";
  const confirmed = await exec(["tmux", "send-keys", "-t", PANE, ...confirm], undefined, still, { writes: true });
  if (confirmed.fenced) return "fenced";
  if (!confirmed.ok) return "not-taken";
  const goneAfter = goneWatch(dialog);
  for (let at = 0; at < OUTCOME_LOOKS; at++) {
    await timing.sleep(timing.lookMs);
    if (goneAfter(await look(exec))) return "taken";
  }
  return "not-taken";
}

/** Ready: an empty input box (no first-run dialog in its place), whatever permission mode its footer shows. */
export function isClaudeReady(screen: string): boolean {
  return inputBox(screen) === "";
}

/** Control characters would act as keys, e.g. ESC [201~ ends the bracketed paste and types the rest. */
const typeable = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

async function screen(exec: Exec): Promise<string | undefined> {
  const result = await exec(CAPTURE);
  return result.ok ? result.output : undefined;
}

/**
 * load-buffer + paste-buffer + Enter: multi-line text arrives intact (tmux experiment, 31.10). Pastes only into
 * an empty input box, so it never joins someone's typing or an earlier message left unsent, and presses Enter
 * only if the box is still there and the caller agrees: a dialog opening meanwhile would take the Enter.
 */
async function paste(sleep: Sleep, exec: Exec, text: string, canSubmit: () => boolean, wait?: SubmissionWait): Promise<SendResult> {
  const mode = await exec(["tmux", "display-message", "-p", "-t", PANE, "#{pane_in_mode}"]);
  if (!mode.ok || mode.output.trim() !== "0") return { status: "refused", reason: "the terminal is in copy mode or unavailable" };
  const before = await screen(exec);
  if (before === undefined) return { status: "refused", reason: "cannot read the session" };
  const box = inputBox(before);
  if (box === undefined) return { status: "refused", reason: "a dialog is on screen", blockedBy: "dialog" };
  if (box !== "") return { status: "refused", reason: "the input box is not empty" };
  if (!canSubmit()) return { status: "refused", reason: "submission is no longer allowed" };
  if (!(await exec(["tmux", "load-buffer", "-b", "household", "-"], typeable(text))).ok) {
    return { status: "refused", reason: "load-buffer failed" };
  }
  // Every key and the paste write to the input (`writes`); load-buffer only fills tmux's buffer. Once the paste ran, the
  // text may sit in the box: a refusal after it leaves the send `stuck`, never retried.
  if (!(await exec(["tmux", "paste-buffer", "-p", "-d", "-b", "household", "-t", PANE], undefined, undefined, { writes: true })).ok) {
    return { status: "stuck", reason: "paste-buffer failed" };
  }
  await sleep(300); // let the TUI take the paste before Enter
  if (wait?.accepted()) return { status: "sent" };
  const initial = await screen(exec);
  if (initial === undefined) return { status: "stuck", reason: "cannot read the session after the paste; no Enter" };
  let after: string = initial;
  const draft = inputBox(after);
  if (draft === undefined) return { status: "stuck", reason: "the input box was gone after the paste (a dialog?), so no Enter" };
  const marker = /^\[Pasted text #\d+(?: \+(\d+) lines)?\]$/.exec(draft);
  const expected = typeable(text);
  // Claude indents continuation rows by two spaces and may wrap within a word or consume a space at
  // a word boundary. Preserve whitespace inside each row; only row boundaries may represent a soft wrap.
  const rows = draft.split("\n").map((row, i) => (i > 0 && row.startsWith("  ") ? row.slice(2) : row).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const literal = new RegExp(`^${rows.join("(?:\\n|[ \\t]*)")}$`, "u").test(expected.trim());
  if (wait && !literal && !(marker && Number(marker[1] ?? 0) === expected.split("\n").length - 1)) {
    return { status: "stuck", reason: "the input does not match the pasted message; no Enter" };
  }
  for (;;) {
    // A native background-task result can start a main turn between paste and Enter. Keep this send in
    // flight until it ends: returning stuck would strand the draft, and retrying send would paste twice.
    if (wait?.accepted()) return { status: "sent" };
    if (!canSubmit() || (wait && !nativeIdle(after))) {
      if (!wait?.canWait()) return { status: "stuck", reason: "submission was blocked after the paste; no Enter" };
      if (!draft) return { status: "stuck", reason: "cannot identify the pasted draft while waiting; no Enter" };
      await sleep(100);
      if (wait.accepted()) return { status: "sent" };
      const current = await screen(exec);
      if (current === undefined) return { status: "stuck", reason: "cannot read the session while waiting to submit; no Enter" };
      if (inputBox(current) !== draft) return { status: "stuck", reason: "the pasted draft changed while waiting to submit; no Enter" };
      after = current;
      if (nativeIdle(after)) {
        let changed = false;
        await wait.recoverIdle(async () => {
          const fresh = await screen(exec);
          changed = fresh === undefined || inputBox(fresh) !== draft;
          if (!changed) after = fresh!;
          return !changed && nativeIdle(after);
        });
        if (wait.accepted()) return { status: "sent" };
        if (changed) return { status: "stuck", reason: "the pasted draft changed while recovering idle; no Enter" };
      }
      continue;
    }
    const afterMode = await exec(["tmux", "display-message", "-p", "-t", PANE, "#{pane_in_mode}"]);
    if (!afterMode.ok || afterMode.output.trim() !== "0") return { status: "stuck", reason: "the terminal changed after the paste, so no Enter" };
    if (wait) {
      if (wait.accepted()) return { status: "sent" };
      const latest = await screen(exec);
      if (wait.accepted()) return { status: "sent" };
      if (latest === undefined || inputBox(latest) !== draft) return { status: "stuck", reason: "the pasted draft changed before submission; no Enter" };
      after = latest;
      if (!nativeIdle(after)) continue;
    }
    if (!canSubmit()) continue;
    const enter = await exec(["tmux", "send-keys", "-t", PANE, "Enter"], undefined, undefined, { writes: true });
    return enter.ok ? { status: "sent" } : { status: "stuck", reason: "send-keys failed after the paste" };
  }
}

/** What claude is told about its own tools, after Household's instructions: its person reads each Bash call's description as what it is busy with. */
export const BASH_DESCRIPTIONS = "- Give every Bash call a short `description` of what you are doing, in your human's language: they read it as what you are busy with.";

/** Claude Code's aliases for the latest model of each family (`claude --model`). */
const MODELS = ["opus", "sonnet", "haiku", "fable"] as const;

/** Anthropic aliases in pinned Claude Code 2.1.354 (`opus` is Opus 5.6, `sonnet` Sonnet 5.6 on the Anthropic API);
 * native model-config docs checked 2026-12-21.
 * All four current aliases support these levels; ultracode is a workflow switch, not an effort level.
 * https://code.claude.com/docs/en/model-config#adjust-effort-level */
function claudeModelOptions(model: string) {
  if (!(MODELS as readonly string[]).includes(model)) return { id: model, label: model };
  return { id: model, label: model, defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Quick exchanges and small changes" },
      { reasoningEffort: "medium", description: "Day-to-day engineering work with a clear scope" },
      { reasoningEffort: "high", description: "Work where verification and edge cases matter" },
      { reasoningEffort: "xhigh", description: "Deeper reasoning at higher token spend" },
      { reasoningEffort: "max", description: "Deepest reasoning for hard problems" },
    ],
  };
}

/**
 * Claude Code's own knobs a pet may set, beyond model, effort and mode (`pets.<p>.settings`), each an environment
 * variable of 2.1.296.
 */
const SETTINGS = [
  {
    key: "claudeAiConnectors",
    label: "Claude.ai connectors",
    description: "The bot and its sideworkers use the connectors of the Claude account its key signed in to (Drive, Jira…), as that account. Scouts never do.",
    checkbox: true,
    petOnly: true,
    needsAccountConnectors: true,
    options: [{ id: "true", label: "Enabled" }, { id: "false", label: "Disabled" }],
    defaultLabel: "disabled",
  },
  {
    key: "subagentModel",
    label: "Subagent model",
    description: "What claude's subagents (Agent tool, Explore, Plan…) run on.",
    options: MODELS.map((id) => ({ id, label: id })),
    defaultLabel: "the bot's own model",
  },
] as const;

/** `claude --permission-mode` choices (2.1.354 `--help`, as in 2.1.323), as its own screens call them. */
const MODES = [
  { id: "auto", label: "Auto" },
  { id: "manual", label: "Manual" },
  { id: "acceptEdits", label: "Accept edits" },
  { id: "plan", label: "Plan" },
  { id: "bypassPermissions", label: "Bypass permissions" },
  { id: "dontAsk", label: "Don't ask" },
];

/** What the footer says in each mode that shows one (2.1.296); manual and don't ask show none. */
const FOOTERS: Record<string, string> = { auto: "auto mode on", acceptEdits: "accept edits on", plan: "plan mode on", bypassPermissions: "bypass permissions on" };

/**
 * The mode the footer shows is not `mode` (claude started in another: auto is not there for every model, say):
 * what to log; undefined when it is, or the screen cannot tell.
 */
export function modeMismatch(screen: string, mode: string | undefined): string | undefined {
  if (mode === undefined) return undefined;
  screen = plainScreen(screen);
  const shown = Object.entries(FOOTERS).find(([, footer]) => screen.includes(footer))?.[0];
  if (shown === mode || (shown === undefined && FOOTERS[mode] === undefined)) return undefined;
  return `claude runs in ${shown ?? "a mode without a footer (manual?)"}, not ${mode}`;
}

/** What Claude Code declares (`describe`): known without its driver, with no IO. */
export const CLAUDE_CODE: DescribedHarness = {
  name: "claude-code-tmux",
  label: "Claude Code",
  description: "Anthropic's agent. Runs on a Claude subscription or an Anthropic API key.",
  setup: [{
    provider: "anthropic", label: "Claude",
    description: "Your bots run Claude Code. A Claude Pro or Max subscription, or an Anthropic API key.",
    keys: [
      {
        id: "claude-subscription", name: "claude",
        label: "Claude subscription token", description: "One token for a year, nothing to renew. No claude.ai connectors.",
        steps: [
          "Install Claude Code on any computer ([how](https://code.claude.com/docs/en/setup)).",
          "Run `claude setup-token` and sign in with your Claude account in the browser.",
          "Copy the token it prints (`sk-ant-oat01-…`, valid for a year) and paste it here.",
        ],
        field: "Token", placeholder: "sk-ant-oat01-…", prefix: "sk-ant-", wrong: "That does not look like a Claude token (sk-ant-oat01-…).",
      },
      {
        id: "anthropic-api", name: "anthropic",
        label: "Anthropic API key", description: "Pay per use, billed by Anthropic.",
        steps: [
          "Open [API keys in the Claude Console](https://platform.claude.com/settings/keys) and sign in.",
          "Press **Create key** and name it, for example “Household”.",
          "Copy the key (`sk-ant-api03-…`) and paste it here. The Console shows it only once.",
        ],
        field: "API key", placeholder: "sk-ant-api03-…", prefix: "sk-ant-", wrong: "That does not look like an Anthropic API key (sk-ant-api03-…).",
      },
    ],
  }],
  // Where it keeps its files (skills, CLAUDE.md, the one it had before) is its manifest's `files`. Claude Code reads
  // AGENTS.md too (2.1.323 and later), so a project with only AGENTS.md works; the bot keeps CLAUDE.md, where its link
  // already is, rather than moving it again.
  home: HOME,
  models: MODELS,
  modelOptions: claudeModelOptions,
  acceptsReasoningEffort: (model, effort) => claudeModelOptions(model).supportedReasoningEfforts?.some(option => option.reasoningEffort === effort) ?? false,
  defaultModel: "opus",
  modes: { options: MODES, default: "bypassPermissions" },
  settings: SETTINGS,
  // Core reads the answer's headers as a plain record; the reading takes them as Headers.
  allowance: { target: ANTHROPIC, read: (headers) => readAnthropicAllowance(new Headers(headers)) },
  keys: KEY_KINDS,
  accepts: [SIGNIN_USE],
  // Both as core compares them: the envelope's content is compared the same way (trimmed: the rest is normalized).
  sameSubmission: (typed, accepted) => { const paste = PASTE_ENVELOPE.exec(accepted); return paste !== null && typed === paste[3]!.trim(); },
  // claude asks for its account's managed settings on every start, and an account with none gets a 404.
  expectedMisses: [{ status: 404, method: "GET", host: "api.anthropic.com", path: "/api/claude_code/settings" }],
  dialogWaitMs: PERMISSION_HOOK_TIMEOUT_S * 1000,
  credentialHeaders: [{ target: ANTHROPIC, headers: ["authorization", "x-api-key"] }, { target: MCP_PROXY, headers: ["authorization", "x-api-key"] }],
  attach: ["tmux", "attach-session", "-t", "main"],
  terminalSnapshot: ["tmux", "capture-pane", "-p", "-t", "=main:0.0", "-S", "-200"],
};

/** Claude Code's driver (`activate`): its bot's environment, and its session read and typed into through `exec`; `sleep` how it waits. */
export function claudeDriver(sleep: Sleep): HarnessDriver {
  const choose = timing(sleep);
  return {
    name: "claude-code-tmux",
    env: ({ caCertPath, eventsUrl, mcpUrl, instructions, model, mode, reasoningEffort, settings, home, workspace, scout, additionalDirectories }) => ({
      ...(home === undefined ? {} : { HOME: home }),
      HOUSEHOLD_ADDITIONAL_DIRECTORIES: JSON.stringify(additionalDirectories ?? []),
      ...(workspace === undefined ? {} : { HOUSEHOLD_WORKSPACE: workspace }),
      // Household's timer is the only one on claude's permission dialogs (it puts them to the person, then refuses).
      // No official plugin marketplace fetched on every start (downloads.claude.ai, then a git clone from github.com):
      // Household gives a bot its skills, and the allowlist would refuse both.
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: "1",
      CLAUDE_CODE_DISABLE_CRON: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: !scout && settings?.claudeAiConnectors === "true" ? "true" : "false",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      // Fast mode is billed to credits whatever the plan, and nothing in a pet asks for it: no `/fast`, ever.
      CLAUDE_CODE_DISABLE_FAST_MODE: "1",
      // No telemetry, but in auto mode: claude 2.1.323 has no auto-mode classifier without it, and refuses every action.
      ...(mode === "auto" ? {} : { DISABLE_TELEMETRY: "1" }),
      // Setup may use its full five-minute guest limit plus termination grace and transport time.
      MCP_TOOL_TIMEOUT: "330000",
      CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "330000",
      NODE_EXTRA_CA_CERTS: caCertPath,
      HOUSEHOLD_EVENTS_URL: eventsUrl, // read by ./household-hook
      HOUSEHOLD_MCP_URL: mcpUrl, // expanded by claude in ./mcp.json
      HOUSEHOLD_INSTRUCTIONS: `${instructions}\n${BASH_DESCRIPTIONS}`, // appended to the system prompt by ./entrypoint.sh
      HOUSEHOLD_MODEL: model, // claude --model, by ./entrypoint.sh
      ...(reasoningEffort === undefined ? {} : { CLAUDE_CODE_EFFORT_LEVEL: reasoningEffort }),
      ...(settings?.subagentModel === undefined ? {} : { CLAUDE_CODE_SUBAGENT_MODEL: settings.subagentModel }),
      // claude --permission-mode, by ./entrypoint.sh: on every launch (the seed's defaultMode only reaches new homes)
      ...(mode === undefined ? {} : { HOUSEHOLD_PERMISSION_MODE: mode }),
    }),
    async isReady(exec, mode) {
      const { ok, output } = await exec(CAPTURE);
      const ready = ok && isClaudeReady(output);
      const warning = ready ? modeMismatch(output, mode) : undefined;
      return { ready, output: plainScreen(output), ...(warning ? { warning } : {}) };
    },
    translate: translateHook,
    dialogs: { ask: askOf, answer: answerFor },
    async isIdle(exec) { const captured = await screen(exec); return captured !== undefined && !idleUncertain(captured) && idleBox(captured) === ""; },
    send: (exec, text, canSubmit, wait) => paste(sleep, exec, text, canSubmit, wait),
    interrupt: (exec, still) => interrupt(sleep, exec, still),
    async dialogVisible(exec) {
      const shown = await screen(exec);
      return shown === undefined ? undefined : inputBox(shown) === undefined;
    },
    screenDialog: {
      async read(exec) {
        const shown = await screen(exec);
        return shown === undefined || inputBox(shown) !== undefined ? undefined : screenDialogOf(plainScreen(shown));
      },
      choose: (exec, dialog, key, still) => chooseOnScreen(exec, dialog, key, choose, still),
    },
  };
}

/** The plugin: its harness as described, and its driver as each activation makes it, waiting on that activation's timers. */
const plugin: HouseholdPlugin = {
  describe: () => ({ harnesses: [CLAUDE_CODE] }),
  activate: (ctx: PluginContext) => ({ harnesses: [claudeDriver((ms) => ctx.timers.sleep(ms))] }),
};
export const { describe, activate } = plugin;
