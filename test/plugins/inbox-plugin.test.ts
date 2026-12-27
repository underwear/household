import { describe, expect, test } from "bun:test";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type InboxItem } from "../../src/core/house-inboxes";
import type { Poller } from "../../src/infra/inbox-pollers";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * The inboxes plugin in a plugin host over core's owner side (P5.6, p5-design.md §4.3, §6.1, §9): what it does on,
 * turned off and on again (nothing checked, said in words, nothing retired, nothing lost or sent twice), its journal's
 * reads (a bot's own, in its own workspace, never a predecessor's), the generation on everything it writes and hands
 * core, and the owner's edit and removal racing a check of it.
 */

const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "http", url: "https://example.com/feed" } });
const house = (more: Partial<House> = {}): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [feed], ...more });
const item = (id: string): InboxItem => ({ id, title: `Event ${id}`, text: "External content" });

/** A source that gives `items()` each time it is read. */
const source = (items: () => InboxItem[]): Poller => async () => ({ items: items(), cursor: "c" });

describe("on", () => {
  test("the loop checks, posts and delivers through core, for the inbox's incarnation; the journal and the status route say what came", async () => {
    let items = [item("one")];
    const kit = inboxHostKit({ houses: [house()], poll: source(() => items) });
    await kit.start();
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "active"]]);
    expect(kit.held.has("inbox")).toBe(false);
    await kit.tick();
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one"]);
    const generation = kit.store.inboxGeneration("work", "feed");
    expect(kit.delivered.map((each) => [each.pet, each.generation])).toEqual([["alice", generation]]);
    // Its tools: gated by the workspace switch household.yaml has always had (a bot's only), for bots alone.
    const provider = kit.host.toolProviders().find((each) => each.id === "plugin:inbox")!;
    expect(provider.feature as string | undefined).toBe("inboxes");
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events.map((event: { title: string }) => event.title)).toEqual(["Event one"]);
    expect(JSON.parse(await kit.call("inbox_history", "bob")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_list", "alice")).subscriptions).toEqual([{ inbox: "feed", title: "Feed", source: "http", enabled: true, delivery: "announce", quiet: false }]);
    const status = await kit.api("GET", "/api/plugins/inbox/houses/work/status");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ inboxes: [{ name: "feed", pendingCount: 0, initialized: true, failures: 0, running: false, available: true }] });
    expect((await kit.api("GET", "/api/plugins/inbox/houses/elsewhere/status")).status).toBe(404);
    // The owner's "Check now" (core's path and answer) runs the plugin's check.
    items = [item("one"), item("two")];
    const view = await kit.inboxes.run("work", "feed");
    expect(view.status.pendingCount).toBe(0);
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
  });

  test("an inbox's state is written only through ctx.inbox.save, within a check, for its incarnation", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => [item("one")]) });
    await kit.start();
    await kit.tick();
    const kv = kit.ctx!.kv!;
    const kept = kv.get("house.inboxes.v1.work/feed")!;
    expect(JSON.parse(kept)).toMatchObject({ initialized: true });
    expect(() => kv.set("house.inboxes.v1.work/feed", "{}")).toThrow("may not write the key");
    expect(() => kv.delete("house.inboxes.v1.work/feed")).toThrow("may not write the key");
    expect(kv.list("house.inboxes.v1.work/").map((row) => row.key)).toEqual(["house.inboxes.v1.work/feed"]);
    const generation = kit.store.inboxGeneration("work", "feed")!;
    expect(() => kit.ctx!.inbox!.save("work", "feed", generation, kept)).toThrow("within its check");
    // Within a check: only its own incarnation, only a state of its fingerprint.
    await kit.ctx!.inbox!.check("work", "feed", async (check) => {
      expect(check.generation).toBe(generation);
      expect(check.legacyIds).toBe(false);
      expect(() => kit.ctx!.inbox!.save("work", "feed", generation + 1, kept)).toThrow("within its check");
      expect(kit.ctx!.inbox!.save("work", "feed", generation, JSON.stringify({ ...JSON.parse(kept), fingerprint: "another" }))).toBe(false);
      expect(kit.ctx!.inbox!.save("work", "feed", generation, kept)).toBe(true);
      await expect(kit.ctx!.inbox!.post("work", "feed", item("x"), { generation: generation + 1 })).rejects.toThrow("within its check");
      expect(() => kit.ctx!.inbox!.deliver("work", "feed", "alice", item("x"), undefined, { generation: generation + 1 })).toThrow("within its check");
      expect(() => kit.ctx!.inbox!.deliver("work", "feed", "alice", item("x"), undefined, { generation: "1" as unknown as number })).toThrow("names its inbox's incarnation");
    });
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBe(kept);
  });
});

