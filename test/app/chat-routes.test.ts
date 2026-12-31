import { expect, test } from "bun:test";
import { join } from "node:path";
import { approvalCards } from "../../src/app/approval-cards";
import { Chat, type OwnerCard } from "../../src/app/chat";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { RENDER_CAP, TOO_LONG_TO_REVIEW } from "../../src/core/card";
import { entryLines } from "../../src/cli/chat";
import { googleApprovalPreview } from "../../src/plugins/google/operations.ts";
import { CHAT_ROUTES, chatRoutes, endedRunsOf, type EndedRun } from "../../src/app/chat-routes";
import { CHAT_MARKER } from "../../src/app/chat-mask";
import { Dialogs } from "../../src/app/dialogs";
import { WebChannel } from "../../src/channel-adapters/web";
import { channelKey, type ChannelConfig } from "../../src/core/channels";
import type { ChatAgentsView, ChatChannelsView, ChatEntryView, ChatPageView } from "../../src/core/chat-view";
import { HouseholdError } from "../../src/core/errors";
import type { House } from "../../src/core/household";
import { promptText, type MessageDraft } from "../../src/core/message";
import { NotFoundError } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { FakeChannel } from "./fake-channel";
import { bundledRegistry } from "../plugins/http-channel-kit";

const DM: ChannelConfig = { kind: "telegram-private", token: "telegram-work", chat: "1", pets: ["sibling", "chair"], default: "sibling" };
const work = (pets: House["pets"] = [{ name: "sibling", title: "Sibling" }, { name: "chair" }]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets, people: { owners: [{ platform: "telegram", id: "1" }] }, channels: [DM] });
/** A value the chat masks: the workspace's secret, as `chatSecrets` gives it. */
const SECRET = "sk-SYNTHETIC-chat-0123456789";

