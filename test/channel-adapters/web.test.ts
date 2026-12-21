import { expect, test } from "bun:test";
import { WEB_CHAT, WEB_OWNER, WebChannel, web, webChat } from "../../src/channel-adapters/web";
import { StatusGone, type Channel, type InboundMessage, type MessageRef, type Place, type PostRef, type SenderRef } from "../../src/core/channel";

const place: Place = { id: "pet:sibling@web:admin", kind: "pet-thread", title: "🤖 Sibling" };
const inbox: Place = { id: "inbox@web:admin", kind: "house-inbox", title: "Web chat" };

/** A started web chat: what it passed on to Household, and what Household answers each with (`answers`). */
function setup(answer: (message: InboundMessage) => Promise<string | void> = async () => undefined) {
  const channel = new WebChannel("work");
  const taken: InboundMessage[] = [];
  channel.start(async (message) => {
    taken.push(message);
    return answer(message);
  });
  return { channel, taken };
}

test("the web chat is a built-in kind on a platform whose one owner is built in: no config may name one", () => {
  expect(webChat).toMatchObject({ kind: "web", platform: "web", audience: "private", builtin: true, fields: [] });
  expect(webChat.replyFormat?.name).toBe("markdown");
  expect(web).toMatchObject({ platform: "web", implicitOwner: WEB_OWNER });
  expect([web.valid(WEB_OWNER), web.valid("100200300")]).toEqual([false, false]);
  expect(WEB_CHAT).toBe("admin");
});

test("its one owner is the admin, as this channel refers to them: no other id, no other handle", () => {
  const channel = new WebChannel("work");
  expect(channel.isSender("web.owner" as SenderRef, WEB_OWNER)).toBe(true);
  expect(channel.isSender("web.owner" as SenderRef, "100200300")).toBe(false);
  expect(channel.isSender("telegram.user.1" as SenderRef, WEB_OWNER)).toBe(false);
});

test("the host's words come in as the owner's message in the agent's own place, under a fresh handle each time", async () => {
  const { channel, taken } = setup();
  const first = await channel.host!.write(place, "hello");
  const second = await channel.host!.write(place, "hello");
  expect(first.withheld).toBe(false);
  expect(first.ref).toStartWith("web.");
  expect(second.ref).not.toBe(first.ref);
  expect(taken).toEqual([
    { kind: "text", ref: first.ref, place: place.id, from: { ref: "web.owner" as SenderRef, name: "Owner" }, external: {}, text: "hello" },
    { kind: "text", ref: second.ref, place: place.id, from: { ref: "web.owner" as SenderRef, name: "Owner" }, external: {}, text: "hello" },
  ]);
  // Only an agent's own place: the web chat has no inbox, no shared place.
  await expect(channel.host!.write(inbox, "to everyone")).rejects.toThrow("The web chat has only each bot's own place");
  expect(taken).toHaveLength(2);
});

test("a message the channel was asked to remove as it went in is withheld: nothing of it was kept to remove", async () => {
  let channel!: WebChannel;
  ({ channel } = setup(async (message) => {
    if (message.kind === "text" && message.text.startsWith("/secret")) await channel.removeMessage(message.ref);
  }));
  expect((await channel.host!.write(place, "/secret qa value example.com")).withheld).toBe(true);
  expect((await channel.host!.write(place, "plain words")).withheld).toBe(false);
});

test("a press is the owner's choice on a post, answered with what Household tells them", async () => {
  const { channel, taken } = setup(async (message) => (message.kind === "choice" ? `pressed ${message.label}` : undefined));
  expect(await channel.host!.press(place, "web.card" as PostRef, 1, "No")).toBe("pressed No");
  expect(taken[0]).toMatchObject({ kind: "choice", place: place.id, from: { ref: "web.owner" }, answersTo: "web.card", index: 1, label: "No" });
  await expect(channel.host!.press(inbox, "web.card" as PostRef, 0, "Yes")).rejects.toThrow();
});

test("nothing comes in while it is not started (a reload between): the host is told to try again", async () => {
  const channel = new WebChannel("work");
  await expect(channel.host!.write(place, "hello")).rejects.toThrow("The web chat is not open right now");
  const started = setup();
  await started.channel.stop();
  await expect(started.channel.host!.write(place, "hello")).rejects.toThrow("The web chat is not open right now");
});

test("what Household posts only mints a handle: every post its own; never into an inbox", async () => {
  const channel = new WebChannel("work");
  const refs = [...await channel.post(place, "a reply"), ...await channel.notice(place, "a notice"), ...await channel.quote(place, "From:", "words"), ...await channel.noticeReply(place, "→ done", "web.x" as PostRef)];
  expect(new Set(refs).size).toBe(4);
  expect(refs.every((ref) => ref.startsWith("web."))).toBe(true);
  await expect(channel.post(inbox, "to everyone")).rejects.toThrow();
  await expect(channel.notice(inbox, "to everyone")).rejects.toThrow();
  // The rest change what Household recorded only: nothing here to change.
  await channel.setChoices(refs[0]!, []);
  await channel.resolve(refs[0]!, "Done");
  await channel.react(refs[0]!, "👍");
  await channel.delivered("web.m" as MessageRef);
  await channel.retitle(place);
  const contract: Channel = channel;
  expect([contract.retainsIncomingSecrets, contract.oneWay, contract.sendAttachment]).toEqual([undefined, undefined, undefined]);
  // Its place's page in the web admin, relative: an agent's own place only.
  expect(await channel.placeLink(place)).toBe("/workspaces/work/chat/sibling");
  expect(await new WebChannel("my home").placeLink({ ...place, id: "pet:sw-1@web:admin" })).toBe("/workspaces/my%20home/chat/sw-1");
  expect(await channel.placeLink(inbox)).toBeUndefined();
});

test("a turn's status post and typing live in memory, per place, for the page to read", async () => {
  const channel = new WebChannel("work");
  expect(channel.host!.live(place)).toEqual({ typing: false });
  const ref = await channel.postStatus(place, { state: "working", line: "Reading", stop: "Stop" });
  expect(channel.host!.live(place)).toEqual({ status: { ref, view: { state: "working", line: "Reading", stop: "Stop" } }, typing: false });
  await channel.editStatus(ref, { state: "working", line: "Writing" });
  expect(channel.host!.live(place).status?.view).toEqual({ state: "working", line: "Writing" });
  // A new turn's post replaces it; the old one can be changed no more.
  const next = await channel.postStatus(place, { state: "working", line: "Again" });
  await expect(channel.editStatus(ref, { state: "over", title: "late" })).rejects.toBeInstanceOf(StatusGone);
  await channel.dropStatus(ref); // gone already: the new one stays
  expect(channel.host!.live(place).status?.ref).toBe(next);
  await channel.dropStatus(next);
  expect(channel.host!.live(place).status).toBeUndefined();
  // Typing while a turn types there, until it ends.
  const turn = new AbortController();
  const typing = channel.typing(place, turn.signal);
  expect(channel.host!.live(place).typing).toBe(true);
  expect(channel.host!.live({ ...place, id: "pet:chair@web:admin" }).typing).toBe(false);
  turn.abort();
  await typing;
  expect(channel.host!.live(place).typing).toBe(false);
});
