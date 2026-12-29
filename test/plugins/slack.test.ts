import { afterEach, expect, test } from "bun:test";
import { SlackBot } from "../../src/plugins/slack/bot.ts";
import { SlackChannel } from "../../src/plugins/slack/channel.ts";
import { slackError, SlackWebApi } from "../../src/plugins/slack/api.ts";
import { parseInbound, type SlackPayload } from "../../src/plugins/slack/events.ts";
import { blocks, pieces, choiceBlocks, choiceValue, quietMarkdown } from "../../src/plugins/slack/render.ts";
import type { SlackApi } from "../../src/plugins/slack/api.ts";
import type { InboundMessage, MessageRef, SenderRef } from "../../src/core/channel";
import { DownloadRefused, RateLimited, StatusGone } from "../../src/core/channel";
import { HouseholdError } from "../../src/core/errors";
import { pluginLib } from "../../src/app/plugin-host";
import { isSlackOwner, isSlackChat, slackTokenCheck } from "../../src/plugins/slack/kind.ts";
import { slackRegistry, testRuntime } from "./slack-kit";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { approvalCard } from "../../src/core/approvals";
import { channelKey, petPlaceKey } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { whatsappApprovalPreview } from "../../src/infra/whatsapp/operations";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { EventLog } from "../../src/infra/event-log";
import { tempDir, waitFor } from "../helpers";

const pet = { id: "pet:sibling@slack-private:TTEST:DTEST", kind: "pet-thread" as const, title: "🐾 Sibling" };
const inbox = { id: "inbox", kind: "house-inbox" as const, title: "Inbox" };
const ref = (ts: string) => `slack.TTEST.DTEST.${ts}` as MessageRef;
const stops: (() => Promise<void>)[] = [];
const lib = pluginLib();
/** Core's kinds and platforms with the Slack plugin's (as a running Household has them while it is on). */
const registry = slackRegistry();
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });
function setup(state = new Map<string, string>()) {
  const errors: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let serial = 0;
  let fail: { method: string; error: Error } | undefined;
  const api: SlackApi = { async call<T>(method: string, params = {}): Promise<T> {
    calls.push({ method, params });
    if (fail?.method === method) { const error = fail.error; fail = undefined; throw error; }
    const results: Record<string, object> = {
      "auth.test": { team_id: "TTEST", user_id: "UBOT", bot_id: "BBOT", user: "household" },
      "conversations.info": { channel: { is_im: true } },
      "chat.postMessage": { ts: `1700000000.${String(++serial).padStart(6, "0")}` },
      "chat.getPermalink": { permalink: "https://example.slack.com/archives/DTEST/p1700000000000001" },
      "files.info": { file: { url_private: "https://evil.invalid/file", size: 10 } },
    };
    return (results[method] ?? { ok: true }) as T;
  } };
  const received: InboundMessage[] = [];
  const listeners = new Map<string, (...args: any[]) => void>();
  let starts = 0, disconnects = 0;
  const bot = new SlackBot({ token: "xoxb-fake-local-test-only-000000", appToken: "xapp-fake-local-test-only-000000", runtime: testRuntime({ state: { get: (key) => state.get(key), set: (key, value) => void state.set(key, value) }, log: { info() {}, error(message) { errors.push(message); } } }), api, socket: () => ({ on: (event, listener) => listeners.set(event, listener), start: async () => { starts++; }, disconnect: async () => { disconnects++; } }) });
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async message => { received.push(message); });
  stops.push(() => channel.stop());
  const incoming = (id: string, event: object, extra: object = {}) => bot.take({ team_id: "TTEST", event_id: id, event: { type: "message", user: "UOWNER", channel: "DTEST", ts: "1700000001.000001", text: "Hello", ...event }, ...extra });
  return { bot, channel, state, calls, errors, received, listeners, incoming, fail: (method: string, error: Error) => { fail = { method, error }; }, counts: () => ({ starts, disconnects }) };
}