describe("off and on", () => {
  test("off: nothing is checked, each inbox says so in words, Check now is refused, none is retired and nothing is lost; on again nothing comes twice", async () => {
    let items = [item("one")];
    const kit = inboxHostKit({ houses: [house()], poll: source(() => items) });
    await kit.start();
    await kit.tick();
    expect(kit.posted).toHaveLength(1);
    const generation = kit.store.inboxGeneration("work", "feed");
    await kit.set(false);
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "disabled"]]);
    // Its origin held: events already queued for bots wait.
    expect(kit.held.has("inbox")).toBe(true);
    const view = kit.inboxes.list("work")[0]!;
    expect(view.status.off).toBe("not checked: Inboxes is off; settings and events are kept");
    await expect(kit.inboxes.run("work", "feed")).rejects.toMatchObject({ message: "not checked: Inboxes is off; settings and events are kept", status: 409 });
    // A reload with the plugin off: the inbox is still in the config, so its incarnation and state stay.
    const kept = kit.store.get("house.inboxes.v1.work/feed");
    await kit.inboxes.applied([house()], [house()], kit.inboxes.readPoint());
    expect(kit.store.inboxGeneration("work", "feed")).toBe(generation);
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBe(kept);
    // On again: the next check goes on from where it was; what came before is not posted or delivered again.
    items = [item("one"), item("two")];
    await kit.set(true);
    expect(kit.held.has("inbox")).toBe(false);
    expect(kit.inboxes.list("work")[0]!.status.off).toBeUndefined();
    await kit.tick(61_000);
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
    expect(kit.delivered.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
  });

  test("failed: as off, said so; its events wait held", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => [item("one")]), failActivate: true });
    await kit.start();
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "failed"]]);
    expect(kit.held.has("inbox")).toBe(true);
    expect(kit.inboxes.list("work")[0]!.status.off).toBe("not checked: Inboxes is not working (`house plugin ls` says why); settings and events are kept");
    await expect(kit.inboxes.run("work", "feed")).rejects.toMatchObject({ status: 409 });
    expect(kit.posted).toEqual([]);
  });
});

describe("journal reads (T24)", () => {
  test("a bot reads only what it was an audience of in its own workspace; a bot made again under its name reads nothing of its predecessor's", async () => {
    const home: House = { ...house(), name: "home", inboxes: [] };
    const kit = inboxHostKit({ houses: [house(), home], poll: source(() => [item("one")]) });
    await kit.start();
    await kit.tick();
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events).toHaveLength(1);
    expect(JSON.parse(await kit.call("inbox_history", "alice", {}, "home")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_search", "alice", { query: "Event" }, "home")).events).toEqual([]);
    // The bot deleted (core's records, whether the plugin is on or not) and made again under its name: nothing of its
    // predecessor's history is its.
    kit.store.forgetBot("work", "alice");
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_list", "alice")).archives).toEqual([]);
  });
});

describe("the owner's edit and removal racing a check (P5.5 races, through the plugin)", () => {
  test("an edit waits for the check under way, stopped first; a removal during a check: nothing goes out for the old incarnation, nothing is written", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const kit = inboxHostKit({ houses: [house()], poll: async (_source, _cursor, _initial, signal) => {
      if (gate) await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      return { items: [item(`n${Date.now()}`)], cursor: "c" };
    } });
    await kit.start();
    await kit.tick();
    const before = kit.posted.length;
    gate = new Promise<void>((resolve) => { release = resolve; });
    // A check under way (its read held up); the owner's edit stops it and waits for it before it saves anything.
    void kit.inboxes.run("work", "feed").catch(() => {});
    await Bun.sleep(5);
    expect(kit.inboxes.list("work")[0]!.status.running).toBe(true);
    const order: string[] = [];
    await kit.inboxes.edit("work", "feed", async () => { order.push(`edit while running: ${kit.inboxes.list("work")[0]!.status.running}`); });
    expect(order).toEqual(["edit while running: false"]);
    expect(kit.posted).toHaveLength(before);
    // A removal while a check is under way: its incarnation retired, the check stopped; what it read is never posted.
    void kit.inboxes.run("work", "feed").catch(() => {});
    await Bun.sleep(5);
    const kept = kit.store.get("house.inboxes.v1.work/feed");
    expect(kept).toBeDefined();
    kit.inboxes.removed("work", "feed");
    release();
    await Bun.sleep(10);
    expect(kit.posted).toHaveLength(before);
    expect(kit.store.inboxGeneration("work", "feed")).toBeUndefined();
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBeUndefined();
  });
});
