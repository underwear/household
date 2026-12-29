import { expectedMiss, type ExpectedMiss } from "../core/agent";
import type { Subject } from "../core/egress";
import { formatCursor, parseCursor } from "../core/log-cursor";
import { describeAgent, escapeControls, EVENT_LOG_ROTATION, repeats, type HouseholdEvent } from "../infra/event-log";
import { readBackward, readForward, type FileLine } from "../infra/log-files";
import { WEBSOCKET_REFUSED } from "../infra/mitm-server";

/** Where a line of the Household log comes from: the daemon itself, a pet's agent, or the egress proxy. */
export type LogKind = "daemon" | "agent" | "network";
export const LOG_KINDS: readonly LogKind[] = ["daemon", "agent", "network"];

/** One event of events.jsonl as people read it: when, from where, how bad, whose, what. */
export interface LogEvent {
  at: string;
  kind: LogKind;
  level: "info" | "warn" | "error";
  house?: string;
  pet?: string;
  text: string;
}

/** Which lines to show; every field narrows. `query`: words the line's text holds, any case. */
export interface LogFilter {
  house?: string;
  pet?: string;
  kinds?: readonly LogKind[];
  /** Warnings and errors only. */
  problems?: boolean;
  query?: string;
}

/** An event as read from the log, with where it is there (its file and offset): an id no other line has. */
export interface LogLine extends LogEvent {
  id: string;
}

/** A page of the log: its lines, oldest first, and where the next read goes on from (a cursor). */
export interface LogPage {
  lines: LogLine[];
  cursor: string;
  /** A first read that stopped looking before it found `limit` lines: the time of the oldest line it looked at. */
  searchedFrom?: string;
  /** A follow-up read's lines that fit but were left out for `limit`, older than its own. */
  skipped?: number;
}

/**
 * How the log is read: `window` bytes at a time (a follow-up read takes one window at most), the first read looking
 * back across rotated files until it has its lines or has read `budget` bytes (some 200 ms of parsing).
 */
export interface LogScan {
  window: number;
  budget: number;
  keep: number;
}
const SCAN: LogScan = { window: 8 * 1024 * 1024, budget: 64 * 1024 * 1024, keep: EVENT_LOG_ROTATION.keep };

// Daemon messages name a pet as «house/pet» after «pet», a house as «house work» or «house 'work'».
const PET_IN_MESSAGE = /\b(?:bot|pet) '?([a-z][\w-]*)\/([a-z][\w-]*)/;
const HOUSE_IN_MESSAGE = /\b(?:workspace|house) '?([a-z][\w-]*)/;

/**
 * The house of a logged subject. A line written before agent subjects (`scout` and `household` kinds) names its
 * house as `name`, as a house's own does: events.jsonl keeps them.
 */
function houseOf(subject: Subject): string {
  return "house" in subject ? subject.house : (subject as { name: string }).name;
}

/**
 * An event as a log line; undefined for a record that is no event. `expected`: answers the harnesses take in their
 * stride (`AgentAdapter.expectedMisses`), shown as no problem.
 */
export function logLine(event: HouseholdEvent, expected: readonly ExpectedMiss[] = []): LogEvent | undefined {
  if (event.type === "daemon") {
    const pet = PET_IN_MESSAGE.exec(event.message);
    const house = pet?.[1] ?? HOUSE_IN_MESSAGE.exec(event.message)?.[1];
    return { at: event.ts, kind: "daemon", level: event.level === "error" || event.level === "warn" ? event.level : "info", ...(house ? { house } : {}), ...(pet ? { pet: pet[2] } : {}), text: escapeControls(event.message) };
  }
  if (event.type === "agent") {
    // A call of Household's own tools that failed is no problem of the bot's harness: a refusal is the bot's answer, and
    // a real failure is in Household's own log already (an error, under the ref the bot was told). The marker comes in
    // the events the bot's VM posts, as `failed` does: it can only lower the level of the bot's own reported failures.
    const failed = event.event.kind === "turn-failed" || (event.event.kind === "tool-finished" && event.event.failed === true && !event.event.household);
    return { at: event.ts, kind: "agent", level: failed ? "warn" : "info", house: event.house, pet: event.pet, text: escapeControls(describeAgent(event.event)) };
  }
  if (event.type === "proxy") {
    // Household's own sign-in VMs are no workspace's: named as what they are, under no workspace.
    // Lines written before agent subjects called them `household` subjects.
    const utility = (event.subject?.kind === "agent" && event.subject.role === "utility") || (event.subject as { kind?: string } | undefined)?.kind === "household";
    const whose = utility ? { pet: "sign-in VM" } : { ...(event.subject ? { house: houseOf(event.subject) } : {}), ...(event.pet ? { pet: event.pet } : {}) };
    const why = event.reason ? ` — ${event.reason}` : "";
    if (event.kind === "request") {
      // The gateway's own 426 to a WebSocket tells the client to use HTTPS, which it then does: no problem. A host's
      // own 426 is shown as any other.
      const refusedWebSocket = event.status === 426 && event.reason === WEBSOCKET_REFUSED;
      const level = event.status >= 500 ? "error" : event.status >= 400 && !refusedWebSocket && !expectedMiss(expected, event) ? "warn" : "info";
      return { at: event.ts, kind: "network", level, ...whose, text: escapeControls(`${event.method} ${event.target} → ${event.status}${event.swapped ? " · credential filled in" : ""}${why}`) };
    }
    const level = event.verdict === "ALLOW" ? "info" : event.verdict === "DENY" ? "warn" : "error";
    return { at: event.ts, kind: "network", level, ...whose, text: escapeControls(`${event.verdict.toLowerCase()} ${event.target}${event.intercepted ? " (intercepted)" : ""}${repeats(event)}${why}`) };
  }
  return undefined;
}