test("Slack is a private registered channel; identities are workspace scoped", () => {
  expect(registry.kinds().get("slack-private")?.audience).toBe("private");
  expect(registry.platforms().get("slack")?.valid("TTEST:UOWNER")).toBe(true);
  expect(isSlackOwner("UOWNER")).toBe(false);
  expect(isSlackChat("TTEST:CTEAM")).toBe(false);
  const { channel } = setup();
  expect(channel.isSender("slack.user.TTEST.UOWNER" as SenderRef, "TTEST:UOWNER")).toBe(true);
  expect(channel.isSender("slack.user.TOTHER.UOWNER" as SenderRef, "TTEST:UOWNER")).toBe(false);
});

test("one persistent root thread per pet, concurrent sends and reload reuse it", async () => {
  const s = setup();
  await Promise.all([s.channel.post(pet, "First"), s.channel.post(pet, "Second")]);
  const posts = s.calls.filter(call => call.method === "chat.postMessage");
  expect(posts).toHaveLength(3);
  const thread = posts[1]!.params.thread_ts;
  expect(posts[2]!.params.thread_ts).toBe(thread);
  expect(posts[0]!.params.thread_ts).toBeUndefined();
  const resumed = new SlackChannel(s.bot, "TTEST:DTEST");
  await resumed.post(pet, "Third");
  expect(s.calls.filter(call => call.method === "chat.postMessage")).toHaveLength(4);
  expect(await resumed.placeLink(pet)).toContain("/archives/DTEST/");
  await resumed.retitle({ ...pet, title: "Renamed" });
  expect(s.calls.at(-1)?.method).toBe("chat.update");
});

test("inbox, pet thread, duplicate events, edits, and bot loops", async () => {
  const s = setup();
  await s.channel.ensurePlace(pet);
  const thread = s.state.get(`slack.TTEST.DTEST.thread.${pet.id}`)!;
  await s.incoming("Ev1", {});
  await s.incoming("Ev1", {});
  await s.incoming("Ev2", { thread_ts: thread });
  await s.incoming("Ev3", { thread_ts: "999.111" });
  await s.incoming("Ev4", { bot_id: "BOTHER" });
  await s.incoming("Ev5", { user: "UBOT" });
  await s.incoming("Ev6", { subtype: "message_changed", message: { user: "UOWNER", text: "edited", ts: "1700000001.000001", thread_ts: thread, edited: { ts: "1700000002.000002" } } });
  expect(s.received).toHaveLength(3);
  expect(s.received[0]?.place).toBeUndefined();
  expect(s.received[1]?.place).toBe(pet.id);
  expect(s.received[2]).toMatchObject({ kind: "text", edits: ref("1700000001.000001"), text: "edited" });
  expect(JSON.stringify(s.received)).not.toContain("xoxb");
  await s.channel.stop();
  const resumed = setup(s.state);
  await resumed.incoming("Ev1", {});
  expect(resumed.received).toHaveLength(0);
});

test("rejects unknown chats, groups and wrong workspaces before dispatch", async () => {
  const s = setup();
  await s.incoming("Ev1", { channel: "DOTHER" });
  await s.incoming("Ev2", { channel: "CTEAM" });
  await s.incoming("Ev3", {}, { team_id: "TOTHER" });
  expect(s.received).toHaveLength(0);
  const other = new SlackChannel(s.bot, "TOTHER:DTEST");
  await expect(other.post(inbox, "must not send")).rejects.toThrow("different workspaces");
  expect(s.calls.some(call => call.method === "chat.postMessage")).toBe(false);
});

test("Slack automatic domain links remain usable in secret commands; custom labels retain their target", async () => {
  const s = setup();
  await s.incoming("EvDomain", { text: "  !secret weather SYNTHETIC <http://example.com|example.com>" });
  expect(s.received[0]).toMatchObject({ text: "/secret weather SYNTHETIC example.com" });
  await s.incoming("EvLink", { text: "<https://evil.invalid|example.com> &lt;literal&gt;" });
  expect(s.received[1]).toMatchObject({ text: "example.com (https://evil.invalid) <literal>" });
});

