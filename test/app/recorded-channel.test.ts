import { expect, test } from "bun:test";
import { recorded } from "../../src/app/recorded-channel";
import type { PostRef } from "../../src/core/channel";
import { changedLook, type PostLook } from "../../src/core/message";
import { FakeChannel } from "./fake-channel";

/** A wrapped fake channel, and each post's look as the recorded changes make it (`changedLook`, as `setLook` does). */
function wrapped() {
  const channel = new FakeChannel();
  const looks = new Map<string, PostLook>();
  const initial = new Map<string, PostLook>();
  const wrapper = recorded(channel, (ref, change) => looks.set(ref, changedLook(looks.get(ref) ?? initial.get(ref) ?? {}, change)), { put: (ref, look) => initial.set(ref, look) });
  return { channel, wrapper, look: (ref: string) => looks.get(ref) ?? initial.get(ref) };
}
const place = { id: "pet:sibling@telegram-private:1", kind: "pet-thread" as const, title: "🤖 Sibling" };

test("a resolved post loses its link button with its choices; a replaced one, the outcome shown before", async () => {
  const { wrapper, look } = wrapped();
  const [notice] = await wrapper.notice(place, "<b>Spawned chair</b>", undefined, "html");
  await wrapper.setChoices(notice!, [], undefined, { text: "<b>Spawned chair</b>", format: "html", link: { label: "Open thread", url: "https://chat.example/chair" } });
  expect(look(notice!)).toEqual({ format: "html", choices: [], text: "<b>Spawned chair</b>", link: { label: "Open thread", url: "https://chat.example/chair" } });
  await wrapper.resolve(notice!, "Request closed");
  expect(look(notice!)).toEqual({ format: "html", choices: [], text: "<b>Spawned chair</b>", outcome: "Request closed" }); // the keyboard went, its link too
  await wrapper.setChoices(notice!, [], undefined, { text: "<b>Send it?</b>\n\nNot sent", format: "html" });
  expect(look(notice!)).toEqual({ format: "html", choices: [], text: "<b>Send it?</b>\n\nNot sent" }); // the whole post: no outcome under it now
  // New choices without a replacement keep the text and outcome as they were: only the keyboard and note change.
  await wrapper.resolve(notice!, "Sent");
  await wrapper.setChoices(notice!, [["Again"]], "Sure?");
  expect(look(notice!)).toEqual({ format: "html", choices: [["Again"]], note: "Sure?", text: "<b>Send it?</b>\n\nNot sent", outcome: "Sent" });
});

test("the wrapper is the channel: the same promise, its failures, its optional members as they are now, its methods bound to it", async () => {
  const { channel, wrapper, look } = wrapped();
  const posting = channel.post.bind(channel);
  let given: Promise<PostRef[]> | undefined;
  Object.assign(channel, { post: (...args: Parameters<FakeChannel["post"]>) => (given = posting(...args)) });
  const returned = wrapper.post(place, "hi", [["Yes"]]);
  expect(returned).toBe(given!); // not a promise of its own: the caller sees the channel's timing
  expect(look((await returned)[0]!)).toEqual({ choices: [["Yes"]] });
  channel.failure = "refused";
  await expect(wrapper.resolve("post-1" as PostRef, "x")).rejects.toThrow("refused");
  expect(look("post-1")).toEqual({ choices: [["Yes"]] }); // a failed call records nothing
  channel.failure = undefined;
  expect(["editPost" in wrapper, wrapper.editPost, wrapper.oneWay]).toEqual([false, undefined, undefined]);
  Object.assign(channel, { editPost: async () => {}, oneWay: true });
  expect(["editPost" in wrapper, typeof wrapper.editPost, wrapper.oneWay]).toEqual([true, "function", true]);
  expect(wrapper.retitle).toBe(wrapper.retitle); // the same bound function each time
  await wrapper.retitle({ ...place, title: "🦉 Sibling" });
  expect(channel.titles.get(place.id)).toBe("🦉 Sibling"); // ran on the channel itself
});
