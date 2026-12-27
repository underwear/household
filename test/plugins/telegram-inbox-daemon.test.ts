import { afterEach, expect, test } from "bun:test";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { householdFixture, FIXTURE } from "../app/household-fixture";
import { fakeTelegram } from "../fake-telegram";
import { publicResolve, waitFor } from "../helpers";
import { journalOf } from "./inbox-kit";
import { telegramOrigins } from "./telegram-kit";

/*
 * A Telegram bot's inbox in a running Household, read by the Telegram plugin (P5.7) over a fake Bot API: its updates
 * arrive through the plugin's own reader (`ctx.net.fetch`, Household's outbound override), under the bot's one lock held
 * as an inbox's reader; with Telegram turned off its inbox is not checked and says so, its settings untouched in
 * household.yaml and its envelope still the owner's to edit; turned on again it reads on from where it stopped,
 * nothing brought twice.
 */

/** Waits until `check` (asked again and again) says yes, within `ms`. */
async function until(check: () => Promise<boolean>, ms: number): Promise<void> {
  for (const deadline = Date.now() + ms; !(await check());) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(25);
  }
}

const INBOX_TOKEN = `555:${"I".repeat(30)}`;
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

const inbox = houseInboxSchema.parse({ name: "updates", title: "Updates", channel: FIXTURE.chat, pets: [FIXTURE.bot], intervalSeconds: 3600, initial: "latest", source: { kind: "telegram-bot", token: INBOX_TOKEN } });

test("a Telegram bot's inbox: read by the Telegram plugin; Telegram off says so and keeps it as it is; on again, it reads on from where it stopped", async () => {
  const api = fakeTelegram(FIXTURE.token, INBOX_TOKEN);
  stops.push(api.stop);
  const f = await householdFixture();
  await f.config.putInbox(FIXTURE.house, inbox, true);
  api.push({ message: { message_id: 1, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "Ann" }, date: 1794225600, text: "first" } } as never, INBOX_TOKEN);
  const daemon = await f.start({ outbound: { origins: telegramOrigins(api.url), resolve: publicResolve } });
  stops.push(() => daemon.stop());
  const status = async () => ((await f.api("GET", `/api/houses/${FIXTURE.house}/inboxes`))!.body as { inbox: { name: string; enabled: boolean; pets: string[] }; status: { error?: string; unavailable?: string } & Record<string, unknown> }[]).find((each) => each.inbox.name === "updates")!;
  const titles = () => f.read((store) => journalOf(store).find(FIXTURE.house, FIXTURE.bot, {}).events.map((event) => event.title));
  const reads = () => api.calls.filter((call) => call.method === "getUpdates" && call.bot === "555");

  // Checked: the plugin's reader asks the fake Bot API (no webhook, then the updates), and the update is the inbox's.
  await until(async () => (await f.api("POST", `/api/houses/${FIXTURE.house}/inboxes/updates/poll`))!.status < 300, 10_000);
  await waitFor(() => titles().length === 1, 10_000);
  expect(titles()).toEqual(["message · chat 9"]);
  expect(api.calls.filter((call) => call.bot === "555").map((call) => call.method).slice(0, 2)).toEqual(["getWebhookInfo", "getUpdates"]);
  expect(reads()[0]!.params).toMatchObject({ allowed_updates: [], limit: 50 });
  // Nothing the inboxes' plugin keeps or a bot reads holds the bot's token.
  expect(JSON.stringify(f.read((store) => journalOf(store).find(FIXTURE.house, FIXTURE.bot, {})))).not.toContain(INBOX_TOKEN.split(":")[1]!);
  expect(JSON.stringify(f.read((store) => store.get(`house.inboxes.v1.${FIXTURE.house}/updates`)))).not.toContain(INBOX_TOKEN.split(":")[1]!);
  const generation = f.read((store) => store.inboxGeneration(FIXTURE.house, "updates"));

  // Telegram off: the inbox is not checked and says why; its source untouched in household.yaml; its envelope editable.
  const yamlBefore = await Bun.file(f.paths.configFile).text();
  const sourceLine = (text: string) => text.split("\n").find((line) => line.includes(INBOX_TOKEN.split(":")[1]!));
  expect((await f.api("POST", "/api/plugins/telegram/disable", {}))!.status).toBe(200);
  await until(async () => (await status()).status.unavailable !== undefined || typeof (await status()).status.error === "string", 5_000);
  expect(JSON.stringify((await status()).status)).toContain("it needs plugin Telegram, which is off (Settings → Plugins, or `house plugin enable telegram`); its settings and events are kept");
  const refused = (await f.api("POST", `/api/houses/${FIXTURE.house}/inboxes/updates/poll`))!;
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(refused.body)).toContain("unavailable now");
  expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/inboxes/updates/enabled`, { enabled: false }))!.status).toBe(200);
  expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/inboxes/updates/subscribers/${FIXTURE.bot}`, { subscribed: true, quiet: true }))!.status).toBe(200);
  expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/inboxes/updates/enabled`, { enabled: true }))!.status).toBe(200);
  expect((await status()).inbox.enabled).toBe(true);
  const yamlOff = await Bun.file(f.paths.configFile).text();
  expect(sourceLine(yamlOff)).toBe(sourceLine(yamlBefore));
  expect(yamlOff).toContain(`token: ${INBOX_TOKEN}`);
  const readsOff = reads().length;
  api.push({ message: { message_id: 2, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "Ann" }, date: 1794225601, text: "while off" } } as never, INBOX_TOKEN);
  await Bun.sleep(200);
  expect(reads().length).toBe(readsOff);

  // On again: read on from its cursor; what came meanwhile once, what came before never again; the same incarnation.
  expect((await f.api("POST", "/api/plugins/telegram/enable", {}))!.status).toBe(200);
  await until(async () => (await f.api("POST", `/api/houses/${FIXTURE.house}/inboxes/updates/poll`))!.status < 300, 10_000);
  await waitFor(() => titles().length === 2, 10_000);
  expect(f.read((store) => journalOf(store).find(FIXTURE.house, FIXTURE.bot, {}).events.map((event) => event.text.includes("while off")))).toEqual([true, false]);
  expect(reads().at(-1)!.params.offset).toBe(2);
  expect(f.read((store) => store.inboxGeneration(FIXTURE.house, "updates"))).toBe(generation);
}, 60_000);