test("any text starting with Slack's !secret reads as /secret, written well or not, so Household's check for a /secret it cannot read sees it; !stop only as the word", async () => {
  const s = setup();
  for (const [id, text] of [["EvA", "!secretqa SYNTHETIC example.com"], ["EvB", "!Secret:x"], ["EvC", " !SECRET"], ["EvD", "!stopping now"], ["EvE", "!stop"]]) await s.incoming(id!, { text });
  expect(s.received.map((message) => (message as { text: string }).text)).toEqual(["/secretqa SYNTHETIC example.com", "/Secret:x", "/SECRET", "!stopping now", "/stop"]);
  // Written in Slack's spelling: a command, never a path, whatever follows (`commandSpelling`); one written with / is not marked.
  await s.incoming("EvF", { text: "!Secret:synthetic/value" });
  await s.incoming("EvG", { text: "!secret/x" });
  await s.incoming("EvH", { text: "/secrets/config.ts" });
  expect(s.received.map((message) => [(message as { text: string }).text, (message as { commandSpelling?: true }).commandSpelling])).toEqual([
    ["/secretqa SYNTHETIC example.com", true], ["/Secret:x", true], ["/SECRET", true], ["!stopping now", undefined], ["/stop", true],
    ["/Secret:synthetic/value", true], ["/secret/x", true], ["/secrets/config.ts", undefined],
  ]);
});

test("button indexes, owner identity and resolution survive a channel restart", async () => {
  const s = setup();
  const [post] = await s.channel.notice(pet, "Approve network?", [["Allow once"], ["Deny"]]);
  const thread = s.state.get(`slack.TTEST.DTEST.thread.${pet.id}`)!;
  const ts = post!.slice("slack.TTEST.DTEST.".length);
  const body: SlackPayload = { type: "block_actions", team: { id: "TTEST" }, user: { id: "UOWNER", name: "Owner" }, channel: { id: "DTEST" }, container: { message_ts: ts }, message: { ts, thread_ts: thread }, actions: [{ action_id: "household_choice_1", value: "1", action_ts: "1700000003.000001", text: { text: "Deny" } }] };
  await s.bot.take(body);
  await s.bot.take(body);
  expect(s.received).toHaveLength(1);
  expect(s.received[0]).toMatchObject({ kind: "choice", index: 1, label: "Deny", answersTo: post, place: pet.id, from: { ref: "slack.user.TTEST.UOWNER" } });
  const resumed = new SlackChannel(s.bot, "TTEST:DTEST");
  await resumed.resolve(post!, "Denied by owner");
  const changed = s.calls.at(-1)!.params;
  expect(JSON.stringify(changed.blocks)).toContain("Denied by owner");
  expect(JSON.stringify(changed.blocks)).not.toContain("household_choice_");
  expect(changed.text).toContain("Approve network?");
});

test("#165 a card's tag rides in each button's value after its index and comes back with the press; a value with a malformed tag is no press", async () => {
  const s = setup();
  const tag = "Ab_-0123456789abcdefghij";
  const [post] = await s.channel.notice(pet, "Send it?", Object.assign([["Send"], ["Don't send"]], { tag }));
  const sent = s.calls.find((call) => call.method === "chat.postMessage" && JSON.stringify(call.params.blocks).includes("household_choice"))!;
  const values = JSON.stringify(sent.params.blocks).match(/"value":"[^"]*"/g);
  expect(values).toEqual([`"value":"0.${tag}"`, `"value":"1.${tag}"`]);
  const thread = s.state.get(`slack.TTEST.DTEST.thread.${pet.id}`)!;
  const ts = post!.slice("slack.TTEST.DTEST.".length);
  const press = (value: string, at: string): SlackPayload => ({ type: "block_actions", team: { id: "TTEST" }, user: { id: "UOWNER", name: "Owner" }, channel: { id: "DTEST" }, container: { message_ts: ts }, message: { ts, thread_ts: thread }, actions: [{ action_id: "household_choice_1", value, action_ts: at, text: { text: "Don't send" } }] });
  await s.bot.take(press(`1.${tag}`, "1700000004.000001"));
  await s.bot.take(press("1.short", "1700000004.000002"));
  await s.bot.take(press(`0.${tag}`, "1700000004.000003")); // its index is not its action's
  expect(s.received).toHaveLength(1);
  expect(s.received[0]).toMatchObject({ kind: "choice", index: 1, label: "Don't send", answersTo: post, tag });
});

