import { RateLimited } from "../../src/core/channel";
import { MAX_TIMER_MS } from "../../src/core/clock";
import { expect, test } from "bun:test";
import { knownChannelKinds } from "../../src/app/kinds";
import { CHAT_TITLE_CHARS, callerOwner, channelKey, kindPlatforms, ownerPlatformNames, type ChannelKindSpec, channelName, channelProblems, defaultPet, joining, parsePlaceKey, petPlaceKey, inboxKey, shownChatTitle, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";

const dm: ChannelConfig = { kind: "telegram-private", token: "telegram-work", chat: "100200300", pets: ["sibling"] };
const house = (channels: ChannelConfig[], pets: House["pets"] = [{ name: "sibling", title: "Sibling" }, { name: "diet", title: "Chef", aliases: ["Šéf"] }]): House => ({
  name: "work",
  network: { kind: "allowlist", allow: [] },
  pets,
  people: { owners: [{ platform: "telegram", id: "100200300" }] },
  channels,
});

test("a channel's key is what it is (kind, chat), not its name, its secret or its place in the list; its name is the config's or its kind's", () => {
  expect(channelKey(dm)).toBe("telegram-private:100200300");
  expect(channelKey({ ...dm, name: "DM", token: "telegram-rotated", pets: [] } as typeof dm)).toBe(channelKey(dm));
  expect(channelName(knownChannelKinds(), dm)).toBe("Telegram Bot DM (threaded)"); // its kind's label, from the kind's descriptor
  expect(channelName(knownChannelKinds(), { ...dm, name: "DM" })).toBe("DM");
});

test("place keys name the channel and, for a pet's place, the pet; an unknown key names nothing", () => {
  const key = channelKey(dm);
  expect(parsePlaceKey(petPlaceKey("sibling", key))).toEqual({ channel: key, pet: "sibling" });
  expect(parsePlaceKey(inboxKey(key))).toEqual({ channel: key });
  for (const unknown of ["junk", "junk@x", undefined]) expect(parsePlaceKey(unknown)).toBeUndefined();
});

test("the default pet is the one given, or the only one", () => {
  expect(defaultPet(dm)).toBe("sibling");
  expect(defaultPet({ ...dm, pets: ["sibling", "diet"], default: "diet" })).toBe("diet");
  expect(defaultPet({ ...dm, pets: [] })).toBeUndefined();
});

test("a pet joining a channel: one alone needs no default; joining one pet, that pet stays the default; a named default stays", () => {
  expect(joining({ pets: [] }, "owl")).toEqual({ pets: ["owl"] });
  expect(joining({ pets: ["cat"] }, "owl")).toEqual({ pets: ["cat", "owl"], default: "cat" });
  expect(joining({ pets: ["cat", "dog"], default: "dog" }, "owl")).toEqual({ pets: ["cat", "dog", "owl"], default: "dog" });
  expect(joining({ pets: ["cat", "owl"], default: "cat" }, "owl")).toEqual({ pets: ["cat", "owl"], default: "cat" }); // in it already
  expect(channelProblems(house([{ ...dm, ...joining(dm, "diet") }]), knownChannelKinds())).toEqual([]); // what it gives keeps the config valid
});

test("config checks: the default is required with two pets, pets must be the house's, one chat once, no two pets answering to one name", () => {
  expect(channelProblems(house([dm]), knownChannelKinds())).toEqual([]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"], default: "sibling" }]), knownChannelKinds())).toEqual([]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"] }]), knownChannelKinds())).toEqual([
    "houses.work.channels[0]: default is required when a channel has two bots or more (one of sibling, diet)",
  ]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "ghost", "sibling"], default: "diet" }]), knownChannelKinds())).toEqual([
    "houses.work.channels[0].pets: 'ghost' is not a bot of workspace work",
    "houses.work.channels[0].pets: 'sibling' is listed twice",
    "houses.work.channels[0].default: 'diet' is not one of the channel's bots",
  ]);
  expect(channelProblems(house([dm, { ...dm, name: "again", token: "another-secret" }]), knownChannelKinds())).toEqual([
    "houses.work.channels[1]: the same chat as an earlier channel (telegram-private, chat 100200300)",
  ]);
  // Names, titles and aliases of two pets of one channel, case aside; the same pets in different channels are fine.
  const pets = [{ name: "sibling", aliases: ["Síbling"] }, { name: "diet", title: "SÍBLING" }];
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"], default: "sibling" }], pets), knownChannelKinds())).toEqual(["houses.work.channels[0]: bots sibling and diet both answer to 'SÍBLING'"]);
  expect(channelProblems(house([dm, { ...dm, chat: "1", pets: ["diet"] }], pets), knownChannelKinds())).toEqual([]);
});

