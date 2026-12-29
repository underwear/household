import { afterEach, expect, test } from "bun:test";
import { telegramSetup } from "../../src/plugins/telegram/setup.ts";
import { WEBHOOK_WORDS, webhookHost } from "../../src/plugins/telegram/webhook.ts";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { testBot, testRuntime } from "./telegram-kit";

/*
 * A bot whose updates Telegram sends to a webhook: setup names it (by its host only) and removes it only when told to,
 * its pending updates kept; a watch or a running channel that meets Telegram's 409 for it says so in plain words.
 * All over the fake Bot API: no network.
 */

const TOKEN = `4242:${"W".repeat(35)}`;
const HOOK = "https://hooks.example.com/telegram/s3cr3t-path?token=abc123";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

function fake() {
  const api = fakeTelegram(TOKEN);
  stops.push(() => api.stop());
  return { api, setup: telegramSetup(testRuntime(api.url)) };
}

test("a webhook set: setup's problem names its host only, never its path or query; none set, no problem", async () => {
  const { api, setup } = fake();
  expect(await setup.botProblem!(TOKEN, "telegram-dm")).toBeUndefined();
  api.webhook.url = HOOK;
  const problem = await setup.botProblem!(TOKEN, "telegram-dm");
  expect(problem).toEqual({
    id: "webhook",
    says: "This bot sends its updates to a webhook (hooks.example.com). Household needs it removed to receive messages.",
    ask: "Remove it?",
    declined: "The webhook stays, so Household can't see messages to the bot: it asks for the ids instead.",
  });
  for (const secret of ["s3cr3t", "abc123", "token="]) expect(JSON.stringify(problem)).not.toContain(secret);
  expect(webhookHost("not a url")).toBe("an address");
});

test("removed on a yes: deleteWebhook with its pending updates kept; then the wait reads the bot and finds its owner", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  await setup.fixBotProblem!(TOKEN, "telegram-dm", "webhook");
  expect(api.sent("deleteWebhook")).toEqual([{ drop_pending_updates: false }]);
  expect(api.webhook.url).toBe("");
  const contacts: string[] = [];
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: (contact) => contacts.push(contact.id), onGroup: () => {} });
  // Written to once the wait reads the bot (what was waiting before it is no first message).
  await waitFor(() => api.sent("getUpdates").length >= 2);
  api.push({ message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 777, type: "private" }, from: { id: 777, is_bot: false, first_name: "Igor" }, text: "/start" } } as never);
  expect([await watching, contacts]).toEqual(["done", ["777"]]);
  await expect(setup.fixBotProblem!(TOKEN, "telegram-dm", "something-else")).rejects.toThrow("no such problem to fix: something-else");
});

test("a watch that meets the webhook's 409 says what it is and how to remove it, not Telegram's words", async () => {
  const { api, setup } = fake();
  api.webhook.url = HOOK;
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: () => {}, onGroup: () => {} });
  await expect(watching).rejects.toThrow(WEBHOOK_WORDS);
});

test("a running channel's bot with a webhook: its problem and log say so plainly; the first failure an info line, an ERROR from the second, not repeated", async () => {
  const { api } = fake();
  api.webhook.url = HOOK;
  const lines: string[] = [];
  const runtime = testRuntime(api.url, { log: { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) } });
  const bot = testBot(api.url, { token: TOKEN, name: "workspace work", runtime, retryMs: 1 });
  stops.push(() => bot.halt());
  bot.listen({ take: async () => {} });
  await waitFor(() => api.sent("getUpdates").length >= 4);
  expect(bot.problem()).toBe(WEBHOOK_WORDS);
  expect(lines).toEqual([`telegram workspace work: ${WEBHOOK_WORDS}; retrying`, `ERROR telegram workspace work: ${WEBHOOK_WORDS}; retrying`]);
  expect(lines.join("\n")).not.toContain("Conflict");
});