test("#165 a card whose post's answer was lost: a press on it brings back its text, so its buttons can be taken away (resolved, or a split card's result beside it) with its text left as it is", async () => {
  for (const how of ["resolve", "split"] as const) {
    const s = setup();
    await s.channel.ensurePlace(pet);
    s.fail("chat.postMessage", Object.assign(new Error("timeout"), { postFailure: "uncertain" }));
    const tag = "A".repeat(22);
    await expect(s.channel.notice(pet, "Send it?", Object.assign([["Send"]], { tag }))).rejects.toThrow("timeout");
    const thread = s.state.get(`slack.TTEST.DTEST.thread.${pet.id}`)!;
    const ts = "1700000001.000007";
    await s.bot.take({ type: "block_actions", team: { id: "TTEST" }, user: { id: "UOWNER" }, channel: { id: "DTEST" }, container: { message_ts: ts }, message: { ts, thread_ts: thread, text: "🏠 *Household* Send it?" }, actions: [{ action_id: "household_choice_0", value: `0.${tag}`, action_ts: "1700000004.000001", text: { text: "Send" } }] });
    const pressed = s.received[0] as Extract<InboundMessage, { kind: "choice" }>;
    expect(pressed).toMatchObject({ kind: "choice", index: 0, tag });
    if (how === "resolve") await s.channel.resolve(pressed.answersTo, "No longer relevant");
    else { await s.channel.setChoices(pressed.answersTo, []); await s.channel.notice(pet, "→ Card 1 · Send it?: Sent ✓ 09:41"); }
    const update = s.calls.find((call) => call.method === "chat.update")!;
    expect(update.params).toMatchObject({ ts, text: "🏠 *Household* Send it?" });
    expect(JSON.stringify(update.params.blocks)).not.toContain("household_choice");
    expect(JSON.stringify(update.params.blocks)).toContain("Send it?");
    if (how === "resolve") expect(JSON.stringify(update.params.blocks)).toContain("No longer relevant");
    else expect(JSON.stringify(s.calls.filter((call) => call.method === "chat.postMessage").at(-1)!.params.text)).toContain("Sent ✓ 09:41");
  }
});

test("#165 a button's value is read strictly: text only, its index as written (no leading zero), a tag of 16 to 32 characters or none", () => {
  const tag = (n: number) => "a".repeat(n);
  expect(choiceValue("1")).toEqual({ index: 1 });
  expect(choiceValue("0")).toEqual({ index: 0 });
  expect(choiceValue("999")).toEqual({ index: 999 });
  expect(choiceValue(`1.${tag(16)}`)).toEqual({ index: 1, tag: tag(16) });
  expect(choiceValue(`1.${tag(32)}`)).toEqual({ index: 1, tag: tag(32) });
  for (const value of [1, [1], "01", "1000", "1.", `1.${tag(15)}`, `1.${tag(33)}`, "", undefined, null, { toString: () => "1" }]) expect(choiceValue(value)).toBeUndefined();
});

test("status is one editable post with stop, then deleted; errors retain core semantics", async () => {
  const s = setup();
  const status = await s.channel.postStatus(pet, { state: "working", line: "Reading files", stop: "Stop" });
  await s.channel.editStatus(status, { state: "working", line: "Running checks", stop: "Stop" });
  expect(s.calls.at(-1)?.params.ts).toBe(status.slice("slack.TTEST.DTEST.".length));
  s.fail("chat.update", new RateLimited(1500));
  await expect(s.channel.editStatus(status, { state: "over", title: "Stopped" })).rejects.toBeInstanceOf(RateLimited);
  s.fail("chat.update", slackError(lib, "message_not_found"));
  await expect(s.channel.editStatus(status, { state: "over", title: "Stopped" })).rejects.toBeInstanceOf(StatusGone);
  await s.channel.dropStatus(status);
  expect(s.calls.at(-1)?.method).toBe("chat.delete");
});