export function matches(line: LogEvent, filter: LogFilter): boolean {
  if (filter.house && line.house !== filter.house) return false;
  if (filter.pet && line.pet !== filter.pet) return false;
  if (filter.kinds && !filter.kinds.includes(line.kind)) return false;
  if (filter.problems && line.level === "info") return false;
  if (filter.query && !line.text.toLowerCase().includes(filter.query.toLowerCase())) return false;
  return true;
}

/** The lines that fit the filter; `seen` gets the time of the first event read, fitting or not. */
function parse(lines: FileLine[], filter: LogFilter, expected: readonly ExpectedMiss[], seen?: (at: string) => void): LogLine[] {
  const fit: LogLine[] = [];
  for (const raw of lines) {
    try {
      const line = logLine(JSON.parse(raw.text) as HouseholdEvent, expected);
      if (!line) continue;
      if (seen) {
        seen(line.at);
        seen = undefined;
      }
      if (matches(line, filter)) fit.push({ id: formatCursor({ log: raw.file, at: raw.at }), ...line });
    } catch {
      // A half-written or foreign line: not an event.
    }
  }
  return fit;
}

/** The last `count` of `lines`; none for 0. */
const last = <T>(lines: T[], count: number): T[] => (count > 0 ? lines.slice(-count) : []);

/**
 * Reads the Household log (events.jsonl and its rotated files). Without `after`: the last `limit` lines that fit
 * the filter, looking back as far as the scan's budget allows. With `after` (a page's cursor): what was appended
 * since, up to `limit` (the newest), and the cursor after it; it goes on through a rotation, and a log replaced
 * meanwhile is read from its start. `expected`: as `logLine`'s.
 */
export function readLog(path: string, { after, limit, filter = {}, expected = [] }: { after?: string; limit: number; filter?: LogFilter; expected?: readonly ExpectedMiss[] }, scan = SCAN): LogPage {
  const count = Math.max(0, Math.floor(limit));
  if (after === undefined) {
    let found: LogLine[] = [];
    let oldest: string | undefined;
    const { end, complete } = readBackward(path, scan, (lines) => {
      if (count === 0) return true;
      found = [...parse(lines, filter, expected, (at) => (oldest = at)), ...found];
      return found.length >= count;
    });
    const short = !complete && found.length < count && oldest !== undefined;
    return { lines: last(found, count), cursor: formatCursor(end), ...(short ? { searchedFrom: oldest } : {}) };
  }
  const { lines, next } = readForward(path, scan, parseCursor(after));
  const fit = parse(lines, filter, expected);
  const skipped = Math.max(0, fit.length - count);
  return { lines: last(fit, count), cursor: formatCursor(next), ...(skipped ? { skipped } : {}) };
}

/** «12:04:31», or «2026-11-06 12:04:31» with its date. */
export function formatLogTime(at: string, date: boolean): string {
  const time = new Date(at);
  return date ? `${time.toLocaleDateString("en-CA")} ${time.toLocaleTimeString("en-GB")}` : time.toLocaleTimeString("en-GB");
}

/** «12:04:31  network  work/sibling  allow chatgpt.com:443»: a log line for a terminal. */
export function formatLogLine(line: LogEvent, date = false): string {
  const time = formatLogTime(line.at, date);
  // Under no workspace: what it is (a sign-in VM), else nothing to name.
  const whose = line.house ? `${line.house}${line.pet ? `/${line.pet}` : ""}` : line.pet ?? "-";
  const mark = line.level === "error" ? "ERROR " : line.level === "warn" ? "WARN  " : "";
  return `${time}  ${(line.kind === "agent" ? "harness" : line.kind).padEnd(7)}  ${whose.padEnd(18)}  ${mark}${line.text}`;
}
