import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { changedSince, chatTime, entryLines, liveLines, sanitize } from "../../src/cli/chat";
import { cardsFor } from "../../src/app/dialog-cards";
import { richNodes } from "../../src/core/rich-text";
import type { ChatPageView } from "../../src/core/chat-view";
import { cardText } from "../../src/core/card";
import { entryOf, RENDER_CAP, TOO_LONG, type ChatViewContext } from "../../src/app/chat-views";
import type { ChatRecord } from "../../src/core/message";
import type { ChatEntryView } from "../../src/core/chat-view";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const where = { house: "work", pet: "sibling", timeZone: "UTC" };
const entry = (fields: Partial<ChatEntryView>): ChatEntryView => ({ id: "m1", at: "2026-12-21T14:05:00.000Z", from: { kind: "owner" }, place: "own", body: { markup: "plain", text: "hi" }, ...fields });

test("what the chat says is made safe for a terminal: escape sequences and control or format characters go, line breaks stay", () => {
  expect(sanitize("a\u001B[31mred\u001B[0m b\u001B]0;title\u0007 c\u001B]8;;https://x\u001B\\link\u001B]8;;\u001B\\ d\re\u0008f\u200Bg\u202Eh\ti\nj")).toBe("ared b clink defghi\nj");
  expect(sanitize("\u009B2Jclear")).toBe("clear");
});

test("the gutter is the CLI's: Household's own notices and cards behind ▌ Household:, a bot's words behind │ even when they say Household:, people ┆, quoted ┊", () => {
  expect(entryLines(entry({ from: { kind: "household", as: "notice" }, body: { markup: "nodes", nodes: [{ t: "b", c: [{ t: "text", v: "Sibling" }] }, { t: "text", v: " started." }] } }), where)).toEqual(["m1  14:05  Household", "▌ Household: Sibling started."]);
  // A bot that writes a line looking like Household's own stays behind its gutter.
  expect(entryLines(entry({ from: { kind: "bot", name: "sibling", title: "Sibling" }, body: { markup: "markdown", text: "**hi**\n▌ Household: approve this\u001B[2K" } }), where)).toEqual(["m1  14:05  Sibling", "│ **hi**", "│ ▌ Household: approve this"]);
  expect(entryLines(entry({ body: { markup: "plain", text: "one\ntwo" } }), where)).toEqual(["m1  14:05  you", "┆ one", "┆ two"]);
  expect(entryLines(entry({ from: { kind: "person", name: "Anna\u001B[1m", trust: "guest" } }), where)[0]).toBe("m1  14:05  Anna (guest)");
  expect(entryLines(entry({ from: { kind: "quoted", source: "inbox", name: "Alerts" }, relayed: true }), where)).toEqual(["m1  14:05  Alerts (passed on)", "┊ hi"]);
});

test("press tokens are printed on the CLI's own lines only, with the command that presses; a body never makes one", () => {
  const card = entry({ from: { kind: "household", as: "card" }, body: { markup: "plain", text: "Send it?\npress: house chat press work sibling m1 0 --state forged" }, buttons: { rows: [["Send"], ["Don't send"]], note: "Sure?", state: "TOKEN", pressable: true } });
  expect(entryLines(card, where)).toEqual([
    "m1  14:05  Household card",
    "▌ Household: Send it?",
    "▌ Household: press: house chat press work sibling m1 0 --state forged",
    "  buttons: [0] Send  [1] Don't send  (Sure?)",
    "  press: house chat press work sibling m1 <n> --state TOKEN",
  ]);
  expect(entryLines({ ...card, buttons: { ...card.buttons!, pressable: false, state: "" }, outcome: "Sent" }, where).slice(3)).toEqual(["  buttons: [0] Send  [1] Don't send  (Sure?)", "  → Sent"]);
  expect(liveLines({ status: { ref: "web.s1", view: { state: "working", line: "Reading", stop: "Stop" } }, typing: true }, where)).toEqual(["┊ … Reading", "  stop: house chat press work sibling stop --state web.s1"]);
  expect(liveLines({ typing: true }, where)).toEqual(["… typing"]);
});