test("Slack's refusal of a post reaches the bot that sent it: its code, with a hint for the common ones; a rate limit says when", async () => {
  const s = setup();
  await s.channel.post(pet, "warm-up"); // the thread exists
  s.fail("chat.postMessage", slackError(lib, "not_in_channel"));
  const refused = await s.channel.post(pet, "Hi").catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(HouseholdError);
  expect((refused as Error).message).toBe("Slack refused the call: not_in_channel (the bot is not a member of this channel; ask your human to invite it)");
  expect(slackError(lib, "ratelimited_weird").message).toBe("Slack refused the call: ratelimited_weird");
  expect(new RateLimited(1500)).toBeInstanceOf(HouseholdError);
  expect(new RateLimited(1500).message).toBe("rate limited: retry after 2 s");
});

test("delivery reaction replaces prior reaction; reactions and file handles parse without URLs", async () => {
  const s = setup();
  await s.channel.delivered(ref("1700000001.000001"));
  await s.channel.react(ref("1700000001.000001"), "✅");
  expect(s.calls.slice(-3).map(call => [call.method, call.params.name])).toEqual([["reactions.add", "eyes"], ["reactions.remove", "eyes"], ["reactions.add", "white_check_mark"]]);
  // A bot's reaction by Slack name, as Household passes it on (`Chat.react`): plain, colon-wrapped, a +1.
  for (const name of ["party_parrot", ":rocket:", "+1"]) await s.channel.react(ref("1700000001.000001"), name);
  expect(s.calls.filter(call => call.method === "reactions.add").slice(-3).map(call => call.params.name)).toEqual(["party_parrot", "rocket", "+1"]);
  await s.incoming("EvR", { type: "reaction_added", reaction: "tada", event_ts: "1700000002.000001", item: { type: "message", channel: "DTEST", ts: "1700000001.000001" } });
  expect(s.received[0]).toMatchObject({ kind: "reaction", added: ["tada"] });
  await s.incoming("EvF", { files: [{ id: "FFILE", name: "proof.txt", size: 10, mimetype: "text/plain" }] });
  const message = s.received[1]!;
  if (message.kind !== "text") throw new Error("expected text");
  expect(String(message.attachments?.[0]?.file)).toBe("slack.TTEST.DTEST.file.FFILE");
  await expect(s.channel.download(message.attachments![0]!, new AbortController().signal)).rejects.toBeInstanceOf(DownloadRefused);
  expect("removeMessage" in s.channel).toBe(false); // Bot cannot delete another user's message.
});

test("multiple channels share a socket; leaving one cannot disconnect the other", async () => {
  const s = setup();
  const other = new SlackChannel(s.bot, "TTEST:DOTHER");
  const got: InboundMessage[] = [];
  other.start(async message => { got.push(message); });
  stops.push(() => other.stop());
  await s.incoming("Ev1", { channel: "DOTHER" });
  expect(got).toHaveLength(1);
  await s.channel.stop();
  expect(s.counts().disconnects).toBe(0);
  await s.incoming("Ev2", { channel: "DOTHER" });
  expect(got).toHaveLength(2);
  await other.stop();
  expect(s.counts().disconnects).toBe(1);
});

test("fast socket acknowledgement; failing handler does not poison the queue", async () => {
  const s = setup();
  let acked = false, failed = false;
  s.channel.start(async () => { expect(acked).toBe(true); if (!failed) { failed = true; throw new Error("failure"); } });
  const body = { team_id: "TTEST", event_id: "Ev1", event: { type: "message", user: "UOWNER", channel: "DTEST", ts: "1700000001.000001", text: "test" } };
  s.listeners.get("slack_event")!({ body, ack: async () => { acked = true; } });
  await Bun.sleep(10);
  expect(failed).toBe(true);
  await s.bot.take(body); // Failure was not marked delivered.
  expect(JSON.parse(s.state.get("slack.TTEST.BBOT.seen")!)).toEqual(["Ev1"]);
});