/** A daemon's chat for work (its DM and its web chat, c2), and the web chat's API over it, answered as the web routes do. */
async function setup() {
  const records = new SqliteStore(":memory:");
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  const delivered: { pet: string; text: string; header: string }[] = [];
  const delivery = {
    send: (_house: string, pet: string, draft: MessageDraft) => {
      delivered.push({ pet, text: draft.text, header: promptText({ ...draft, id: 0, status: "received" }).split("\n")[2]! });
      return { activity: "idle" as const, queued: 1 };
    },
    answered: () => {}, fenced: () => undefined,
    interrupt: async () => ({ status: "stopped" as const }),
    reject: () => true,
  };
  const dm = new FakeChannel();
  const web = new WebChannel("work");
  const chat = new Chat(delivery, (houses) => new Map(houses.map((house) => [house.name, new Map(house.channels.map((config) => [channelKey(config), { channel: config.kind === "web" ? web : dm }]))])), events, new Dialogs(events), records,
    { replyChars: 32768, repliesPerMinute: 60, replyBurst: 20, dialogsPerMinute: 60, dialogBurst: 20, dialogWaitMs: 60_000, permissionWaitMs: 30_000, stopWaitMs: 1000 }, { timing: { chatGapMs: 10 }, known: bundledRegistry() });
  let house = work();
  await chat.setHouses([house]);
  const ended: EndedRun[] = [];
  const stateKey = new Uint8Array(32).fill(7);
  const router = chatRoutes({ chat, records, stateKey, house: (name) => (name === "work" ? house : undefined), endedRuns: () => ended, secrets: () => [SECRET] });
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    try {
      const response = await router(new Request(`http://household/api/houses/work${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
      if (!response) return { status: 404, body: { error: "not found" } };
      return { status: response.status, body: await response.json() };
    } catch (error) {
      if (error instanceof NotFoundError) return { status: 404, body: { error: error.message } };
      if (error instanceof HouseholdError) return { status: 400, body: { error: error.message } };
      throw error;
    }
  };
  const page = async (pet = "sibling", query = "") => (await call("GET", `/pets/${pet}/chat/messages${query}`)).body as ChatPageView;
  const incarnation = async (pet = "sibling") => ((await call("GET", `/pets/${pet}/chat`)).body as ChatChannelsView).incarnation;
  const write = async (text: string, pet = "sibling") => call("POST", `/pets/${pet}/chat/messages`, { text, incarnation: await incarnation(pet) });
  const reload = async (next: House) => { house = next; await chat.setHouses([next]); };
  return { chat, records, dm, web, delivered, lines, call, page, write, incarnation, ended, reload, stateKey };
}

/** A scout run whose thread opened in the web chat while it ran (its card or a message is there), then ended. */
async function openedRun(f: Awaited<ReturnType<typeof setup>>, name: string, pets: House["pets"] = [{ name: "sibling", title: "Sibling" }, { name: "chair" }]) {
  await f.reload(work([...pets, { name, scout: { definition: "general", parent: "sibling", homePath: "/tmp", instructions: "x", network: { kind: "allowlist", allow: [] } } }]));
  await f.chat.reply("work", name, "its card", undefined, undefined, "regular", `pet:${name}@c2`);
  await f.reload(work(pets));
}

test("the workspace's agents and one agent's channels: every bot and helper in the web chat, ended scout runs readable", async () => {
  const f = await setup();
  await f.reload(work([{ name: "sibling", title: "Sibling" }, { name: "chair" }, { name: "sw-1", sideworker: { parent: "sibling", cwd: "/tmp" } }]));
  f.records.incarnations.ensure("work", "sibling", "bot");
  await openedRun(f, "scout-old", [{ name: "sibling", title: "Sibling" }, { name: "chair" }, { name: "sw-1", sideworker: { parent: "sibling", cwd: "/tmp" } }]);
  f.ended.push({ name: "scout-old", title: "Researcher #2", emoji: "🔭", parent: "sibling" });
  // QA m11 (GPT 7): one whose thread never opened here (Run refused, its image or VM never made, whatever its start
  // time says) has nothing to read: never listed.
  f.ended.push({ name: "scout-never", title: "Scout #3", emoji: "🧭", parent: "sibling" });
  const agents = (await f.call("GET", "/chat")).body as ChatAgentsView;
  expect(agents.agents).toEqual([
    { name: "sibling", title: "Sibling", emoji: "🤖", role: "bot", incarnation: f.records.incarnations.current("work", "sibling")!.id },
    { name: "chair", title: "Chair", emoji: "🤖", role: "bot", incarnation: null },
    { name: "sw-1", title: "Sw-1", emoji: "🤖", role: "sideworker", parent: "sibling", incarnation: null },
    { name: "scout-old", title: "Researcher #2", emoji: "🔭", role: "scout", parent: "sibling", incarnation: null, ended: true },
  ]);
  expect((await f.call("GET", "/pets/sibling/chat")).body).toEqual({
    name: "sibling", title: "Sibling", incarnation: f.records.incarnations.current("work", "sibling")!.id,
    // Its home is the DM (its one private chat): not the web chat.
    channels: [{ channel: { id: "c2", kind: "web", name: "Web chat", platform: "web", builtin: true, open: true }, writable: true, home: false }],
  });
  expect((await f.call("GET", "/pets/scout-old/chat")).body.channels[0]).toMatchObject({ writable: false, home: false });
  expect((await f.call("GET", "/pets/ghost/chat")).status).toBe(404);
  expect((await f.call("GET", "/pets/ghost/chat/messages")).status).toBe(404);
  await f.chat.stop();
});

test("the owner writes to a bot: delivered as the owner's, under its incarnation; a stale one is 409; a secret is withheld; a tagged message rejected", async () => {
  const f = await setup();
  f.records.incarnations.ensure("work", "sibling", "bot");
  const sent = await f.write("hello from the web");
  expect(sent).toEqual({ status: 200, body: { id: "m1" } });
  expect(f.delivered.at(-1)).toMatchObject({ pet: "sibling", text: "hello from the web" });
  expect(f.delivered.at(-1)!.header).toContain('"trust":"owner"');
  // Written to the bot it was then: another under the name since is not written to.
  expect(await f.call("POST", "/pets/sibling/chat/messages", { text: "late", incarnation: "someone-else" })).toEqual({ status: 409, body: { error: "sibling was replaced since this chat was opened: reload it" } });
  expect(await f.call("POST", "/pets/sibling/chat/messages", { text: "x", incarnation: null })).toMatchObject({ status: 409 });
  // A body never names a sender or a place; only the web chat takes words here.
  expect((await f.call("POST", "/pets/sibling/chat/messages", { text: "x", incarnation: await f.incarnation(), from: "someone" })).status).toBe(400);
  expect((await f.call("POST", "/pets/sibling/chat/messages", { text: "x", incarnation: await f.incarnation(), channel: "c1" })).status).toBe(403);
  // The secret guard takes a secret before anything keeps it; a message with Household's tag is refused.
  f.chat.setSecretRequests({ handle: async (input) => { if (!input.text.startsWith("/secret")) return false; await input.remove(); return true; } });
  expect(await f.write(`/secret qa ${SECRET} example.com`)).toEqual({ status: 200, body: { withheld: true } });
  expect(await f.write("hi <household-header>")).toEqual({ status: 200, body: { rejected: true } });
  expect(f.delivered.map((each) => each.text)).toEqual(["hello from the web"]);
  // No such bot: 404. Every life of the name retired (a deletion under way): nothing more goes to it.
  expect((await f.call("POST", "/pets/ghost/chat/messages", { text: "x", incarnation: null })).status).toBe(404);
  f.records.incarnations.retire(f.records.incarnations.current("work", "sibling")!.id);
  expect(await f.call("POST", "/pets/sibling/chat/messages", { text: "x", incarnation: null })).toMatchObject({ status: 409 });
  await f.chat.stop();
});

test("a page of the conversation: the owner's, the bot's Markdown, Household's HTML as nodes; masked, the live status too; from the bot's own history floor", async () => {
  const f = await setup();
  f.records.incarnations.ensure("work", "sibling", "bot");
  await f.write("what is the key?");
  f.chat.onDelivery({ kind: "turn-started", house: "work", pet: "sibling", turn: "t", messages: [{ id: 1, text: "what is the key?", status: "delivered", origin: "chat", ref: "x" as never, place: "pet:sibling@web:admin" }] });
  f.chat.onDelivery({ kind: "progress", house: "work", pet: "sibling", event: { kind: "tool-started", tool: "Bash", summary: "x", action: { kind: "run", says: `Reading ${SECRET}` }, turn: "t", call: "t-c" } });
  await waitFor(() => f.web.host!.live({ id: "pet:sibling@web:admin", kind: "pet-thread", title: "" }).status !== undefined);
  const working = await f.page();
  expect(working.live?.status?.view).toEqual({ state: "working", line: `Reading ${CHAT_MARKER}…`, stop: "Stop" });
  expect(JSON.stringify(working)).not.toContain(SECRET);
  await f.chat.reply("work", "sibling", `It is **${SECRET}**`);
  await f.chat.liveNotice("work", "sibling", "<b>Sibling</b> did it", "notice", "turn"); // Household's HTML
  const shown = await f.page();
  expect(shown.entries.map((entry) => [entry.id, entry.from, entry.body])).toEqual([
    ["m1", { kind: "owner" }, { markup: "plain", text: "what is the key?" }],
    ["m2", { kind: "bot", name: "sibling", title: "Sibling" }, { markup: "markdown", text: `It is **${CHAT_MARKER}**` }],
    ["m3", { kind: "household", as: "notice" }, { markup: "nodes", nodes: [{ t: "b", c: [{ t: "text", v: "Sibling" }] }, { t: "text", v: " did it" }] }],
  ]);
  expect(shown.entries.every((entry) => entry.place === "own")).toBe(true);
  expect(JSON.stringify(shown)).not.toContain(SECRET);
  // Pages: newest first, older ones by `before`.
  expect((await f.page("sibling", "?limit=2")).entries.map((entry) => entry.id)).toEqual(["m2", "m3"]);
  expect(await f.page("sibling", "?limit=2&before=m2")).toMatchObject({ entries: [{ id: "m1" }], more: false });
  // Replaced: the bot now under the name sees nothing of its predecessor's.
  f.records.incarnations.retire(f.records.incarnations.current("work", "sibling")!.id);
  f.records.incarnations.ensure("work", "sibling", "bot");
  expect((await f.page()).entries).toEqual([]);
  await f.chat.stop();
});

/** An owner card with three steps (as `steps` in chat.test.ts), whose last step takes a while. */
const slowSteps = (acted: string[]): OwnerCard<number> => ({
  text: "<b>Send it?</b>", format: "html", start: 0, press: (state) => state + 1,
  act: async (state, index) => { acted.push(`${state}:${index}`); if (state === 1) await Bun.sleep(80); return state + 1; },
  view: (state) => (state === 0 ? { choices: [["Send"], ["Don't send"]] } : state === 1 ? { choices: [["Yes, send"]], note: "Sure?" } : { outcome: "Sent", text: "<b>Send it?</b>" }),
});

test("presses carry the token of what they were made on: a forged or stale one is 409 with the entry as it is now; the raw label is pressed; a long act is answered", async () => {
  const f = await setup();
  const acted: string[] = [];
  let answered: number | undefined;
  void f.chat.ownerCard("work", "sibling", slowSteps(acted), new AbortController().signal, "web:admin").then((state) => { answered = state; });
  await waitFor(() => f.records.recordById("work", "c2", "m1") !== undefined);
  const [card] = (await f.page()).entries as [ChatEntryView];
  expect(card).toMatchObject({ id: "m1", from: { kind: "household", as: "card" }, buttons: { rows: [["Send"], ["Don't send"]], pressable: true } });
  const state = card.buttons!.state;
  expect(state).toMatch(/^[\w-]{32}$/);
  // Forged: refused, with the entry as it shows now.
  const forged = await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state: "x".repeat(32) });
  expect(forged).toMatchObject({ status: 409, body: { entry: { id: "m1", buttons: { state } } } });
  expect(acted).toEqual([]);
  // The right one: pressed with its raw label; the card moved on, so the old token is stale now.
  expect(await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state })).toEqual({ status: 200, body: {} });
  expect(acted).toEqual(["0:0"]);
  const stale = await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state });
  expect(stale).toMatchObject({ status: 409, body: { entry: { buttons: { rows: [["Yes, send"]], note: "Sure?", pressable: true } } } });
  // A long act is waited for and answered.
  const started = Date.now();
  expect(await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state: stale.body.entry.buttons.state })).toEqual({ status: 200, body: {} });
  expect(Date.now() - started).toBeGreaterThanOrEqual(70);
  await waitFor(() => answered !== undefined);
  expect(answered).toBe(2);
  // Over: nothing more to press.
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state })).status).toBe(409);
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: "m9", index: 0, state })).status).toBe(404);
  await f.chat.stop();
});

test("a multi-select card changed by a press makes the token it was shown with stale; a bot's buttons are pressed with their raw label", async () => {
  const f = await setup();
  f.chat.onDelivery({ kind: "turn-started", house: "work", pet: "sibling", turn: "w", messages: [{ id: 1, text: "x", status: "delivered", origin: "chat", ref: "w1" as never, place: "pet:sibling@web:admin" }] });
  const asked = f.chat.ask("work", "sibling", { kind: "questions", questions: [{ text: "Which rooms?", options: [{ label: "Kitchen" }, { label: "Hall" }], multiSelect: true }] });
  await waitFor(() => f.lines.some((line) => line.includes("dialog shown in the chat")));
  const [card] = (await f.page()).entries as [ChatEntryView];
  const first = card.buttons!.state;
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: card.id, index: 0, state: first })).status).toBe(200);
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: card.id, index: 1, state: first })).status).toBe(409); // its marks changed
  const now = (await f.page()).entries.find((entry) => entry.id === card.id)!;
  expect(now.buttons!.rows.flat()).toContain("✓ Kitchen");
  const done = now.buttons!.rows.flat().findIndex((label) => /Done/.test(label));
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: card.id, index: done, state: now.buttons!.state })).status).toBe(200);
  expect(await asked).toMatchObject({ kind: "answers" });
  f.chat.onDelivery({ kind: "turn-finished", house: "work", pet: "sibling", turn: "w" });
  // A bot's own buttons: the press goes to it as a message, with the label as it was given.
  const reply = await f.chat.reply("work", "sibling", "Pick one", [[`A ${SECRET}`, "B"]], undefined, "regular", "pet:sibling@c2");
  const entry = (await f.page()).entries.find((each) => each.id === reply.id)!;
  expect(entry.buttons).toMatchObject({ rows: [[`A ${CHAT_MARKER}`, "B"]], pressable: true });
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: reply.id, index: 0, state: entry.buttons!.state })).status).toBe(200);
  expect(f.delivered.at(-1)).toMatchObject({ pet: "sibling", text: `A ${SECRET}` });
  expect((await f.page()).entries.find((each) => each.id === reply.id)!.buttons!.pressable).toBe(false);
  await f.chat.stop();
});

test("the live status's Stop is pressed by its ref only; a predecessor's records are past the floor: not pressable, not found", async () => {
  const f = await setup();
  const old = f.records.incarnations.ensure("work", "sibling", "bot")!;
  const reply = await f.chat.reply("work", "sibling", "Pick one", [["A"]], undefined, "regular", "pet:sibling@c2");
  const state = (await f.page()).entries[0]!.buttons!.state;
  f.chat.onDelivery({ kind: "turn-started", house: "work", pet: "sibling", turn: "t", messages: [{ id: 1, text: "x", status: "delivered", origin: "chat", ref: "t1" as never, place: "pet:sibling@web:admin" }] });
  f.chat.onDelivery({ kind: "progress", house: "work", pet: "sibling", event: { kind: "tool-started", tool: "Bash", summary: "x", action: { kind: "run", says: "Working" }, turn: "t", call: "t-c" } });
  await waitFor(() => (f.web.host!.live({ id: "pet:sibling@web:admin", kind: "pet-thread", title: "" }).status?.view.state ?? "") === "working");
  const live = (await f.page()).live!.status!;
  expect((await f.call("POST", "/pets/sibling/chat/press", { status: "web.not-it" })).status).toBe(409);
  expect(await f.call("POST", "/pets/sibling/chat/press", { status: live.ref })).toEqual({ status: 200, body: { answer: "Stopped" } });
  // Replaced: its predecessor's reply is not its own to press.
  f.records.incarnations.retire(old.id);
  f.records.incarnations.ensure("work", "sibling", "bot");
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: reply.id, index: 0, state })).status).toBe(404);
  await f.chat.stop();
});

test("an ended scout run's chat is readable, never writable", async () => {
  const f = await setup();
  // The run was in the web chat while it ran; it has ended since.
  await f.reload(work([{ name: "sibling", title: "Sibling" }, { name: "chair" }, { name: "scout-1", scout: { definition: "general", parent: "sibling", homePath: "/tmp", instructions: "x", network: { kind: "allowlist", allow: [] } } }]));
  await f.chat.reply("work", "scout-1", "my report", undefined, undefined, "regular", "pet:scout-1@c2");
  await f.reload(work());
  f.ended.push({ name: "scout-1", title: "Researcher", emoji: "🔭", parent: "sibling" });
  expect((await f.page("scout-1")).entries.map((entry) => entry.body)).toEqual([{ markup: "markdown", text: "my report" }]);
  expect((await f.call("POST", "/pets/scout-1/chat/messages", { text: "more", incarnation: null })).status).toBe(403);
  expect((await f.call("POST", "/pets/scout-1/chat/press", { status: "x" })).status).toBe(403);
  await f.chat.stop();
});

test("the table lists every route the chat answers", () => {
  expect(CHAT_ROUTES.map(({ method, pattern }) => `${method} ${pattern.source}`)).toEqual([
    "GET ^\\/api\\/houses\\/[^/]+\\/chat$",
    "GET ^\\/api\\/houses\\/[^/]+\\/pets\\/[^/]+\\/chat$",
    "GET ^\\/api\\/houses\\/[^/]+\\/pets\\/[^/]+\\/chat\\/messages$",
    "POST ^\\/api\\/houses\\/[^/]+\\/pets\\/[^/]+\\/chat\\/messages$",
    "POST ^\\/api\\/houses\\/[^/]+\\/pets\\/[^/]+\\/chat\\/press$",
  ]);
});

test("a card that has ended, whichever way, shows no live buttons: a press with the last token it had is a 409", async () => {
  const f = await setup();
  const steps = (extra: Partial<OwnerCard<number>> = {}): OwnerCard<number> => ({
    text: "<b>Send it?</b>", format: "html", start: 0, press: (state) => state + 1,
    view: (state) => (state === 0 ? { choices: [["Send"], ["Don't send"]] } : { outcome: "Sent", text: "<b>Sent.</b>" }),
    cancelledText: () => "<b>Not sent.</b>", ...extra,
  });
  /** Puts a card up in sibling's web chat, ends it by `end`, and presses it with the token it last showed. */
  const after = async (card: OwnerCard<number>, end: (id: string, controller: AbortController) => Promise<void>) => {
    const controller = new AbortController();
    const before = (await f.page()).entries.length;
    void f.chat.ownerCard("work", "sibling", card, controller.signal, "web:admin");
    await waitFor(() => f.records.recordById("work", "c2", `m${before + 1}`) !== undefined);
    const id = `m${before + 1}`;
    const token = (await f.page()).entries.find((entry) => entry.id === id)!.buttons!.state;
    await end(id, controller);
    await Bun.sleep(5);
    const shown = (await f.page()).entries.find((entry) => entry.id === id)!;
    return { pressable: shown.buttons?.pressable ?? false, press: (await f.call("POST", "/pets/sibling/chat/press", { message: id, index: 0, state: token })).status };
  };
  // Answered, its text replaced by its outcome.
  expect(await after(steps(), async (id) => {
    const token = (await f.page()).entries.find((entry) => entry.id === id)!.buttons!.state;
    await f.call("POST", "/pets/sibling/chat/press", { message: id, index: 0, state: token });
  })).toEqual({ pressable: false, press: 409 });
  // Aborted, its cancelled text in its place.
  expect(await after(steps(), async (_id, controller) => controller.abort())).toEqual({ pressable: false, press: 409 });
  // Ended elsewhere (an approval whose result `endCard` writes), before and after that end.
  let ended!: { place: string; ref: string };
  expect(await after(steps({ endedElsewhere: true, posted: (notice) => { ended = notice; } }), async (_id, controller) => {
    controller.abort();
    await f.chat.endCard("work", ended as never, "<b>Expired.</b>", "Expired");
  })).toEqual({ pressable: false, press: 409 });
  await f.chat.stop();
});

test("an ended scout run is read-only even while still placed; titles are masked; a malformed path is a 400", async () => {
  const f = await setup();
  const scout = { definition: "general", parent: "sibling", homePath: "/tmp", instructions: "x", network: { kind: "allowlist" as const, allow: [] } };
  await f.reload(work([{ name: "sibling", title: `Sibling ${SECRET}` }, { name: "chair" }, { name: "scout-1", title: "Researcher", scout }]));
  await f.chat.reply("work", "scout-1", "its card", undefined, undefined, "regular", "pet:scout-1@c2"); // its thread opened
  f.ended.push({ name: "scout-1", title: `Researcher ${SECRET}`, emoji: "🔭", parent: "sibling" });
  const agents = (await f.call("GET", "/chat")).body as ChatAgentsView;
  expect(agents.agents.map((agent) => [agent.name, agent.title, agent.ended ?? false])).toEqual([
    ["sibling", `Sibling ${CHAT_MARKER}`, false], ["chair", "Chair", false], ["scout-1", `Researcher ${CHAT_MARKER}`, true],
  ]);
  expect((await f.call("GET", "/pets/scout-1/chat")).body).toMatchObject({ title: `Researcher ${CHAT_MARKER}`, channels: [{ writable: false }] });
  expect((await f.call("POST", "/pets/scout-1/chat/messages", { text: "more", incarnation: null })).status).toBe(403);
  expect((await f.call("POST", "/pets/scout-1/chat/press", { status: "x" })).status).toBe(403);
  expect(await f.call("GET", "/pets/%E0%A4%A/chat")).toEqual({ status: 400, body: { error: "the address is not valid: a % that is no escape" } });
  await f.chat.stop();
});

test("a write's outcome is said as it is: replaced when another bot has the name by the time the channel takes it", async () => {
  const f = await setup();
  const old = f.records.incarnations.ensure("work", "sibling", "bot")!;
  expect(await f.chat.hostWrite("work", "sibling", "to the old one", old.id)).toMatchObject({ outcome: "delivered" });
  f.records.incarnations.retire(old.id);
  f.records.incarnations.ensure("work", "sibling", "bot");
  expect(await f.chat.hostWrite("work", "sibling", "late", old.id)).toEqual({ outcome: "replaced" });
  expect(f.delivered.map((each) => each.text)).toEqual(["to the old one"]);
  await f.chat.stop();
});

test("a bot under the name of a scout run that ended is that name's now: listed, readable and writable as itself", async () => {
  const f = await setup();
  await f.reload(work([{ name: "sibling", title: "Sibling" }, { name: "chair" }, { name: "scout-1", title: "New bot" }]));
  f.ended.push({ name: "scout-1", title: "Researcher", emoji: "🔭", parent: "sibling" });
  const agents = ((await f.call("GET", "/chat")).body as ChatAgentsView).agents;
  expect(agents.filter((agent) => agent.name === "scout-1")).toEqual([{ name: "scout-1", title: "New bot", emoji: "🤖", role: "bot", incarnation: null }]);
  expect((await f.call("GET", "/pets/scout-1/chat")).body).toMatchObject({ title: "New bot", channels: [{ writable: true }] });
  expect(await f.write("hello", "scout-1")).toEqual({ status: 200, body: { id: "m1" } });
  await f.chat.stop();
});

test("a card whose end is written (endCard) is over at once, even before its own request settles: its last token is a 409, nothing runs", async () => {
  const f = await setup();
  let posted!: { place: string; ref: string };
  const acted: number[] = [];
  void f.chat.ownerCard("work", "sibling", {
    text: "<b>Send it?</b>", format: "html", start: 0, endedElsewhere: true, posted: (notice) => { posted = notice; },
    press: (state, index) => { acted.push(index); return state + 1; },
    view: (state) => (state === 0 ? { choices: [["Send"], ["Don't send"]] } : { outcome: "Sent" }),
  }, new AbortController().signal, "web:admin");
  await waitFor(() => f.records.recordById("work", "c2", "m1") !== undefined && posted !== undefined);
  const token = (await f.page()).entries[0]!.buttons!.state;
  await f.chat.endCard("work", posted as never, "<b>Expired.</b>", "Expired");
  expect((await f.page()).entries[0]!.buttons?.pressable ?? false).toBe(false);
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state: token })).status).toBe(409);
  expect(acted).toEqual([]);
  await f.chat.stop();
});

test("a Gmail approval too long to show in full is refused (D-50): never posted, so neither the web chat nor the CLI has a token for it; the bot is told", async () => {
  const f = await setup();
  let executed = false;
  const writes = new ConnectorWrites(new SqliteStore(":memory:"), approvalCards(f.chat, () => "UTC").connector);
  // 12000 " in the email's text: 72000 units escaped, past what any client renders.
  const params = { to: ["someone@example.com"], subject: "Report", text: `${'"'.repeat(12_000)}\nThe last line.` };
  const asked = writes.run({ caller: { house: "work", pet: "sibling" }, provider: "google", connection: "g1", account: "owner@example.com", operation: "gmail.messages.send", params, preview: (reviewed) => googleApprovalPreview("gmail.messages.send", reviewed), validate: () => {}, execute: async () => { executed = true; return { sent: true }; }, clientRequestId: "long-mail", signal: new AbortController().signal });
  await expect(asked).rejects.toThrow(TOO_LONG_TO_REVIEW);
  expect(executed).toBe(false);
  expect(writes.status({ house: "work", pet: "sibling" }, () => true)).toMatchObject([{ state: "cancelled" }]);
  // No card anywhere: nothing in the web chat to press, nothing posted to the DM.
  expect((await f.page()).entries).toEqual([]);
  expect(f.dm.calls.filter((call) => /^(notice|post) /.test(call))).toEqual([]);
  await f.chat.stop();
});

test("a card of Household's that grows past the render cap takes no press: no token in the web chat or the CLI, its last one a 409", async () => {
  const f = await setup();
  const acted: number[] = [];
  const big = `<b>Send this?</b>\n<blockquote>${"x".repeat(RENDER_CAP)}</blockquote>`;
  void f.chat.ownerCard("work", "sibling", {
    text: "<b>Prepare it?</b>", format: "html", start: 0,
    press: (state, index) => { acted.push(index); return state + 1; },
    view: (state) => (state === 0 ? { choices: [["Prepare"]] } : state === 1 ? { choices: [["Send"]], text: big } : { outcome: "Sent" }),
  }, new AbortController().signal, "web:admin");
  await waitFor(() => f.records.recordById("work", "c2", "m1") !== undefined);
  const first = (await f.page()).entries[0]!;
  expect(first.buttons).toMatchObject({ pressable: true });
  expect(await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state: first.buttons!.state })).toEqual({ status: 200, body: {} });
  const grown = (await f.page()).entries[0]!;
  expect(grown.buttons).toMatchObject({ rows: [["Send"]], pressable: false, state: "" });
  expect(entryLines(grown, { house: "work", pet: "sibling" }).some((line) => line.includes("--state"))).toBe(false);
  expect((await f.call("POST", "/pets/sibling/chat/press", { message: "m1", index: 0, state: first.buttons!.state })).status).toBe(409);
  expect(acted).toEqual([0]);
  await f.chat.stop();
});

test("a plan too long to show in full is never put in the chat (D-50): it is answered in the terminal", async () => {
  const f = await setup();
  const answer = await f.chat.ask("work", "sibling", { kind: "plan", plan: '"'.repeat(16_000) }, new AbortController().signal);
  expect(answer).toBeUndefined();
  expect((await f.page()).entries).toEqual([]);
  expect(f.dm.calls.filter((call) => /^(notice|post) /.test(call))).toEqual([]);
  expect(f.lines.some((line) => line.includes(`the dialog could not be shown (${TOO_LONG_TO_REVIEW})`))).toBe(true);
  await f.chat.stop();
});

test("QA m11: the ended runs the chat names: by title and number under their bot, ended ones only", () => {
  const run = (over: Partial<Parameters<typeof endedRunsOf>[0][number]>) => ({ id: "scout-1", status: "done", scout: "scout", number: 2, parent: "sibling", definition: { title: "Scout", emoji: "🧭" }, ...over }) as Parameters<typeof endedRunsOf>[0][number];
  expect(endedRunsOf([run({}), run({ id: "scout-2", status: "failed", number: 3 }), run({ id: "scout-3", status: "running" })])).toEqual([
    { name: "scout-1", title: "Scout #2", emoji: "🧭", parent: "sibling" },
    { name: "scout-2", title: "Scout #3", emoji: "🧭", parent: "sibling" },
  ]);
});

test("QA m11 (GPT 7): a run whose thread opened stays listed and readable after a later failure; one that failed before it opened is not listed", async () => {
  const f = await setup();
  // Its VM failed after its thread opened (its card is there): readable.
  await openedRun(f, "scout-late");
  f.ended.push({ name: "scout-late", title: "Scout #4", emoji: "🧭", parent: "sibling" });
  // Its launch failed before its thread opened (a start time recorded, no thread): nothing to read.
  f.ended.push({ name: "scout-early", title: "Scout #5", emoji: "🧭", parent: "sibling" });
  const agents = ((await f.call("GET", "/chat")).body as ChatAgentsView).agents.map((agent) => agent.name);
  expect(agents).toContain("scout-late");
  expect(agents).not.toContain("scout-early");
  expect((await f.page("scout-late")).entries.map((entry) => entry.body)).toEqual([{ markup: "markdown", text: "its card" }]);
  await f.chat.stop();
});