test("an HTTP endpoint answers for one bot at most; none is fine (it waits for one)", () => {
  const endpoint: ChannelConfig = { kind: "http-endpoint", token: "endpoint-token-0123456789", chat: "homepod", pets: ["sibling"], fields: { port: 8790, replyText: "Got it." } };
  expect(channelProblems(house([dm, endpoint, { ...endpoint, chat: "kitchen", pets: [] }]), knownChannelKinds())).toEqual([]);
  expect(channelProblems(house([{ ...endpoint, pets: ["sibling", "diet"], default: "sibling" }]), knownChannelKinds())).toEqual(["houses.work.channels[0]: HTTP endpoint answers for one bot (it has sibling, diet)"]);
});

test("kinds and platforms are names a messenger brings: what a kind says of its callers, bots and platform holds for one core has never heard of", () => {
  const spec = (kind: string, platform: string, more: Partial<ChannelKindSpec> = {}): ChannelKindSpec =>
    ({ kind, platform, audience: "private", label: `${kind} label`, description: "", chat: { key: "chat", label: "Chat" }, fields: [], ...more });
  const kinds = new Map([
    ["matrix-room", spec("matrix-room", "matrix")],
    ["pager-hook", spec("pager-hook", "pager", { callerOwner: "chat", maxBots: 2, oneWay: true })],
    ["own-chat", spec("own-chat", "own", { builtin: true })],
    ["matrix-dm", spec("matrix-dm", "matrix")],
  ]);
  // A caller's owner is its kind's word: on its platform, named by the channel's chat; none for a chat or an unknown kind.
  expect(callerOwner(kinds, { kind: "pager-hook", chat: " door " })).toEqual({ platform: "pager", id: "door" });
  expect([callerOwner(kinds, { kind: "matrix-room", chat: "x" }), callerOwner(kinds, { kind: "nothing", chat: "x" })]).toEqual([undefined, undefined]);
  expect(callerOwner(knownChannelKinds(), { kind: "http-endpoint", chat: "homepod" })).toEqual({ platform: "http", id: "homepod" });
  // Platforms are the kinds', once each, in order; a config lists owners on those of kinds it lists.
  expect(kindPlatforms(kinds)).toEqual(["matrix", "pager", "own"]);
  expect(ownerPlatformNames(kinds)).toBe("matrix, pager");
  // The most bots a kind takes.
  const hook: ChannelConfig = { kind: "pager-hook", token: "t", chat: "door", pets: ["sibling", "diet"], default: "sibling" };
  expect(channelProblems(house([hook]), kinds)).toEqual([]);
  expect(channelProblems(house([{ ...hook, pets: ["sibling", "diet", "third"] }], [{ name: "sibling" }, { name: "diet" }, { name: "third" }]), kinds)).toEqual(["houses.work.channels[0]: pager-hook label answers for at most 2 bots (it has sibling, diet, third)"]);
  expect(channelProblems(house([{ ...hook, kind: "matrix-room", pets: ["sibling", "diet"], default: "sibling" }]), kinds)).toEqual([]);
});

test("a seen chat's title is shown on one line, what hides or reorders text marked by its code, cut short never inside a code", () => {
  expect(shownChatTitle("Family <b>&amp;</b>")).toBe("Family <b>&amp;</b>"); // text: whoever shows it escapes it
  expect(shownChatTitle("Pay‮yap​ here\nnow\t!")).toBe("Pay⟨U+202E⟩yap⟨U+200B⟩ here now !");
  expect(shownChatTitle("\u001b[31mred")).toBe("⟨U+001B⟩[31mred");
  const long = shownChatTitle("x".repeat(500));
  expect([...long]).toHaveLength(CHAT_TITLE_CHARS);
  expect(long.endsWith("x…")).toBe(true);
  // A cut that would split a code leaves the whole code out.
  const hidden = shownChatTitle(`${"y".repeat(CHAT_TITLE_CHARS - 5)}​${"z".repeat(50)}`);
  expect(hidden).toBe(`${"y".repeat(CHAT_TITLE_CHARS - 5)}…`);
  expect(shownChatTitle("")).toBe("");
});

test("a rate limit asks no wait longer than a timer can make: a service's far-off retry-after is capped, never overflowed to at once", () => {
  expect(new RateLimited(30_000).retryAfterMs).toBe(30_000);
  const far = new RateLimited(40 * 24 * 3_600_000);
  expect(far.retryAfterMs).toBe(MAX_TIMER_MS);
  expect(far.message).toBe(`rate limited: retry after ${Math.ceil(MAX_TIMER_MS / 1000)} s`);
  expect(new RateLimited(-5).retryAfterMs).toBe(0);
});
