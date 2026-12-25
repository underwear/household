import type { AgentEvent } from "../core/agent-events";
import { describeSubject } from "../core/egress";
import { RotatingLog, type Rotation } from "./log-files";
import type { ProxyLogEntry } from "./proxy-server";

export type HouseholdEvent =
  | { ts: string; type: "daemon"; level: "info" | "warn" | "error"; message: string }
  | ({ type: "proxy" } & ProxyLogEntry)
  | { ts: string; type: "agent"; house: string; pet: string; event: AgentEvent };

/** events.jsonl rotates past 32 MiB and keeps three old files (events.jsonl.1 newest): 128 MiB of history at most. */
export const EVENT_LOG_ROTATION: Rotation = { maxBytes: 32 * 1024 * 1024, keep: 3 };

/** The unified event log: one JSONL file for machines, one human line per event for the terminal. */
export class EventLog {
  private readonly file: RotatingLog;
  /** What every line is redacted with besides what its writer took out (the plugins' marked values), once set. */
  private redaction: ((text: string) => string) | undefined;

  constructor(
    path: string,
    private readonly print: (line: string) => void,
    rotation = EVENT_LOG_ROTATION,
  ) {
    this.file = new RotatingLog(path, rotation);
  }

  /** From now on every line's text also goes through `redact` (a cached redactor: called once per text field). */
  redactWith(redact: (text: string) => string): void {
    this.redaction = redact;
  }

  /** `event` with each of its texts redacted (`redactWith`); a text that cannot be is withheld. */
  private redacted(event: HouseholdEvent): HouseholdEvent {
    const redact = this.redaction;
    if (!redact) return event;
    const walk = (value: unknown, depth: number): unknown => {
      if (typeof value === "string") { try { return redact(value); } catch { return "(withheld: it could not be redacted)"; } }
      if (!value || typeof value !== "object" || depth > 8) return value;
      if (Array.isArray(value)) return value.map((each) => walk(each, depth + 1));
      return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, walk(each, depth + 1)]));
    };
    return walk(event, 0) as HouseholdEvent;
  }

  append(given: HouseholdEvent): void {
    const event = this.redacted(given);
    this.file.append(`${JSON.stringify(event)}\n`);
    this.print(formatEvent(event));
  }

  info(message: string): void {
    this.append({ ts: new Date().toISOString(), type: "daemon", level: "info", message });
  }

  /** Something kept or ignored the owner may want to look at, which stops nothing (a config section this build doesn't use). */
  warn(message: string): void {
    this.append({ ts: new Date().toISOString(), type: "daemon", level: "warn", message });
  }

  error(message: string): void {
    this.append({ ts: new Date().toISOString(), type: "daemon", level: "error", message });
  }

  /** As `info`, written without holding up the caller (`RotatingLog.appendAsync`). */
  infoAsync(message: string): Promise<void> {
    return this.daemonAsync("info", message);
  }

  /** As `error`, written without holding up the caller (`RotatingLog.appendAsync`). */
  errorAsync(message: string): Promise<void> {
    return this.daemonAsync("error", message);
  }

  private async daemonAsync(level: "info" | "error", message: string): Promise<void> {
    const event = this.redacted({ ts: new Date().toISOString(), type: "daemon", level, message });
    this.print(formatEvent(event));
    await this.file.appendAsync(`${JSON.stringify(event)}\n`);
  }

  agent(house: string, pet: string, event: AgentEvent): void {
    this.append({ ts: new Date().toISOString(), type: "agent", house, pet, event });
  }
}

export function formatEvent(event: HouseholdEvent): string {
  // Proxy fields come straight from a container: never let them drive the terminal or fake a log line.
  return escapeControls(`${new Date(event.ts).toLocaleTimeString("en-GB")} ${describe(event)}`);
}

function describe(event: HouseholdEvent): string {
  if (event.type === "daemon") return `${event.level === "error" ? "ERROR " : event.level === "warn" ? "WARN  " : ""}${event.message}`;
  if (event.type === "agent") return `BOT   ${event.house}/${event.pet} ${describeAgent(event.event)}`;
  const who = event.subject ? describeSubject(event.subject) : "unknown";
  const why = event.reason ? ` (${event.reason})` : "";
  if (event.kind === "request") {
    const swapped = event.swapped ? " credential filled in" : "";
    return `HTTP  ${who} ${event.source} ${event.method} ${event.target} → ${event.status}${swapped}${why}`;
  }
  const intercepted = event.intercepted ? " (intercepted)" : "";
  return `${event.verdict.padEnd(5)} ${who} ${event.source} ${event.method} ${event.target}${intercepted}${repeats(event)}${why}`;
}

