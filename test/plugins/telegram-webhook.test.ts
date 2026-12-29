import { afterEach, expect, test } from "bun:test";
import { BotReservations } from "../../src/app/bot-reservations";
import { telegramSetup } from "../../src/plugins/telegram/setup.ts";
import { SETUP_WEBHOOK_WORDS, WEBHOOK_WORDS, webhookHost } from "../../src/plugins/telegram/webhook.ts";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { testBot, testRuntime } from "./telegram-kit";

/*
 * A bot whose updates Telegram sends to a webhook: setup names it (by its host only) and removes it only when told to,
 * for the bot and the webhook the owner was shown, under the bot's lock, its waiting updates discarded so none of them
 * is ever taken for the owner; a watch or a running channel that meets Telegram's 409 for it says so in plain words.
 * All over the fake Bot API: no network.
 */

const TOKEN = `4242:${"W".repeat(35)}`;
const OTHER = `4343:${"V".repeat(35)}`;
const HOOK = "https://hooks.example.com/telegram/s3cr3t-path?token=abc123";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

function fake(reservations?: BotReservations) {
  const api = fakeTelegram(TOKEN, OTHER);
  stops.push(() => api.stop());
  return { api, setup: telegramSetup(testRuntime(api.url, reservations ? { reservations } : {})) };
}

/** A private message to the bot, as Telegram gives it. */
const message = (from: number, at = Math.floor(Date.now() / 1000)) => ({ message: { message_id: from, date: at, chat: { id: from, type: "private" }, from: { id: from, is_bot: false, first_name: `Sender ${from}` }, text: "hello" } }) as never;

test("a webhook set: setup's problem names its host only, never its path or query, by an id of this check; none set, no problem", async () => {
  const { api, setup } = fake();
  expect(await setup.botProblem!(TOKEN, "telegram-dm")).toBeUndefined();
  api.webhook.url = HOOK;
  const problem = await setup.botProblem!(TOKEN, "telegram-dm");
  expect(problem).toEqual({
    id: expect.stringMatching(/^webhook-[0-9a-f]{16}$/),
    says: "This bot sends its updates to a webhook (hooks.example.com). Household needs it removed to receive messages.",
    ask: "Remove it? Messages waiting for that webhook are discarded.",
    declined: "The webhook stays, so Household can't see messages to the bot: you type your ids instead, and the bot answers only once the webhook is removed (Telegram's deleteWebhook).",
  });
  for (const secret of ["s3cr3t", "abc123", "token="]) expect(JSON.stringify(problem)).not.toContain(secret);
  expect((await setup.botProblem!(TOKEN, "telegram-dm"))!.id).not.toBe(problem!.id); // each check its own
  expect(webhookHost("not a url")).toBe("an address");
});

test("removed on a yes, its waiting messages discarded: the wait then finds only a fresh one, never an old sender", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  for (let n = 1; n <= 101; n++) api.push(message(n)); // more than a page of messages for the other service
  const problem = await setup.botProblem!(TOKEN, "telegram-dm");
  await setup.fixBotProblem!(TOKEN, "telegram-dm", problem!.id);
  expect(api.sent("deleteWebhook")).toEqual([{ drop_pending_updates: true }]);
  expect(api.webhook.url).toBe("");
  const contacts: string[] = [];
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: (contact) => contacts.push(contact.id), onGroup: () => {} });
  await waitFor(() => api.sent("getUpdates").length >= 2);
  api.push(message(777));
  expect([await watching, contacts]).toEqual(["done", ["777"]]);
});

test("removed, then the setup given up: nothing queued is left to be taken for an owner later", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  api.push(message(5));
  await setup.fixBotProblem!(TOKEN, "telegram-dm", (await setup.botProblem!(TOKEN, "telegram-dm"))!.id);
  // A later wait, with nothing new: it times out, nobody suggested.
  const contacts: string[] = [];
  const end = await setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 300, onContact: (contact) => contacts.push(contact.id), onGroup: () => {} });
  expect([end, contacts]).toEqual(["timeout", []]);
});

test("a webhook removed elsewhere, its queue left: the wait reads past the whole backlog first, and suggests nobody until a fresh message comes", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  for (let n = 1; n <= 101; n++) api.push(message(n)); // more than a page, from as many senders
  const problem = await setup.botProblem!(TOKEN, "telegram-dm");
  api.webhook.url = ""; // the former service removed its own webhook, keeping its queue
  await setup.fixBotProblem!(TOKEN, "telegram-dm", problem!.id);
  expect(api.sent("deleteWebhook")).toEqual([]); // nothing left to remove: its queue is the wait's to read past
  const contacts: string[] = [];
  const quiet = await setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 400, onContact: (contact) => contacts.push(contact.id), onGroup: () => {} });
  expect([quiet, contacts]).toEqual(["timeout", []]);
  // A fresh message, once the wait reads: the one suggested.
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: (contact) => contacts.push(contact.id), onGroup: () => {} });
  const reads = api.sent("getUpdates").length;
  await waitFor(() => api.sent("getUpdates").length >= reads + 2);
  api.push(message(777));
  expect([await watching, contacts]).toEqual(["done", ["777"]]);
});

