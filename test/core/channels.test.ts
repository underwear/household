import { RateLimited } from "../../src/core/channel";
import { MAX_TIMER_MS } from "../../src/core/clock";
import { expect, test } from "bun:test";
import { knownChannelKinds } from "../../src/app/kinds";
import { CHAT_TITLE_CHARS, channelKey, channelName, channelProblems, defaultPet, joining, parsePlaceKey, petPlaceKey, inboxKey, shownChatTitle, type ChannelConfig } from "../../src/core/channels";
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
  expect(channelProblems(house([{ ...dm, ...joining(dm, "diet") }]))).toEqual([]); // what it gives keeps the config valid
});

test("config checks: the default is required with two pets, pets must be the house's, one chat once, no two pets answering to one name", () => {
  expect(channelProblems(house([dm]))).toEqual([]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"], default: "sibling" }]))).toEqual([]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"] }]))).toEqual([
    "houses.work.channels[0]: default is required when a channel has two bots or more (one of sibling, diet)",
  ]);
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "ghost", "sibling"], default: "diet" }]))).toEqual([
    "houses.work.channels[0].pets: 'ghost' is not a bot of workspace work",
    "houses.work.channels[0].pets: 'sibling' is listed twice",
    "houses.work.channels[0].default: 'diet' is not one of the channel's bots",
  ]);
  expect(channelProblems(house([dm, { ...dm, name: "again", token: "another-secret" }]))).toEqual([
    "houses.work.channels[1]: the same chat as an earlier channel (telegram-private, chat 100200300)",
  ]);
  // Names, titles and aliases of two pets of one channel, case aside; the same pets in different channels are fine.
  const pets = [{ name: "sibling", aliases: ["Síbling"] }, { name: "diet", title: "SÍBLING" }];
  expect(channelProblems(house([{ ...dm, pets: ["sibling", "diet"], default: "sibling" }], pets))).toEqual(["houses.work.channels[0]: bots sibling and diet both answer to 'SÍBLING'"]);
  expect(channelProblems(house([dm, { ...dm, chat: "1", pets: ["diet"] }], pets))).toEqual([]);
});

test("an HTTP endpoint answers for one bot at most; none is fine (it waits for one)", () => {
  const endpoint: ChannelConfig = { kind: "http-endpoint", token: "endpoint-token-0123456789", chat: "homepod", pets: ["sibling"], port: 8790, replyText: "Got it." };
  expect(channelProblems(house([dm, endpoint, { ...endpoint, chat: "kitchen", pets: [] }]))).toEqual([]);
  expect(channelProblems(house([{ ...endpoint, pets: ["sibling", "diet"], default: "sibling" }]))).toEqual(["houses.work.channels[0]: an HTTP endpoint answers for one bot (it has sibling, diet)"]);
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