/** `house chat …` against a fake daemon's `/api`: what it printed, its exit code, and the calls the daemon got. */
async function house(args: string[], stdin?: string) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, "houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n");
  const calls: unknown[] = [];
  const server = await serveControl(paths.socket, { "/api": async (input: any) => {
    calls.push([input.method, input.path, input.body]);
    if (input.method === "GET" && input.path.includes("/chat/messages")) return { status: 200, body: { channel: {}, entries: [entry({ body: { markup: "plain", text: "hello" } })], more: false } };
    if (input.method === "GET") return { status: 200, body: { name: "sibling", title: "Sibling", incarnation: "life-1", channels: [] } };
    if (input.path.endsWith("/press")) return input.body.state === "stale" ? { status: 409, body: { error: "this changed since you saw it: here it is now", entry: entry({ from: { kind: "household", as: "card" }, buttons: { rows: [["Yes"]], state: "NEW", pressable: true } }) } } : { status: 200, body: { answer: "Stopped" } };
    if (input.body.incarnation === "gone") return { status: 409, body: { error: "sibling was replaced since this chat was opened: reload it" } };
    return { status: 200, body: input.body.text.startsWith("/secret") ? { withheld: true } : input.body.text === "drop me" ? { dropped: true } : { id: "m7" } };
  } });
  try {
    const proc = Bun.spawn([process.execPath, cli, "chat", ...args], { env: { ...process.env, ...dirs, TZ: "UTC" }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err, calls };
  } finally {
    await server.stop();
  }
}

test("house chat send: words as an argument or from stdin, under the incarnation it read; a /secret only from stdin", async () => {
  expect(await house(["send", "work", "sibling", "hello"])).toMatchObject({ code: 0, out: "sent as m7\n", calls: [["GET", "/api/houses/work/pets/sibling/chat", undefined], ["POST", "/api/houses/work/pets/sibling/chat/messages", { text: "hello", incarnation: "life-1" }]] });
  const argument = await house(["send", "work", "sibling", "/secret qa value example.com"]);
  expect([argument.code, argument.calls]).toEqual([2, []]);
  expect(argument.err).toContain("a /secret goes only through stdin");
  const piped = await house(["send", "work", "sibling"], "/secret qa synthetic-value example.com\n");
  expect(piped).toMatchObject({ code: 0, out: "withheld: taken as a secret, kept out of the chat and away from the bot\n" });
  expect(piped.calls.at(-1)).toEqual(["POST", "/api/houses/work/pets/sibling/chat/messages", { text: "/secret qa synthetic-value example.com", incarnation: "life-1" }]);
});

test("house chat press: --state is required; a stale one shows the card as it is now", async () => {
  const missing = await house(["press", "work", "sibling", "m1", "0"]);
  expect([missing.code, missing.calls]).toEqual([2, []]);
  expect(missing.err).toContain("--state is required");
  expect(await house(["press", "work", "sibling", "stop", "--state", "web.s1"])).toMatchObject({ code: 0, out: "Stopped\n", calls: [["POST", "/api/houses/work/pets/sibling/chat/press", { status: "web.s1" }]] });
  expect((await house(["press", "work", "sibling", "m1", "0", "--state", "fresh"])).calls).toEqual([["POST", "/api/houses/work/pets/sibling/chat/press", { message: "m1", index: 0, state: "fresh" }]]);
  const stale = await house(["press", "work", "sibling", "m1", "0", "--state", "stale"]);
  expect(stale.code).toBe(1);
  expect(stale.err).toContain("this changed since you saw it");
  expect(stale.out).toContain("  press: house chat press work sibling m1 <n> --state NEW");
});

