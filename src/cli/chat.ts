import type { ApiAnswer, ApiCall } from "../app/daemon";
import type { ChatChannelsView, ChatEntryView, ChatLiveView, ChatNode, ChatPageView } from "../core/chat-view";
import { HouseholdError } from "../core/errors";
import { pausedWords } from "../core/resource-state";
import { richText } from "../core/rich-text";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { api } from "./commands";
import { UsageError } from "./usage";

/*
 * `house chat`: the web chat from the terminal, through the daemon's own API (the control socket's `/api`, the same
 * routes as the browser's). What it prints is the chat's, made safe for a terminal (`sanitize`) and drawn behind a
 * gutter only this file writes: `▌ Household:` before Household's own notices and cards, `│` before a bot's words, `┆`
 * before a person's, `┊` before what Household quoted. Press tokens appear on its own lines only, never in a body.
 */

export const CHAT_USAGE = `  house chat <workspace> <bot> [-n <count>] [-f]
                                 talk to a bot in its web chat, no messenger needed: its last messages (20 by default);
                                 -f follows it (every 1.5 s; stops after 15 minutes without a key pressed)
  house chat send <workspace> <bot> [<text>] [--incarnation <id>]
                                 write to it as its owner (the text from stdin when left out); a /secret only from
                                 stdin (typed without echo): the value never reaches the bot or the chat (a scout's,
                                 once you allow it, goes into that run's VM for the run only). It goes to the
                                 bot under the name now, or only to the incarnation \`house chat\` showed when given
  house chat press <workspace> <bot> <message> <n> --state <token>
                                 press button n of a message, with the token the chat printed for it
  house chat press <workspace> <bot> stop --state <ref>  stop what the bot is doing now`;

/** How often `-f` reads the chat again, and how long it goes on with no key pressed. */
const FOLLOW_EVERY_MS = 1500;
const FOLLOW_IDLE_MS = 15 * 60_000;

/**
 * Text from the chat as a terminal may print it: escape sequences (CSI, OSC, any other ESC) and every control or
 * format character but the line break taken out, so nothing in a message moves the cursor, recolours the screen,
 * hides text or draws a gutter of its own.
 */
export function sanitize(text: string): string {
  return text
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/g, "") // OSC … BEL or ST
    .replace(/[\u001B\u009B]\[?[0-?]*[ -/]*[@-~]/g, "") // CSI and two-character escapes
    .replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === "\n" ? "\n" : ""));
}

const enc = encodeURIComponent;
const chatPath = (house: string, pet: string) => `/api/houses/${enc(house)}/pets/${enc(pet)}/chat`;

/** The gutter of an entry's body lines: by who it is from, never by what it says. */
function gutter(entry: ChatEntryView): string {
  switch (entry.from.kind) {
    case "household": return "▌ Household: ";
    case "bot": return "│ ";
    case "quoted": return "┊ ";
    default: return "┆ ";
  }
}

/** Who wrote, as the header line shows it. */
function author(entry: ChatEntryView): string {
  const from = entry.from;
  switch (from.kind) {
    case "owner": return "you";
    case "person": return `${from.name} (${from.trust})`;
    case "bot": return from.title;
    case "household": return from.as === "card" ? "Household card" : from.as === "notice" ? "Household" : "Household (earlier)";
    case "quoted": return `${from.source === "relay" ? "Household passed on" : from.name}`;
  }
}

/** A field meant to be one line (a label, a note, an outcome, a reaction, a name), made one: it never starts a line of its own. */
const flat = (text: string) => sanitize(text).replace(/\s*\n\s*/g, " ");

/**
 * An entry's body as gutters and lines: everything behind the entry's own gutter, but in Household's notices and cards
 * a quote (the bot's words a card shows, `cardText`; a dialog's question or plan) behind `┊`: what Household quotes is
 * never in its own voice.
 */
