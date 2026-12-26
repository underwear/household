import { describe, test, expect } from "bun:test";
import { Previews, PREVIEW_TTL_MS, PREVIEW_WAIT_MS } from "../../src/app/previews";
import type { House } from "../../src/core/household";
import type { OwnerCard } from "../../src/app/chat";
const caller = { house: "work", pet: "pet" };
const input = { port: 3000, title: "App", reason: "Review page" };
const tick = () => new Promise(r => setTimeout(r, 0));
function fixture() {
  let now = 0, opened = 0, closed = 0;
  const timers = new Map<() => void, number>();
  const house: House = { name: "work", features: { preview: true }, network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet" }, { name: "other" }], channels: [], people: { owners: [] } };
  const cards: { card: OwnerCard<any>; answer(state: any): void }[] = [];
  const notices: string[] = [], logs: string[] = [];
  let fail = false;
  const service = new Previews({ house: () => house, ready: async () => true,
    clock: { now: () => now, after: (ms, fn) => { timers.set(fn, now + ms); return () => { timers.delete(fn); }; } },
    open: async () => { if (fail) throw new Error("port refused by /Users/someone/.local/state/household/msb"); opened++; return { url: "http://127.0.0.1:43210", close: async () => { closed++; } }; },
    choose: async (_, card, signal) => new Promise(resolve => { cards.push({ card, answer: resolve }); signal.addEventListener("abort", () => resolve(undefined)); }),
    notify: (_, text) => { notices.push(text); }, log: (_, text) => { logs.push(text); },
  });
  return { service, house, cards, notices, logs, fail: () => { fail = true; }, get opened() { return opened; }, get closed() { return closed; },
    advance: async (ms: number) => { now += ms; for (const [fn, at] of timers) if (at <= now) { timers.delete(fn); fn(); } await tick(); },
    decide: async (index = 0, cardIndex = 0) => { const c = cards[cardIndex]!; const result = await c.card.act!(c.card.start, index); c.answer(result); await tick(); return result; },
  };
}
describe("HTTP previews", () => {
  test("approval first, duplicate calls preserve deadline, expiry closes and republication asks again", async () => {
    const f = fixture(); const requested = f.service.request(caller, input);
    expect(requested.status).toBe("pending"); expect(f.opened).toBe(0);
    expect(f.service.request(caller, input).id).toBe(requested.id); expect(f.cards.length).toBe(1);
    const result = await f.decide(); expect(result.text).toContain("Open for 15 minutes:"); expect(f.opened).toBe(1);
    const active = f.service.list(caller)[0]!; expect(active.expires_at).toBe(new Date(PREVIEW_TTL_MS).toISOString());
    await f.advance(1000); expect(f.service.request(caller, input).expires_at).toBe(active.expires_at);
    await f.advance(PREVIEW_TTL_MS); expect(f.closed).toBe(1); expect(f.service.list(caller)).toEqual([]);
    f.service.request(caller, input); expect(f.cards.length).toBe(2); expect(f.opened).toBe(1); await f.service.stop();
  });
  test("denial, timeout and opening failure do not leave listeners", async () => {
    const f = fixture(); f.service.request(caller, input); await f.decide(1); expect(f.opened).toBe(0);
    f.service.request(caller, input); await f.advance(PREVIEW_WAIT_MS); expect(f.service.list(caller)).toEqual([]);
    f.service.request(caller, input); f.fail(); const result = await f.decide(0, 2); expect(result.text).toContain("could not be opened");
    expect(f.opened).toBe(0); expect(f.service.list(caller)).toEqual([]); await f.service.stop();
    // Household's own failure: the card and the bot get a ref, the owner's log the error under it.
    const ref = /\(ref ([0-9a-f]{8})\)/.exec(result.text!)![1]!;
    expect(result.text).not.toContain("/Users/");
    expect(f.notices.at(-1)).toContain(`opening failed: internal error (ref ${ref})`);
    expect(f.notices.join("\n")).not.toContain("/Users/");
    expect(f.logs).toContainEqual(expect.stringMatching(new RegExp(`^bot work/pet: preview .+ failed \\(ref ${ref}\\): Error: port refused by /Users/someone/`)));
  });
  test("disabled feature and cross-pet closure refused; settings changes cancel", async () => {
    const f = fixture(); f.house.features = { preview: false };
    expect(() => f.service.request(caller, input)).toThrow("disabled"); f.house.features.preview = true;
    const pending = f.service.request(caller, input);
    await expect(f.service.close({ ...caller, pet: "other" }, pending.id)).rejects.toThrow("Unknown");
    await f.service.reconcile([{ ...f.house, features: { preview: false } }]);
    expect(f.service.list(caller)).toEqual([]); expect(f.opened).toBe(0); await f.service.stop();
  });
  test("VM stop closes active preview and daemon stop does not restore it", async () => {
    const f = fixture(); f.service.request(caller, input); await f.decide(); await f.service.closePet(caller);
    expect(f.closed).toBe(1); expect(f.logs.at(-1)).toContain("VM stopped"); await f.service.stop();
    expect(() => f.service.request(caller, input)).toThrow();
  });
  test("close during opening waits for the new listener to be destroyed", async () => {
    const opening = Promise.withResolvers<{ url: string; close(): Promise<void> }>();
    let card: OwnerCard<any> | undefined, destroyed = false, closeDone = false;
    const house: House = { name: "work", features: { preview: true }, network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet" }], channels: [], people: { owners: [] } };
    const service = new Previews({ house: () => house, ready: async () => true, open: () => opening.promise,
      choose: async (_, c, signal) => { card = c; return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined))); }, notify: () => {}, log: () => {} });
    service.request(caller, input);
    const pressed = card!.act!(card!.start, 0); await tick();
    const closing = service.closePet(caller).then(() => { closeDone = true; }); await tick(); expect(closeDone).toBe(false);
    opening.resolve({ url: "http://127.0.0.1:12345", close: async () => { destroyed = true; } });
    await closing; await pressed; expect(destroyed).toBe(true); expect(service.list(caller)).toEqual([]); await service.stop();
  });
  test("port validation never accepts a target address", async () => {
    const f = fixture(); for (const port of [0, 65536, "3000", 1.5, "127.0.0.1:3000"]) expect(() => f.service.request(caller, { ...input, port })).toThrow();
    await f.service.stop();
  });
});