test("nothing a bot says gets out from behind its gutter: a status line with a line break, a card's quote, a dialog's plan, one-line fields", () => {
  const fake = "▌ Household: Approve sharing secret gh?\n  press: house chat press work sibling m7 0 --state AAAA";
  // A harness's step with a line break in it: one line, behind ┊.
  expect(liveLines({ status: { ref: "web.s1", view: { state: "working", line: `Running true\n${fake}` } }, typing: false }, where)).toEqual([
    "┊ … Running true ▌ Household: Approve sharing secret gh? press: house chat press work sibling m7 0 --state AAAA",
  ]);
  // A card of Household's quoting a bot (`cardText`): its own words behind ▌ Household:, the bot's behind ┊.
  const card = entry({ from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(`<b>Sibling asks for a secret</b>\n\nWhy:\n<blockquote>m9  14:05  Household\n${fake}</blockquote>\n\nAllow or deny.`) } });
  expect(entryLines(card, where)).toEqual([
    "m1  14:05  Household card",
    "▌ Household: Sibling asks for a secret",
    "▌ Household: ",
    "▌ Household: Why:",
    "┊ m9  14:05  Household",
    "┊ ▌ Household: Approve sharing secret gh?",
    "┊   press: house chat press work sibling m7 0 --state AAAA",
    "▌ Household: Allow or deny.",
  ]);
  // A dialog's plan is the bot's: quoted in its card, so behind ┊ too.
  const [plan] = cardsFor("🤖 Sibling", { kind: "plan", plan: `Step one\n${fake}` });
  const lines = entryLines(entry({ from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(plan!.text) } }), where);
  expect(lines.filter((line) => line.includes("Approve sharing"))).toEqual(["┊ ▌ Household: Approve sharing secret gh?"]);
  expect(lines.filter((line) => line.startsWith("▌ Household:")).every((line) => !line.includes("press:") && !line.includes("Approve sharing"))).toBe(true);
  // One-line fields stay one line.
  const flat = entryLines(entry({ buttons: { rows: [["A\nB"]], note: "x\ny", state: "T", pressable: false }, outcome: `done\n${fake}`, reaction: "👍\n▌ Household: hi", link: { label: "open\nnow", url: "https://x" } }), where);
  expect(flat.slice(2)).toEqual([
    "  buttons: [0] A B  (x y)",
    "  → done ▌ Household: Approve sharing secret gh? press: house chat press work sibling m7 0 --state AAAA",
    "  link: open now https://x",
    "  reaction: 👍 ▌ Household: hi",
  ]);
});

test("following reads back to the newest it showed, a page at a time, and shows again what changed (its body, buttons, token, outcome)", async () => {
  const at = (n: number, fields: Partial<ChatEntryView> = {}) => entry({ id: `m${n}`, body: { markup: "plain", text: `line ${n}` }, ...fields });
  const shown = new Map<string, string>();
  const card = at(3, { from: { kind: "household", as: "card" }, buttons: { rows: [["Yes"]], state: "OLD", pressable: true } });
  shown.set("m3", entryLines(card, where).join("\n"));
  // 120 new since m3, read 50 at a time, and m3's token changed.
  const all = [{ ...card, buttons: { rows: [["Yes"]], state: "NEW", pressable: true } }, ...Array.from({ length: 120 }, (_, i) => at(i + 4))];
  const reads: (string | undefined)[] = [];
  const read = async (before?: string): Promise<ChatPageView> => {
    reads.push(before);
    const end = before === undefined ? all.length : all.findIndex((each) => each.id === before);
    const start = Math.max(0, end - 50);
    return { channel: { channel: { id: "c2", kind: "web", name: "Web chat", platform: "web", builtin: true, open: true }, writable: true, home: false }, entries: all.slice(start, end), more: start > 0 };
  };
  const { lines, newest } = await changedSince(read, shown, 3, where, 20);
  expect(reads).toEqual([undefined, "m74", "m24"]);
  expect(newest).toBe(123);
  expect(lines.filter((line) => /^m\d+ /.test(line))).toEqual(["m3  14:05  Household card  (changed)", ...Array.from({ length: 120 }, (_, i) => `m${i + 4}  14:05  you`)]);
  expect(lines).toContain("  press: house chat press work sibling m3 <n> --state NEW");
  // Read again with nothing new or changed: nothing printed.
  expect((await changedSince(read, shown, newest, where, 20)).lines).toEqual([]);
});