function bodyLines(entry: ChatEntryView): string[] {
  const prefix = gutter(entry);
  const lines = (text: string, by: string) => sanitize(text).split("\n").map((line) => `${by}${line}`);
  const body = entry.body;
  if (body.markup !== "nodes") return lines(body.text, prefix);
  if (entry.from.kind !== "household") return lines(richText(body.nodes), prefix);
  const out: string[] = [];
  let own: ChatNode[] = [];
  const flush = () => { if (own.length) out.push(...lines(richText(own).replace(/^\n+|\n+$/g, ""), prefix)); own = []; };
  for (const node of body.nodes) {
    if (node.t !== "quote") { own.push(node); continue; }
    flush();
    out.push(...lines(richText(node.c).replace(/^\n+|\n+$/g, ""), "┊ "));
  }
  flush();
  return out.length ? out : [prefix];
}

/**
 * The lines one entry prints: a header line of the CLI's own (its id, time, author), its body behind its gutter, then
 * the CLI's own lines for its buttons (with the command and token a press needs, `house`/`bot` naming where), its
 * outcome, link and reaction. Every string from the chat is sanitized.
 */
/**
 * A message's time as the CLI prints it: `HH:MM` in this computer's time zone, as the rest of the CLI prints dates
 * (`cliDay`); `timeZone` for another (a test's).
 */
export function chatTime(at: string, timeZone?: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone === undefined ? {} : { timeZone }) });
}

export function entryLines(entry: ChatEntryView, where: { house: string; pet: string; timeZone?: string }): string[] {
  const time = chatTime(entry.at, where.timeZone);
  const lines = [`${flat(entry.id)}  ${time}  ${flat(author(entry))}${entry.relayed ? " (passed on)" : ""}${entry.place === "shared" ? " (shared place)" : ""}`];
  lines.push(...bodyLines(entry));
  const buttons = entry.buttons;
  if (buttons) {
    const labels = buttons.rows.flat().map((label, index) => `[${index}] ${flat(label)}`).join("  ");
    lines.push(`  buttons: ${labels}${buttons.note ? `  (${flat(buttons.note)})` : ""}`);
    if (buttons.pressable) lines.push(`  press: house chat press ${where.house} ${where.pet} ${flat(entry.id)} <n> --state ${flat(buttons.state)}`);
  }
  if (entry.outcome) lines.push(`  → ${flat(entry.outcome)}`);
  if (entry.link) lines.push(`  link: ${flat(entry.link.label)} ${flat(entry.link.url)}`);
  if (entry.reaction) lines.push(`  reaction: ${flat(entry.reaction)}`);
  return lines;
}

/**
 * What the bot does now: its status line (what it reported doing: behind `┊`, one line) and, on the CLI's own line,
 * how to stop it; or that it types.
 */
export function liveLines(live: ChatLiveView | undefined, where: { house: string; pet: string }): string[] {
  const status = live?.status;
  if (status?.view.state === "working") return [`┊ … ${flat(status.view.line)}`, ...(status.view.stop ? [`  stop: house chat press ${where.house} ${where.pet} stop --state ${flat(status.ref)}`] : [])];
  return live?.typing ? ["… typing"] : [];
}

/** An entry's number in its channel (`m12`: 12); 0 for anything else. */
const seqOf = (id: string) => Number(/^m(\d+)$/.exec(id)?.[1] ?? 0);

/**
 * What the chat shows now that `shown` (each entry as printed, by id: the last `window` shown) does not: a new entry
 * (newer than `newest`, the newest shown), or one already shown that shows otherwise now (its body, buttons, token or
 * outcome changed). Read newest first a page at a time, back to the oldest shown and past `newest`: none is missed
 * however many came between two reads, and an edit outside the newest page is still seen. An older entry never shown
 * (before the first `-n`) is not printed. `shown` is brought up to date.
 */
