import type { ApiAnswer, ApiCall } from "../app/daemon";
import type { ChatChannelsView, ChatEntryView, ChatLiveView, ChatPageView } from "../core/chat-view";
import { HouseholdError } from "../core/errors";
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
  house chat send <workspace> <bot> [<text>]
                                 write to it as its owner (the text from stdin when left out); a /secret only from
                                 stdin (typed without echo): the value never reaches the bot or the chat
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

/** An entry's body as text: a bot's Markdown as written, Household's nodes as their text, anything else plain. */
function bodyText(entry: ChatEntryView): string {
  const body = entry.body;
  return body.markup === "nodes" ? richText(body.nodes) : body.text;
}

/**
 * The lines one entry prints: a header line of the CLI's own (its id, time, author), its body behind its gutter, then
 * the CLI's own lines for its buttons (with the command and token a press needs, `house`/`bot` naming where), its
 * outcome, link and reaction. Every string from the chat is sanitized.
 */
export function entryLines(entry: ChatEntryView, where: { house: string; pet: string }): string[] {
  const time = entry.at.slice(11, 16);
  const lines = [`${sanitize(entry.id)}  ${time}  ${sanitize(author(entry))}${entry.relayed ? " (passed on)" : ""}${entry.place === "shared" ? " (shared place)" : ""}`];
  const prefix = gutter(entry);
  for (const line of sanitize(bodyText(entry)).split("\n")) lines.push(`${prefix}${line}`);
  const buttons = entry.buttons;
  if (buttons) {
    const labels = buttons.rows.flat().map((label, index) => `[${index}] ${sanitize(label)}`).join("  ");
    lines.push(`  buttons: ${labels}${buttons.note ? `  (${sanitize(buttons.note)})` : ""}`);
    if (buttons.pressable) lines.push(`  press: house chat press ${where.house} ${where.pet} ${sanitize(entry.id)} <n> --state ${sanitize(buttons.state)}`);
  }
  if (entry.outcome) lines.push(`  → ${sanitize(entry.outcome)}`);
  if (entry.link) lines.push(`  link: ${sanitize(entry.link.label)} ${sanitize(entry.link.url)}`);
  if (entry.reaction) lines.push(`  reaction: ${sanitize(entry.reaction)}`);
  return lines;
}

/** What the bot does now, in the CLI's own lines: its status and how to stop it, or that it types. */
export function liveLines(live: ChatLiveView | undefined, where: { house: string; pet: string }): string[] {
  const status = live?.status;
  if (status?.view.state === "working") return [`… ${sanitize(status.view.line)}`, ...(status.view.stop ? [`  stop: house chat press ${where.house} ${where.pet} stop --state ${sanitize(status.ref)}`] : [])];
  return live?.typing ? ["… typing"] : [];
}

export interface ChatValues { lines?: string; follow?: boolean; state?: string }

/** `house chat …`: true when it was one of its forms. */
export async function runChat(paths: Paths, command: string | undefined, args: string[], values: ChatValues): Promise<boolean> {
  if (command !== "chat") return false;
  const [first, ...rest] = args;
  if (first === "send" && (rest.length === 2 || rest.length === 3)) return send(paths, rest[0]!, rest[1]!, rest[2]).then(() => true);
  if (first === "press" && (rest.length === 3 || rest.length === 4)) return press(paths, rest, values.state).then(() => true);
  if (args.length === 2) return show(paths, args[0]!, args[1]!, values).then(() => true);
  return false;
}

async function show(paths: Paths, house: string, pet: string, values: ChatValues): Promise<void> {
  const count = values.lines === undefined ? 20 : Number(values.lines);
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new UsageError("-n takes a number of messages, 1 to 200");
  const where = { house, pet };
  const page = await api<ChatPageView>(paths, "GET", `${chatPath(house, pet)}/messages?limit=${count}`);
  const seen = new Set<string>();
  for (const entry of page.entries) { seen.add(entry.id); for (const line of entryLines(entry, where)) console.log(line); }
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
      const next = await api<ChatPageView>(paths, "GET", `${chatPath(house, pet)}/messages?limit=50`);
      for (const entry of next.entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        for (const line of entryLines(entry, where)) console.log(line);
      }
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

async function send(paths: Paths, house: string, pet: string, given: string | undefined): Promise<void> {
  // A secret given as an argument would be in the shell's history and the process list: only from stdin.
  if (given !== undefined && /^\s*\/secret\b/i.test(given)) throw new UsageError("a /secret goes only through stdin (`house chat send <workspace> <bot>` and type it: no echo), never as an argument");
  const text = given ?? (process.stdin.isTTY ? await hiddenLine("message (not shown as you type; Enter sends): ") : (await Bun.stdin.text()).replace(/\n$/, ""));
  if (!text.trim()) throw new UsageError("nothing to send");
  const { incarnation } = await api<ChatChannelsView>(paths, "GET", chatPath(house, pet));
  const answer = await api<{ id?: string; withheld?: true; rejected?: true }>(paths, "POST", `${chatPath(house, pet)}/messages`, { text, incarnation });
  if (answer.withheld) console.log("withheld: taken as a secret, kept out of the chat and away from the bot");
  else if (answer.rejected) console.log("not passed on: it carries a Household service tag");
  else console.log(`sent as ${sanitize(answer.id ?? "?")}`);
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