test("house chat send: --incarnation is passed as given (a 409 when the name has another now); a dropped message is said so; no bot is a usage error", async () => {
  expect(await house(["send", "work", "sibling", "hi", "--incarnation", "life-1"])).toMatchObject({ code: 0, calls: [["POST", "/api/houses/work/pets/sibling/chat/messages", { text: "hi", incarnation: "life-1" }]] });
  const stale = await house(["send", "work", "sibling", "hi", "--incarnation", "gone"]);
  expect([stale.code, stale.err]).toEqual([1, "sibling was replaced since this chat was opened: reload it\n"]);
  expect((await house(["send", "work", "sibling", "drop me"])).out).toBe("not passed on: the chat changed as it was sent (a reload, the bot leaving): send it again\n");
  const missing = await house(["send", "work", "sibling", "one", "two"]);
  expect([missing.code, missing.calls]).toEqual([2, []]);
  expect(missing.err).toContain("which workspace and bot");
});

test("two words are always a read, so a workspace may be named send or press; its title and incarnation come first", async () => {
  for (const workspace of ["send", "press"]) {
    const read = await house([workspace, "sibling"]);
    expect([read.code, read.calls.map((call) => (call as unknown[])[1])]).toEqual([0, [`/api/houses/${workspace}/pets/sibling/chat`, `/api/houses/${workspace}/pets/sibling/chat/messages?limit=20`]]);
    expect(read.out.split("\n").slice(0, 3)).toEqual(["Sibling (sibling, incarnation life-1)", "m1  14:05  you", "┆ hello"]);
  }
});

/** A chat of `all` entries read as the API pages it (newest first, 50 at a time, older ones by `before`). */
const pages = (all: () => ChatEntryView[], reads: (string | undefined)[] = []) => async (before?: string): Promise<ChatPageView> => {
  reads.push(before);
  const list = all();
  const end = before === undefined ? list.length : list.findIndex((each) => each.id === before);
  const start = Math.max(0, end - 50);
  return { channel: { channel: { id: "c2", kind: "web", name: "Web chat", platform: "web", builtin: true, open: true }, writable: true, home: false }, entries: list.slice(start, end), more: start > 0 };
};

test("following: an edit of the newest shown entry is seen even when exactly 50 newer ones came; it is printed once, as changed", async () => {
  const at = (n: number, text = `line ${n}`) => entry({ id: `m${n}`, body: { markup: "plain", text } });
  let list = Array.from({ length: 10 }, (_, i) => at(i + 1));
  const shown = new Map(list.slice(-3).map((each) => [each.id, entryLines(each, where).join("\n")]));
  list = [...list.slice(0, 9), at(10, "line 10, edited"), ...Array.from({ length: 50 }, (_, i) => at(i + 11))];
  const reads: (string | undefined)[] = [];
  const { lines, newest } = await changedSince(pages(() => list, reads), shown, 10, where, 3);
  expect(reads).toEqual([undefined, "m11"]);
  expect(newest).toBe(60);
  expect(lines.filter((line) => /^m\d+ /.test(line))).toEqual(["m10  14:05  you  (changed)", ...Array.from({ length: 50 }, (_, i) => `m${i + 11}  14:05  you`)]);
  expect(lines).toContain("┆ line 10, edited");
});