export async function changedSince(read: (before?: string) => Promise<ChatPageView>, shown: Map<string, string>, newest: number, where: { house: string; pet: string }, window: number): Promise<{ lines: string[]; newest: number; live: ChatLiveView | undefined }> {
  const first = await read();
  const entries = [...first.entries];
  let more = first.more;
  const oldest = Math.min(newest + 1, ...[...shown.keys()].map(seqOf));
  while (more && entries.length > 0 && seqOf(entries[0]!.id) > oldest) {
    const older = await read(entries[0]!.id);
    entries.unshift(...older.entries);
    more = older.more;
  }
  const lines: string[] = [];
  let next = newest;
  for (const entry of entries) {
    const seq = seqOf(entry.id);
    const printed = entryLines(entry, where);
    const text = printed.join("\n");
    if (seq > newest) {
      if (shown.get(entry.id) === text) continue;
      lines.push(...printed);
    } else {
      const before = shown.get(entry.id);
      if (before === undefined || before === text) continue; // never shown (older than the first page), or unchanged
      lines.push(`${printed[0]}  (changed)`, ...printed.slice(1));
    }
    shown.set(entry.id, text);
    next = Math.max(next, seq);
  }
  // The window shown: the newest `window` entries.
  for (const id of [...shown.keys()].sort((a, b) => seqOf(b) - seqOf(a)).slice(Math.max(1, window))) shown.delete(id);
  return { lines, newest: next, live: first.live };
}

export interface ChatValues { lines?: string; follow?: boolean; state?: string; incarnation?: string }

/** `house chat …`: true when it was one of its forms. */
export async function runChat(paths: Paths, command: string | undefined, args: string[], values: ChatValues): Promise<boolean> {
  if (command !== "chat") return false;
  const [first, ...rest] = args;
  // Two words are always a read (`house chat <workspace> <bot>`: a workspace may be named send or press); the
  // subcommands take three or more.
  if (args.length === 2) return show(paths, args[0]!, args[1]!, values).then(() => true);
  if (first === "send") {
    if (rest.length !== 2 && rest.length !== 3) throw new UsageError("house chat send <workspace> <bot> [<text>]: which workspace and bot");
    return send(paths, rest[0]!, rest[1]!, rest[2], values.incarnation).then(() => true);
  }
  if (first === "press") {
    if (rest.length !== 3 && rest.length !== 4) throw new UsageError("house chat press <workspace> <bot> <message> <n> --state <token>, or … stop --state <ref>");
    return press(paths, rest, values.state).then(() => true);
  }
  return false;
}

async function show(paths: Paths, house: string, pet: string, values: ChatValues): Promise<void> {
  const count = values.lines === undefined ? 20 : Number(values.lines);
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new UsageError("-n takes a number of messages, 1 to 200");
  const where = { house, pet };
  const about = await api<ChatChannelsView>(paths, "GET", chatPath(house, pet));
  console.log(`${flat(about.title)} (${flat(about.name)}${about.incarnation ? `, incarnation ${flat(about.incarnation)}` : ""})`);
  if (about.paused !== undefined) console.log(pausedChat(house, about.paused));
  const page = await api<ChatPageView>(paths, "GET", `${chatPath(house, pet)}/messages?limit=${count}`);
  const shown = new Map<string, string>();
  let newest = 0;
  for (const entry of page.entries) {
    const lines = entryLines(entry, where);
    shown.set(entry.id, lines.join("\n"));
    newest = Math.max(newest, seqOf(entry.id));
    for (const line of lines) console.log(line);
  }
  let live = liveLines(page.live, where);
  for (const line of live) console.log(line);
  if (!values.follow) return;
  let idleSince = Date.now();
  const stdin = process.stdin;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", (key: Buffer) => {
      if (key[0] === 3 || key[0] === 4) process.exit(0); // Ctrl-C, Ctrl-D
      idleSince = Date.now();
    });
  }
  try {
    while (!stdin.isTTY || Date.now() - idleSince < FOLLOW_IDLE_MS) {
      await Bun.sleep(FOLLOW_EVERY_MS);
      const next = await changedSince((before) => api<ChatPageView>(paths, "GET", `${chatPath(house, pet)}/messages?limit=50${before ? `&before=${enc(before)}` : ""}`), shown, newest, where, count);
      newest = next.newest;
      for (const line of next.lines) console.log(line);
      const now = liveLines(next.live, where);
      if (now.join("\n") !== live.join("\n")) for (const line of now) console.log(line);
      live = now;
    }
    console.error("stopped following after 15 minutes without a key pressed: run it again to go on");
  } finally {
    if (stdin.isTTY) { stdin.setRawMode(false); stdin.pause(); }
  }
}