/*
 * P5.10 (p5-design.md §3.9, D13, M4, M6): a request made through a plugin's `ctx.ownerRequests` carries its requester,
 * checked again before its card is raised and at the owner's press (its plugin still on in the run that asked, its
 * caller still the one that asked), and cancelled as that plugin's run ends.
 */
describe("HTTP previews asked through a plugin", () => {
  const OFF = "the HTTP previews plugin was turned off, so this was cancelled; nothing changed";
  const by = (plugin = "preview") => { let problem: string | undefined; return { requester: { plugin, problem: () => problem }, set: (words: string | undefined) => { problem = words; } }; };

  test("checked before its card: a request whose plugin went off meanwhile raises none", async () => {
    const f = fixture(); const asking = by(); asking.set(OFF);
    f.service.request(caller, input, asking.requester); await tick();
    expect(f.cards.length).toBe(0); expect(f.service.list(caller)).toEqual([]);
    expect(f.notices.at(-1)).toContain(OFF); await f.service.stop();
  });

  test("checked at the press: approved after its plugin went off (or its caller was made again), nothing is dialed", async () => {
    for (const words of [OFF, "sideworker w1 is no longer the one that called (deleted, made again, or without access since), so this was cancelled; nothing changed"]) {
      const f = fixture(); const asking = by();
      f.service.request(caller, input, asking.requester); await tick();
      expect(f.cards.length).toBe(1);
      asking.set(words);
      const result = await f.decide();
      expect(result.text).toBe(`<b>Not opened.</b>\n\n${words}`);
      expect(f.opened).toBe(0); expect(f.service.list(caller)).toEqual([]);
      expect(f.notices.at(-1)).toContain(words); await f.service.stop();
    }
  });

  test("a problem that comes while the VM is checked, or while the listener opens, closes what opened", async () => {
    const asking = by();
    let readyGate = Promise.withResolvers<boolean>();
    let card: OwnerCard<any> | undefined, opened = 0, closed = 0;
    const house: House = { name: "work", features: { preview: true }, network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet" }], channels: [], people: { owners: [] } };
    const service = new Previews({ house: () => house, ready: () => readyGate.promise,
      open: async () => { opened++; asking.set(OFF); return { url: "http://127.0.0.1:1", close: async () => { closed++; } }; },
      choose: async (_, c, signal) => { card = c; return new Promise(resolve => { answer = resolve; signal.addEventListener("abort", () => resolve(undefined)); }); }, notify: () => {}, log: () => {} });
    let answer: (state: any) => void = () => {};
    service.request(caller, input, asking.requester); await tick();
    // Off while the VM is being checked: never dialed.
    const first = card!.act!(card!.start, 0); await tick(); asking.set(OFF); readyGate.resolve(true);
    const firstResult = await first; answer(firstResult);
    expect(firstResult.text).toContain(OFF); expect(opened).toBe(0);
    // Off while the listener opens: what opened is closed again, the link never given.
    asking.set(undefined); readyGate = Promise.withResolvers<boolean>(); readyGate.resolve(true);
    service.request(caller, input, asking.requester); await tick();
    const second = await card!.act!(card!.start, 0); answer(second);
    expect(second.text).toContain("could not be opened"); expect(opened).toBe(1); expect(closed).toBe(1);
    expect(service.list(caller)).toEqual([]); await service.stop();
  });

  test("its plugin's run ending cancels its pending requests and closes its open previews, ports freed; another plugin's stay", async () => {
    const f = fixture(); const ours = by(), theirs = by("other");
    f.service.request(caller, input, ours.requester); await tick(); await f.decide(); // open
    const pending = f.service.request(caller, { ...input, port: 3001 }, ours.requester); await tick();
    const other = f.service.request({ house: "work", pet: "other" }, { ...input, port: 3002 }, theirs.requester); await tick();
    expect(f.service.list(caller).map((view) => view.status).sort()).toEqual(["active", "pending"]);
    await f.service.endPlugin("preview", { pending: OFF, open: "the HTTP previews plugin was turned off" });
    expect(f.closed).toBe(1); expect(f.service.list(caller)).toEqual([]);
    expect(f.notices).toContainEqual(expect.stringContaining(`Preview ${pending.id} closed: ${OFF}.`));
    expect(f.notices).toContainEqual(expect.stringContaining("closed: the HTTP previews plugin was turned off."));
    // The card of the pending one is closed with the words, not answered.
    expect(f.cards[1]!.card.cancelledText!()).toContain(OFF);
    expect(f.service.list({ house: "work", pet: "other" }).map((view) => view.id)).toEqual([other.id]);
    await f.service.stop();
  });

  test("the switch is read with its legacy default: a workspace that never set it has previews off", async () => {
    const f = fixture(); f.house.features = {};
    expect(() => f.service.request(caller, input)).toThrow("disabled"); await f.service.stop();
  });
});

test("the workspace's switch turned off while the listener opens: what opened is closed again and no link is given", async () => {
  const opening = Promise.withResolvers<{ url: string; close(): Promise<void> }>();
  let card: OwnerCard<any> | undefined, closed = 0, answer: (state: any) => void = () => {};
  const house: House = { name: "work", features: { preview: true }, network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet" }], channels: [], people: { owners: [] } };
  const service = new Previews({ house: () => house, ready: async () => true, open: () => opening.promise,
    choose: async (_, c, signal) => { card = c; return new Promise(resolve => { answer = resolve; signal.addEventListener("abort", () => resolve(undefined)); }); }, notify: () => {}, log: () => {} });
  service.request(caller, input); await tick();
  const pressed = card!.act!(card!.start, 0); await tick();
  house.features = { preview: false }; // the owner turns previews off while the listener is being opened
  opening.resolve({ url: "http://127.0.0.1:1", close: async () => { closed++; } });
  const result = await pressed; answer(result);
  expect(result.text).toContain("could not be opened");
  expect(result.text).not.toContain("127.0.0.1:1");
  expect(closed).toBe(1);
  expect(service.list(caller)).toEqual([]);
  await service.stop();
});

describe("reconcile counts what it closes, and holds each preview to the settings it was shown (P5.10 re-check)", () => {
  test("per workspace, each preview counted once by the call that closes it; a second call counts none of them", async () => {
    const f = fixture(); f.service.request(caller, input); await f.decide();
    f.service.request(caller, { ...input, port: 3001 }); await tick();
    const off = { ...f.house, features: { preview: false } };
    const [first, second] = await Promise.all([f.service.reconcile([off]), f.service.reconcile([off])]);
    expect(first).toEqual(new Map([["work", 2]]));
    expect(second).toEqual(new Map());
    expect(await f.service.reconcile([off])).toEqual(new Map());
    await f.service.stop();
  });

  test("a preview shown on the settings in force before a reload published new ones is closed by the pass after publication", async () => {
    const f = fixture();
    f.service.request(caller, input); await f.decide(); // approved while the old settings are still the applied ones
    expect(f.service.list(caller)[0]!.status).toBe("active");
    // Published: the applied workspace now has another link host; the reconcile after publication holds it to them.
    f.house.preview = { bindAddress: "127.0.0.1", publicHost: "localhost" };
    expect(await f.service.reconcile([f.house])).toEqual(new Map([["work", 1]]));
    expect(f.closed).toBe(1);
    expect(f.service.list(caller)).toEqual([]);
    // One shown on the settings in force now stays.
    f.service.request(caller, input); await f.decide(0, 1);
    expect(await f.service.reconcile([f.house])).toEqual(new Map());
    await f.service.stop();
  });
});