test("a yes goes only to the bot and the webhook the owner saw: another bot's token, a changed webhook, an unknown check are refused, nothing deleted", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  const problem = await setup.botProblem!(TOKEN, "telegram-dm");
  // The token changed while the check was under way: the yes is not that bot's.
  await expect(setup.fixBotProblem!(OTHER, "telegram-dm", problem!.id)).rejects.toThrow("that check is not this bot's, or it is too old: check the bot again");
  // The webhook moved before the yes: asked again, by host only.
  api.webhook.url = "https://elsewhere.example.net/hook?key=zzz";
  await expect(setup.fixBotProblem!(TOKEN, "telegram-dm", problem!.id)).rejects.toThrow("this bot's webhook changed since you were asked (it goes to elsewhere.example.net now): check the bot again");
  await expect(setup.fixBotProblem!(TOKEN, "telegram-dm", "webhook-0000000000000000")).rejects.toThrow("check the bot again");
  expect(api.sent("deleteWebhook")).toEqual([]);
  // A check used up is gone: asked again, then removed.
  await expect(setup.fixBotProblem!(TOKEN, "telegram-dm", problem!.id)).rejects.toThrow("check the bot again");
  await setup.fixBotProblem!(TOKEN, "telegram-dm", (await setup.botProblem!(TOKEN, "telegram-dm"))!.id);
  expect(api.sent("deleteWebhook")).toHaveLength(1);
});

test("never on a bot the config gives a channel: refused at its lock, and when one is saved while it looks, before the delete", async () => {
  let assigned: string | undefined;
  const reservations = new BotReservations(1_000, () => assigned);
  const { api, setup } = fake(reservations);
  api.webhook.url = HOOK;
  // Given to a channel before the yes.
  const first = await setup.botProblem!(TOKEN, "telegram-dm");
  assigned = "workspace work's channel DM";
  await expect(setup.fixBotProblem!(TOKEN, "telegram-dm", first!.id)).rejects.toThrow("workspace work's channel DM uses this bot now");
  // Saved while the yes looks at the webhook again: told to stop, so nothing is deleted.
  assigned = undefined;
  const second = await setup.botProblem!(TOKEN, "telegram-dm");
  let open!: () => void;
  api.gate("getWebhookInfo", new Promise<void>((resolve) => { open = resolve; }));
  const fixing = setup.fixBotProblem!(TOKEN, "telegram-dm", second!.id);
  await waitFor(() => api.sent("getWebhookInfo").length >= 3);
  reservations.stopShort("telegram:4242", "a channel of this bot was saved");
  open();
  await expect(fixing).rejects.toThrow("a channel of this bot was saved: setup changes nothing on this bot");
  expect(api.sent("deleteWebhook")).toEqual([]);
});

test("a watch that meets the webhook's 409 says what it is and how to remove it, not Telegram's words", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: () => {}, onGroup: () => {} });
  await expect(watching).rejects.toThrow(SETUP_WEBHOOK_WORDS);
});

test("a running channel's bot with a webhook: its problem and log say so, with a way out that works for a bot in use; info first, an ERROR from the second, not repeated", async () => {
  const { api } = fake();
  api.webhook.url = HOOK;
  const lines: string[] = [];
  const runtime = testRuntime(api.url, { log: { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) } });
  const bot = testBot(api.url, { token: TOKEN, name: "workspace work", runtime, retryMs: 1 });
  stops.push(() => bot.halt());
  bot.listen({ take: async () => {} });
  await waitFor(() => api.sent("getUpdates").length >= 4);
  expect(WEBHOOK_WORDS).toBe("A webhook is set for this bot, so Household can't read its messages. Remove the webhook (Telegram's deleteWebhook for this bot) and the channel resumes by itself.");
  expect(bot.problem()).toBe(WEBHOOK_WORDS);
  expect(lines).toEqual([`telegram workspace work: ${WEBHOOK_WORDS} (retrying)`, `ERROR telegram workspace work: ${WEBHOOK_WORDS} (retrying)`]);
  expect(lines.join("\n")).not.toContain("Conflict");
});