/** A line typed on a terminal with no echo (a `/secret`): what was typed up to Enter. */
async function hiddenLine(prompt: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = "";
      stdin.on("data", (chunk: Buffer) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\r" || char === "\n") return resolve(text);
          if (char === "\u0003" || char === "\u0004") return reject(new HouseholdError("cancelled: nothing was sent"));
          if (char === "\u007F" || char === "\b") text = [...text].slice(0, -1).join("");
          else text += char;
        }
      });
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stderr.write("\n");
  }
}

async function send(paths: Paths, house: string, pet: string, given: string | undefined, asked: string | undefined): Promise<void> {
  // A secret given as an argument would be in the shell's history and the process list: only from stdin.
  if (given !== undefined && /^\s*\/secret\b/i.test(given)) throw new UsageError("a /secret goes only through stdin (`house chat send <workspace> <bot>` and type it: no echo), never as an argument");
  const text = given ?? (process.stdin.isTTY ? await hiddenLine("message (not shown as you type; Enter sends): ") : (await Bun.stdin.text()).replace(/\n$/, ""));
  if (!text.trim()) throw new UsageError("nothing to send");
  // To the incarnation asked for (a 409 if the name has another now), or to the bot under the name now.
  const incarnation = asked ?? (await api<ChatChannelsView>(paths, "GET", chatPath(house, pet))).incarnation;
  const answer = await api<{ id?: string; withheld?: true; rejected?: true; dropped?: true; paused?: string }>(paths, "POST", `${chatPath(house, pet)}/messages`, { text, incarnation });
  if (answer.withheld) console.log("withheld: taken as a secret, kept out of the chat and away from the bot");
  else if (answer.rejected) console.log("not passed on: it carries a Household service tag");
  else if (answer.dropped) console.log("not passed on: the chat changed as it was sent (a reload, the bot leaving): send it again");
  else console.log(`sent as ${flat(answer.id ?? "?")}`);
  if (answer.id !== undefined && answer.paused !== undefined) console.log(pausedChat(house, answer.paused));
}

/** What `house chat` says of a paused workspace's web chat: why it is paused, and that what is written there waits. */
function pausedChat(house: string, reason: string): string {
  return `workspace '${flat(house)}' ${pausedWords(flat(reason))} What you write here is kept, and reaches its bot once it runs again.`;
}

async function press(paths: Paths, args: string[], state: string | undefined): Promise<void> {
  if (state === undefined) throw new UsageError("--state is required: the token the chat printed with the buttons (or the status's ref for stop)");
  const [house, pet, message, index] = args as [string, string, string, string?];
  let body: ApiCall["body"];
  if (message === "stop" && index === undefined) body = { status: state };
  else {
    if (index === undefined || !/^\d+$/.test(index)) throw new UsageError("which button: its number, from 0");
    body = { message, index: Number(index), state };
  }
  const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: `${chatPath(house, pet)}/press`, body } satisfies ApiCall);
  if (!answer) throw new HouseholdError("daemon not running; start it with `house start`");
  const result = answer.body as { error?: string; answer?: string; entry?: ChatEntryView } | null;
  if (answer.status === 409 && result?.entry) {
    console.error(sanitize(result.error ?? "it changed"));
    for (const line of entryLines(result.entry, { house, pet })) console.log(line);
    process.exitCode = 1;
    return;
  }
  if (answer.status >= 400) throw new HouseholdError(result?.error ?? `daemon: HTTP ${answer.status}`);
  console.log(result?.answer ? sanitize(result.answer) : "pressed");
}