test("a socket event of another shape is ignored and said in the log, never thrown at the SDK", async () => {
  const s = setup();
  let acked = 0;
  for (const event of [undefined, null, "event", { ack: async () => { acked++; } }, { body: {}, ack: "yes" }, { body: null, ack: async () => { acked++; } }, { body: [], ack: async () => { acked++; } }]) {
    expect(() => s.listeners.get("slack_event")!(event)).not.toThrow();
  }
  expect(acked).toBe(0);
  expect(s.errors).toEqual(Array(7).fill("Slack event of an unknown shape ignored; no content logged"));
  // An acknowledgement that throws at once is logged like one that fails later.
  s.listeners.get("slack_event")!({ body: { team_id: "TOTHER" }, ack: () => { throw new Error("socket closed"); } });
  await Bun.sleep(10);
  expect(s.errors.at(-1)).toBe("Slack acknowledgement failed");
});

test("plain rendering, Block Kit limits, Unicode and disabled mass mentions", () => {
  expect(pieces(lib, "🐾".repeat(5601)).map(part => [...part].length)).toEqual([2800, 2800, 1]);
  expect(choiceBlocks(lib, [["A", "B"], ["C"]])).toMatchObject([{ elements: [{ value: "0" }, { value: "1" }, { value: "2" }] }]);
  expect(quietMarkdown("<!channel> <https://example.com|Link>")).toBe("&lt;!channel&gt; <https://example.com|Link>");
  expect(blocks(lib, "Hello")).toMatchObject([{ text: { verbatim: true } }]);
  expect(parseInbound({ event: { type: "message", user: "U1", ts: "bad", text: "x" } }, "slack.T.D", "T", () => undefined)).toBeUndefined();
});

test("real Web API client talks HTTP, token checks sanitize errors, rate limits do not sleep", async () => {
  let rate = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    expect(request.headers.get("authorization")).toBe("Bearer xoxb-test-token-00000000000000000000");
    if (rate) return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
    return Response.json({ ok: true, team_id: "TTEST", bot_id: "BBOT", user_id: "UBOT", user: "household" });
  } });
  try {
    const check = slackTokenCheck(testRuntime(), `http://127.0.0.1:${server.port}/`);
    const token = "xoxb-test-token-00000000000000000000";
    expect((await check.accept(token)).identity).toBe("TTEST:BBOT");
    expect(check.identityOf(token)).toBe("TTEST:BBOT");
    rate = true;
    await expect(new SlackWebApi(token, testRuntime(), `http://127.0.0.1:${server.port}/`).call("auth.test")).rejects.toBeInstanceOf(RateLimited);
  } finally { server.stop(true); }
});

test("an inbox's event in Slack: its inbox on top, its title linked, its text quoted and cut to length", async () => {
  const s = setup();
  await s.channel.inboxPost!(inbox, { inbox: "cve.now <feed>", title: "CVE | 1", text: "Line one\n<!here> two", url: "https://cve.now/x?a=1&b=2" });
  expect(s.calls.at(-1)?.params.text).toBe("📥 *cve.now &lt;feed&gt;*\n*<https://cve.now/x?a=1&amp;b=2|CVE ¦ 1>*\n> Line one\n> &lt;!here&gt; two");
  await s.channel.inboxPost!(inbox, { inbox: "feed", title: "Odd link", text: "", url: "https://example.com/a|b" });
  expect(s.calls.at(-1)?.params.text).toBe("📥 *feed*\n*Odd link*");
});

