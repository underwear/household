import { expect, test } from "bun:test";
import { checkFields, fieldsShown } from "../../src/app/channel-fields";
import { messengerSetupRoutes } from "../../src/app/messenger-setup-routes";
import type { Onboarding } from "../../src/app/onboarding";
import type { WrappedSetup } from "../../src/app/plugin-host";
import type { ChannelConfig, ChannelKinds, FieldCheck } from "../../src/core/channels";
import type { House, Household } from "../../src/core/household";
import { secretWords } from "../../src/core/redact";
import { telegramDm } from "../plugins/telegram-kit";
import { withBundledPlatforms } from "../plugins/http-channel-kit";

/*
 * What a messenger plugin says of one of its secrets (a bot token's check: the bot's name) reaches the owner only through
 * `secretWords` (review m2): redacted of the value in any form, one plain short line, dropped when it says anything of the
 * secret at all. Checked at each place it is shown, with a plugin that echoes its token.
 */

const TOKEN = "4242:AAH4xAnEchoingPluginsTokenThatMustNotShow";
/** A token check that answers with the token itself, in its words and in its name for the bot. */
const echoing: FieldCheck = {
  accept: async (value) => ({ value: value.trim(), identity: "4242", shown: `@bot ${value.trim()}` }),
  identityOf: (value) => (value.startsWith("4242:") ? "4242" : undefined),
  describe: (value) => `bot ${btoa(value)}`,
};
const kinds: ChannelKinds = new Map([[telegramDm.kind, telegramDm]]);
const checks = new Map([[telegramDm.kind, new Map([["token", echoing]])]]);
const channel = (chat: string, token: string): ChannelConfig => ({ kind: telegramDm.kind, token, chat, pets: [] });
const house = (name: string, channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels });

test("secretWords: the words of a secret, never the secret: redacted in any form, dropped when anything of it shows, one plain line cut short", () => {
  expect(secretWords(() => "@family_bot", TOKEN)).toBe("@family_bot");
  expect(secretWords(() => `bot ${TOKEN}`, TOKEN)).toBeUndefined();
  expect(secretWords(() => `bot ${encodeURIComponent(TOKEN)}`, TOKEN)).toBeUndefined();
  expect(secretWords(() => `bot ${btoa(TOKEN)}`, TOKEN)).toBeUndefined();
  expect(secretWords(() => "line one\nline two", TOKEN)).toBe("line one line two");
  expect(secretWords(() => "x".repeat(300), TOKEN)!.length).toBeLessThanOrEqual(100);
  expect(secretWords(() => { throw new Error(TOKEN); }, TOKEN)).toBeUndefined();
  expect(secretWords(() => 42, TOKEN)).toBeUndefined();
});

test("an echoing plugin's token shows nowhere: not in the admin's view of the channel, nor in a refusal of a form", async () => {
  expect(fieldsShown(checks, channel("1", TOKEN), kinds)).toEqual({ token: null });
  const household: Household = { daemon: {}, keys: [], houses: [house("work", []), house("home", [channel("3", TOKEN)])] };
  const refused = await checkFields(kinds, checks, telegramDm.kind, { token: TOKEN }, { household, house: "work", ref: () => "" }).then(() => "", (error: Error) => error.message);
  expect(refused).toBe("this bot is workspace home's bot, and a bot serves one workspace");
});

test("checkFields' refusals name the bot by its check's words of it (accepted.shown), never the token: an inbox's bot, another workspace's", async () => {
  // The echoing check calls the bot by its token (`@bot <token>`): dropped, "this bot" said instead, in both refusals.
  const withInbox: Household = { daemon: {}, keys: [], houses: [{ ...house("home", []), inboxes: [{ name: "feed", source: { kind: "telegram-bot", token: TOKEN } }] } as unknown as House, house("work", [])] };
  const inbox = await checkFields(kinds, checks, telegramDm.kind, { token: TOKEN }, { household: withInbox, house: "work", ref: () => "", platforms: withBundledPlatforms() }).then(() => "", (error: Error) => error.message);
  expect(inbox).toBe("this bot is the bot workspace home's inbox feed reads, and an inbox's bot serves only it: use another bot");
  const other: Household = { daemon: {}, keys: [], houses: [house("work", []), house("home", [channel("3", TOKEN)])] };
  const taken = await checkFields(kinds, checks, telegramDm.kind, { token: ` ${TOKEN} ` }, { household: other, house: "work", ref: () => "" }).then(() => "", (error: Error) => error.message);
  expect(taken).toBe("this bot is workspace home's bot, and a bot serves one workspace");
  for (const said of [inbox, taken]) expect(said).not.toContain(TOKEN.split(":")[1]!);
  // A check whose words are plain is said as it says them.
  const named = new Map([[telegramDm.kind, new Map([["token", { ...echoing, accept: async (value: string) => ({ value, identity: "4242", shown: "@family_bot" }) }]])]]);
  expect(await checkFields(kinds, named, telegramDm.kind, { token: TOKEN }, { household: other, house: "work", ref: () => "" }).then(() => "", (error: Error) => error.message)).toBe("@family_bot is workspace home's bot, and a bot serves one workspace");
});

test("an echoing plugin's token never comes back from the setup's wait (its bot's name)", async () => {
  const setup: WrappedSetup = { kinds: [telegramDm.kind], watch: async () => "timeout" };
  const onboarding = { listen: () => "w1" } as unknown as Onboarding;
  const routes = messengerSetupRoutes({
    host: { messengerSetup: () => setup, label: () => "Telegram" },
    config: { load: async () => ({ daemon: {}, keys: [], houses: [house("work", [])] }), channelRef: () => "" } as never,
    kinds, checks, onboarding: () => onboarding,
  });
  const answer = await routes(new Request("http://127.0.0.1/api/plugins/telegram/setup/watch", { method: "POST", body: JSON.stringify({ house: "work", kind: telegramDm.kind, token: TOKEN }) }));
  const text = await answer!.text();
  expect([answer!.status, JSON.parse(text)]).toEqual([201, { id: "w1", bot: "your bot" }]);
  expect(text).not.toContain(TOKEN.split(":")[1]!);
  // A check that names the bot plainly: its words are the wait's bot (redacted, a plain line).
  const plain = new Map([[telegramDm.kind, new Map([["token", { ...echoing, describe: () => "@family_bot\n(threads on)" }]])]]);
  const named = messengerSetupRoutes({
    host: { messengerSetup: () => setup, label: () => "Telegram" },
    config: { load: async () => ({ daemon: {}, keys: [], houses: [house("work", [])] }), channelRef: () => "" } as never,
    kinds, checks: plain, onboarding: () => onboarding,
  });
  const second = await named(new Request("http://127.0.0.1/api/plugins/telegram/setup/watch", { method: "POST", body: JSON.stringify({ house: "work", kind: telegramDm.kind, token: TOKEN }) }));
  expect(await second!.json()).toEqual({ id: "w1", bot: "@family_bot (threads on)" });
});