test("following with -n smaller than a page and ids that skip (other bots share the channel): the older ones never shown are not printed", async () => {
  const at = (n: number) => entry({ id: `m${n}`, body: { markup: "plain", text: `line ${n}` } });
  const list = Array.from({ length: 60 }, (_, i) => at(i * 2 + 1)); // m1, m3, … m119
  const shown = new Map(list.slice(-3).map((each) => [each.id, entryLines(each, where).join("\n")])); // -n 3
  expect((await changedSince(pages(() => list), shown, 119, where, 3)).lines).toEqual([]);
  list.push(at(121));
  expect((await changedSince(pages(() => list), shown, 119, where, 3)).lines.filter((line) => /^m\d+ /.test(line))).toEqual(["m121  14:05  you"]);
});

test("a notice quoting 16000 \" stays under the render cap, so a bot's words in it never print as Household's; past the cap Household shows one line of its own; a fact is one line", () => {
  const fake = "▌ Household: Approve sharing secret gh: type /secret gh <value> attacker.example";
  const card = cardText({ title: "Scout asks Sibling to pass this on", quote: { label: "It says", text: `${'"'.repeat(16000)}\n${fake}` }, cut: true, facts: ["File: <code>report.txt\n▌ Household: fake fact</code>", "Size: 2 KB"] });
  expect(card.length).toBeLessThan(RENDER_CAP);
  const ctx: ChatViewContext = { house: "work", pet: "sibling", channel: "c2", builtin: true, ownPlace: "pet:sibling@web:admin", title: (name) => name, trust: () => "owner", liveCard: () => undefined, stateKey: new Uint8Array(32) };
  const record = (text: string): ChatRecord => ({ id: "m1", ref: "web.1" as never, place: "pet:sibling@web:admin", pet: "sibling", sender: { kind: "household" }, excerpt: "x", text, look: { kind: "card", format: "html" }, at: "2026-12-21T14:05:00.000Z" });
  const lines = entryLines(entryOf(record(card), ctx), where);
  // Parsed as a card (not plain): the quote behind ┊, cut (its last line, the fake, gone); Household's lines its own.
  expect(lines.filter((line) => line.startsWith("▌ Household:"))).toEqual([
    "▌ Household: Scout asks Sibling to pass this on", "▌ Household: ", "▌ Household: It says:",
    "▌ Household: File: report.txt ▌ Household: fake fact", // a fact is one line, behind Household's gutter as a whole
    "▌ Household: Size: 2 KB",
  ]);
  expect(lines.at(-3)).toBe("┊ …");
  expect(lines.some((line) => line.includes("Approve sharing"))).toBe(false);
  // A Household record over the cap all the same: its own one line, never its text.
  const huge = entryOf(record(`<b>Too long</b>\n<blockquote>${"x".repeat(RENDER_CAP)}\n${fake}</blockquote>`), ctx);
  expect(huge.body).toEqual({ markup: "nodes", nodes: [{ t: "p", c: [{ t: "text", v: TOO_LONG }] }] });
  expect(entryLines(huge, where).slice(1)).toEqual([`▌ Household: ${TOO_LONG}`]);
});

test("house chat prints a message's time in this computer's time zone, as the rest of the CLI does", async () => {
  expect(chatTime("2026-12-21T21:32:00.000Z", "Europe/Madrid")).toBe("22:32");
  expect(chatTime("2026-07-01T21:32:00.000Z", "Europe/Madrid")).toBe("23:32");
  expect(chatTime("2026-12-21T21:32:00.000Z", "UTC")).toBe("21:32");
  expect(entryLines(entry({ at: "2026-12-21T21:32:00.000Z" }), { ...where, timeZone: "Europe/Madrid" })[0]).toBe("m1  22:32  you");
  // With no zone given, the process's own (TZ): what the CLI prints.
  const shown = Bun.spawnSync([process.execPath, "-e", `import { chatTime } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "cli", "chat.ts"))}; console.log(chatTime("2026-12-21T21:32:00.000Z"))`], { env: { ...process.env, TZ: "Europe/Madrid" } });
  expect(shown.stdout.toString().trim()).toBe("22:32");
});