test("Household HTML retains emphasis, quotes, code and safe links in Slack", async () => {
  const { slackHtml } = await import("../../src/plugins/slack/html.ts");
  expect(slackHtml('<b>Launch scout</b>\n\nTask:\n<blockquote>First line\n&lt;!here&gt; &amp; &#128062;</blockquote>\n\nKey: <code>API_KEY</code>\n<i>Optional</i> <s>old</s>')).toBe('*Launch scout*\n\nTask:\n> First line\n> &lt;!here&gt; &amp; 🐾\n\nKey: `API_KEY`\n_Optional_ ~old~');
  expect(slackHtml('<pre><code class="language-sh">echo &quot;ok&quot;</code></pre>')).toBe('```\necho "ok"\n```');
  expect(slackHtml('<a href="https://example.com/?a=1&amp;b=2">Open</a>')).toBe('<https://example.com/?a=1&amp;b=2|Open>');
  expect(slackHtml('<a href="javascript:alert(1)">Open</a> &lt;b&gt;literal&lt;/b&gt;')).toBe('Open &lt;b&gt;literal&lt;/b&gt;');
  const s = setup();
  const [posted] = await s.channel.notice(inbox, '<b>Approval</b>\nUse <code>/secret demo</code>', [["Run"], ["Cancel"]], "html");
  expect(s.calls.at(-1)?.params.text).toBe('🏠 *Household*\n*Approval*\nUse `!secret demo`');
  await s.channel.setChoices(posted!, [], undefined, { text: '<b>Started</b>\n<code>demo</code>', format: "html" });
  expect(s.calls.at(-1)?.params.text).toBe('🏠 *Household*\n*Started*\n`demo`');
  await s.channel.resolve(posted!, "Done");
  expect(s.calls.at(-1)?.params.text).toBe('🏠 *Household*\n*Started*\n`demo`');
});

test("all managed-secret request templates render in Slack with native approval buttons", async () => {
  const { secretCard } = await import("../secret-card");
  const s = setup();
  for (const action of ["create", "update", "delete"] as const) {
    const card = await secretCard(action);
    const view = card.view(card.start);
    if (!("choices" in view)) throw new Error("Expected approval choices");
    const [posted] = await s.channel.notice(inbox, card.text, view.choices, card.format);
    const sent = s.calls.at(-1)!.params;
    expect(sent.text).toContain("Read A &amp; B &lt;safely&gt;");
    expect(sent.text).not.toContain("SYNTHETIC_PRIVATE_VALUE");
    const actions = (sent.blocks as any[]).find(block => block.type === "actions").elements;
    expect(actions.map((button: any) => button.text.text)).toEqual(action === "create" ? ["Cancel request"] : [`Yes, ${action}`, "Cancel"]);
    if (action === "delete") expect(actions[0].style).toBe("danger");
    if (action === "update") expect(actions[0].style).toBe("primary");
    if (action === "create") expect(sent.text).toContain("!secret");
    await s.channel.resolve(posted!, "Cancelled");
    expect((s.calls.at(-1)!.params.blocks as any[]).some(block => block.type === "actions")).toBe(false);
  }
});

test("a card shows a bot's /stop and /secret exactly as they would be sent; only Household's own command examples read !stop and !secret", async () => {
  const s = setup();
  const card = '<b>Send a Slack message to conversation C1?</b>\n\n<blockquote>Type /stop to stop, /secret to add one</blockquote>\n\nSubject: /stop now\n\nReply <code>/secret &lt;value&gt;</code>';
  await s.channel.notice(inbox, card, [["Send"], ["Don't send"]], "html");
  const text = s.calls.at(-1)!.params.text as string;
  expect(text).toContain("> Type /stop to stop, /secret to add one");
  expect(text).toContain("Subject: /stop now");
  expect(text).toContain("Reply `!secret &lt;value&gt;`");
  await s.channel.notice(inbox, "Send `/stop` here to cancel it. The bot wrote: “/stop it”", undefined, "plain");
  expect(s.calls.at(-1)!.params.text).toContain("Send `!stop` here to cancel it. The bot wrote: “/stop it”");
});

test("a card's notice split over posts: a long labelled line goes on under its label in the next post", async () => {
  const s = setup();
  const subject = Array.from({ length: 900 }, (_, at) => `S${at}`).join(" ");
  await s.channel.notice(inbox, `<b>Send an email to ann@example.org?</b>\n\nSubject: ${subject}`, [["Send"], ["Don't send"]], "html");
  const posts = s.calls.filter((call) => call.method === "chat.postMessage").map((call) => call.params.text as string);
  expect(posts.length).toBeGreaterThan(2);
  for (const post of posts.slice(1)) expect(post.startsWith("Subject: ") || post.startsWith("(continued) Subject: ")).toBe(true);
  expect(posts.slice(2).every((post) => post.startsWith("(continued) Subject: "))).toBe(true);
});