/** How many more times a deny came, folded into its line (`ConnectLogEntry.repeated`), and how long they went on. */
export function repeats(event: { repeated?: { count: number; since: string; last?: string } }): string {
  if (!event.repeated) return "";
  const { count, since, last } = event.repeated;
  const seconds = Math.round((Date.parse(last ?? since) - Date.parse(since)) / 1000);
  const span = !Number.isFinite(seconds) ? "" : seconds < 60 ? ` in ${Math.max(seconds, 1)} s` : ` in ${Math.round(seconds / 60)} min`;
  return ` ×${count} more${span}`;
}

/** Agent text on one line, cut short: the JSONL keeps it whole. */
const oneLine = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
};

export function describeAgent(event: AgentEvent): string {
  switch (event.kind) {
    case "session-started":
      return `session ${event.continues ? "goes on" : "started"}${event.model ? ` (${oneLine(event.model)})` : ""}`;
    case "prompt-accepted":
      return `prompt accepted: ${oneLine(event.text)}`;
    case "tool-started":
      return `tool ${oneLine(event.tool)}: ${oneLine(event.summary)}`;
    case "tool-finished":
      return `tool ${oneLine(event.tool)} ${event.failed ? "failed" : "done"}${event.ms === undefined ? "" : ` (${event.ms} ms)`}`;
    case "tool-review":
      return `auto reviewer: ${event.status}${event.call ? ` (${oneLine(event.call)})` : ""}`;
    case "dialog-opened":
      return `dialog open (${event.dialog}): ${oneLine(event.summary)}`;
    case "dialog-closed":
      return "dialog closed";
    case "dialog-hint":
      return `dialog maybe on screen: ${oneLine(event.summary)}`;
    case "notification":
      return `notification: ${oneLine(event.text)}`;
    case "turn-finished":
      return `answer: ${oneLine(event.text)}`;
    case "turn-failed":
      return `turn failed: ${oneLine(event.error)}`;
  }
}

/** `escapeControls` of each line of `text`, its line breaks kept: what a terminal is given of a message or a log line. */
export const printableLines = (text: string): string => escapeControls(text, "\n");

/**
 * `printableLines` with its tabs kept too, and a CRLF line break as a line break: what a terminal is given of a file or
 * a log a bot, its VM or a third party wrote (a script, a skill file, a harness's screen, a VM's log). A lone CR, ESC
 * and every other control still shows as its code, so nothing in it moves the cursor, recolours, hides or forges text,
 * or reaches the terminal's clipboard.
 */
export const printableText = (text: string): string => escapeControls(text.replace(/\r\n/g, "\n"), "\n\t");

/**
 * Replaces C0/C1 controls (newline, ESC, …) and format characters (bidi overrides, zero-width) with escapes; those in
 * `keep` (`"\n"`, `"\n\t"`) stay as they are, and so does a zero-width joiner inside an emoji sequence (`joinsEmoji`).
 */
export function escapeControls(text: string, keep = ""): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu, (c, at: number) => {
    if (keep.includes(c) || (c === ZWJ && joinsEmoji(text, at))) return c;
    const code = c.codePointAt(0)!;
    return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
  });
}

const ZWJ = "\u200d";
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
/** What may stand between a pictograph and its joiner: the emoji presentation selector, a skin tone. */
const isEmojiMark = (point: string) => point === "\ufe0f" || (point.codePointAt(0)! >= 0x1f3fb && point.codePointAt(0)! <= 0x1f3ff);

/** The code point that ends just before `end` in `text`, and where it starts. */
function pointBefore(text: string, end: number): [string, number] | undefined {
  if (end <= 0) return undefined;
  const start = end >= 2 && /[\udc00-\udfff]/.test(text[end - 1]!) && /[\ud800-\udbff]/.test(text[end - 2]!) ? end - 2 : end - 1;
  return [text.slice(start, end), start];
}

/**
 * The joiner at `at` sits between two pictographs (past the one before's selector or skin tone): it makes one emoji of
 * them (👨‍👩‍👧) and hides nothing, so it is kept, as `visible()` keeps it on an approval card. Anywhere else it shows as
 * its code.
 */
function joinsEmoji(text: string, at: number): boolean {
  const after = text.codePointAt(at + 1);
  if (after === undefined || !PICTOGRAPH.test(String.fromCodePoint(after))) return false;
  let before = pointBefore(text, at);
  while (before && isEmojiMark(before[0])) before = pointBefore(text, before[1]);
  return before !== undefined && PICTOGRAPH.test(before[0]);
}
