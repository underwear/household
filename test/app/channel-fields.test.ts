import { afterAll, expect, test } from "bun:test";
import { checkFields, fieldsShown } from "../../src/app/channel-fields";
import { withBundledKinds, withBundledPlatforms } from "../plugins/http-channel-kit";
import { telegramChecks } from "../plugins/telegram-kit";
import type { ChannelConfig } from "../../src/core/channels";
import type { House, Household } from "../../src/core/household";
import { fakeTelegram } from "../fake-telegram";

const TOKEN = "4242:fake-token-for-the-channel-fields-test";
const NEW = "4242:another-token-of-the-same-bot-000000000";
const OTHER = "777:a-token-of-another-bot-000000000000000";
const telegram = fakeTelegram(TOKEN, NEW, OTHER);
afterAll(() => telegram.stop());

const channel = (chat: string, token: string): ChannelConfig => ({ kind: "telegram-private", token, chat, pets: [] });
const house = (name: string, channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels });
const household = (...houses: House[]): Household => ({ daemon: {}, keys: [], houses });
/** A channel's id as a store would give it: here, only where it is. */
const ref = (_household: Household, house: string, index: number) => `${house} ${index}`;
/** Telegram's kinds' checks as its plugin's activation gives them (asking the Bot API at `api`). */
const channelChecks = (api: string) => telegramChecks(api);
/** The kinds a daemon with Telegram's plugin on knows; bots told apart by its platforms. */
const knownChannelKinds = () => withBundledKinds();

test("a token given is checked with Telegram and kept trimmed; one the channel has is not asked about again; empty is refused", async () => {
  const checks = channelChecks(telegram.url);
  const kinds = knownChannelKinds();
  const at = { household: household(house("work", [channel("1", TOKEN)])), house: "work", ref, platforms: withBundledPlatforms() };
  expect(await checkFields(kinds, checks, "telegram-private", { token: ` ${OTHER} ` }, at)).toEqual({ own: { token: OTHER }, also: [] });
  await expect(checkFields(kinds, checks, "telegram-private", { token: "not a token" }, at)).rejects.toThrow("that is not a bot token");
  await expect(checkFields(kinds, checks, "telegram-private", { token: "  " }, at)).rejects.toThrow("Bot token is required");
  const asked = telegram.sent("getMe").length;
  expect((await checkFields(kinds, checks, "telegram-private", { token: TOKEN }, { ...at, chat: "1" })).own).toEqual({ token: TOKEN });
  expect(telegram.sent("getMe").length).toBe(asked);
});

test("one bot, one house: another house's bot is refused; this house's other channels on the bot take its new token", async () => {
  const checks = channelChecks(telegram.url);
  const kinds = knownChannelKinds();
  const both = household(house("work", [channel("1", TOKEN), channel("2", TOKEN)]), house("home", [channel("3", OTHER)]));
  await expect(checkFields(kinds, checks, "telegram-private", { token: OTHER }, { household: both, house: "work", ref, platforms: withBundledPlatforms() })).rejects.toThrow("is workspace home's bot, and a bot serves one workspace");
  const rotated = await checkFields(kinds, checks, "telegram-private", { token: NEW }, { household: both, house: "work", chat: "1", ref, platforms: withBundledPlatforms() });
  expect(rotated).toEqual({ own: { token: NEW }, also: [{ id: "work 1", chat: "2", fields: { token: NEW } }] });
});

test("a token shows as its bot: its id at once, its @username once Telegram told (a plugin's words of a token its service issues, never the token)", async () => {
  const checks = channelChecks(telegram.url);
  expect(fieldsShown(checks, channel("1", "not a token"), knownChannelKinds())).toEqual({ token: null });
  expect(fieldsShown(checks, channel("1", TOKEN), knownChannelKinds())).toEqual({ token: "bot 4242" });
  await Bun.sleep(100);
  expect(fieldsShown(checks, channel("1", TOKEN), knownChannelKinds())).toEqual({ token: "@fake_bot" });
  // A plugin whose words of the token would repeat it: nothing is shown.
  const echo = new Map([["telegram-private", new Map([["token", { ...checks.get("telegram-private")!.get("token")!, describe: (value: string) => `bot ${value}` }]])]]);
  expect(fieldsShown(echo, channel("1", TOKEN), knownChannelKinds())).toEqual({ token: null });
});

test("ordinary Telegram DM accepts a bot with Threaded Mode off", async () => {
  const api = fakeTelegram(TOKEN);
  api.botInfo.has_topics_enabled = false;
  try {
    const checks = channelChecks(api.url);
    const at = { household: household(house("work", [])), house: "work", ref, platforms: withBundledPlatforms() };
    expect((await checkFields(knownChannelKinds(), checks, "telegram-dm", { token: TOKEN }, at)).own).toEqual({ token: TOKEN });
    await expect(checkFields(knownChannelKinds(), checks, "telegram-private", { token: TOKEN }, at)).rejects.toThrow("threads off");
  } finally { api.stop(); }
});