test("a card Slack posts in two pieces gets a reference even when short: Sol's 2,292-character card of short quoted lines", async () => {
  const posted: string[] = [];
  let serial = 0;
  const api: SlackApi = { async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === "chat.postMessage") posted.push(String(params.text));
    const results: Record<string, object> = { "auth.test": { team_id: "TTEST", user_id: "UBOT", bot_id: "BBOT", user: "household" }, "conversations.info": { channel: { is_im: true } }, "chat.postMessage": { ts: `1700000000.${String(++serial).padStart(6, "0")}` } };
    return (results[method] ?? { ok: true }) as T;
  } };
  const state = new SqliteStore(":memory:");
  const log = new EventLog(`${tempDir()}/slack.log`, () => {});
  const bot = new SlackBot({ token: "xoxb-fake-local-test-only-000000", appToken: "xapp-fake-local-test-only-000000", runtime: testRuntime({ state, log }), api, socket: () => ({ on: () => {}, start: async () => {}, disconnect: async () => {} }) });
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  const config = { kind: "slack-private" as const, token: "xoxb-synthetic", appToken: "xapp-synthetic", chat: "TTEST:DTEST", pets: ["sibling"], default: "sibling" };
  channel.setMainPlace(petPlaceKey("sibling", channelKey(config)));
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, people: { owners: [{ platform: "slack", id: "TTEST:UOWNER" }] }, pets: [{ name: "sibling" }], channels: [config] };
  const chat = new Chat({ send: () => ({ activity: "idle", queued: 1 }), answered() {}, fenced: () => undefined, reject: () => true, interrupt: async () => ({ status: "stopped" }) }, () => new Map([["work", new Map([[channelKey(config), { channel }]])]]), log, new Dialogs(log), state, undefined, { known: registry });
  const card = (lines: number, pad: string) => approvalCard(whatsappApprovalPreview("messages.send", { to: "Ann", address: "+34600111222", text: `${Array.from({ length: lines }, () => "ok").join("\n")}${pad}` })!, { account: "me", expiresAt: "2026-12-20T10:00:00.000Z", now: Date.parse("2026-12-20T09:41:00Z") });
  const text = card(720, "x".repeat(2292 - card(720, "").text.length)).text;
  expect(text.length).toBe(2292); // under any fixed threshold of 2,500
  expect(channel.noticePosts(text, "html")).toBe(2); // each quoted line gains Slack's quote mark
  try {
    await chat.setHouses([house]);
    const before = posted.length;
    void chat.ownerCard("work", "sibling", { text, format: "html", start: 0, view: () => ({ choices: [["Send"], ["Don't send"]] }), press: () => 0 }, new AbortController().signal);
    await waitFor(() => posted.length === before + 2);
    expect(posted.at(-1)).toContain("_Card 1_");
  } finally { await chat.stop(); state.close(); }
});

test("a chat that is no DM of its bot's workspace, as Slack answers its first post: the channel's problem says which, until Slack answers otherwise", async () => {
  const s = setup();
  const other = new SlackChannel(s.bot, "TOTHER:DTEST");
  other.start(async () => {});
  stops.push(() => other.stop());
  expect(other.readerProblem()).toBeUndefined(); // not asked yet
  await expect(other.post(pet, "Hi")).rejects.toThrow("different workspaces");
  expect(other.readerProblem()).toBe("its bot is of Slack workspace TTEST, not of its chat's (TOTHER): check the bot token and the chat");
  s.fail("conversations.info", slackError(lib, "channel_not_found"));
  await expect(s.channel.post(pet, "Hi")).rejects.toThrow("channel_not_found");
  expect(s.channel.readerProblem()).toBeUndefined(); // a refusal of the call is no answer about the chat
  await s.channel.post(pet, "Hi");
  expect(s.channel.readerProblem()).toBeUndefined();
});
