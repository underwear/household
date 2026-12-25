import { expect, test } from "bun:test";

import { pluginLib } from "../../src/app/plugin-host";
import { inboxKey, parsePlaceKey, petPlaceKey, topicPlaceKey } from "../../src/core/channels";
import { rateLimitedMs, RateLimited, inboxPostText } from "../../src/core/channel";
import { HOUSEHOLD_BRAND, isBranded } from "../../src/core/errors";
import { MAX_TIMER_MS, timerMs } from "../../src/core/clock";
import { z } from "zod";
import { ApprovalService } from "../../src/app/approvals";
import { ConnectorWrites } from "../../src/app/connector-writes";
import type { ApprovalOperationDescriptor } from "../../src/core/approval-records";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { SqliteStore } from "../../src/infra/sqlite-store";

const SEND: ApprovalOperationDescriptor = {
  provider: "connector:google", id: "test.send", version: 1, keys: "writes", content: z.strictObject({ text: z.string() }),
  preview: (content) => ({ kind: "change", where: "Test", action: "Send a text", facts: [{ label: "Text", value: (content as { text: string }).text }], shown: ["text"] }),
  request: (content, seed) => ({ content, seed }),
};

/** A durable change of the test's own, carried out by `execute` once approved (as durable-approvals.test.ts makes one). */
function durable(execute: () => Promise<unknown>) {
  const store = new SqliteStore(":memory:");
  const blobs = new ApprovalBlobStore(":memory:");
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const writes = new ConnectorWrites(store, { ask: async () => undefined }, Date.now, 600_000, () => "life-1", undefined, service);
  writes.bind(SEND, { authorize: () => {}, execute: async () => execute() }, undefined, "core");
  const ask = (text: string, request: string) => writes.run({
    caller: { house: "home", pet: "alice" }, provider: "google", connection: "conn-1", account: "me@example.org", operation: "test.send", params: { text }, clientRequestId: request,
    signal: new AbortController().signal, validate: () => {}, execute: async (): Promise<unknown> => { throw new Error("a durable change runs by its executor"); },
    durable: { descriptor: SEND, accountId: "subject-1", prepare: async () => ({ content: { text }, blobs: [], review: { text } }) },
  });
  return { store, service, ask, close: () => { service.stop(); writes.stop(); store.close(); blobs.close(); } };
}

/*
 * `lib` (p4-design.md §2.5, M10): Household's single definitions a plugin is given instead of importing them, and the
 * error classes core reads by their brand, never by `instanceof`.
 */

test("lib gives core's own definitions, frozen: places, an inbox post's words, the fields' rules, timers, descriptions, redaction", () => {
  const lib = pluginLib();
  expect(Object.isFrozen(lib)).toBe(true);
  expect(lib.places.petPlaceKey("sibling", "work/telly")).toBe(petPlaceKey("sibling", "work/telly"));
  expect(lib.places.topicPlaceKey("news", "work/telly")).toBe(topicPlaceKey("news", "work/telly"));
  expect(lib.places.inboxKey("work/telly")).toBe(inboxKey("work/telly"));
  expect(lib.places.parsePlaceKey("pet:sibling@work/telly")).toEqual(parsePlaceKey("pet:sibling@work/telly")!);
  expect(lib.inboxPostText("x".repeat(10_000))).toBe(inboxPostText("x".repeat(10_000)));
  expect(lib.fields.credential("its token").safeParse("has a space").success).toBe(false);
  expect(lib.fields.credential("its token").safeParse("abc123").success).toBe(true);
  expect(typeof lib.fields.TOO_LARGE).toBe("string");
  expect(lib.timerMs(-5)).toBe(0);
  expect(lib.timerMs(Number.MAX_SAFE_INTEGER)).toBe(timerMs(Number.MAX_SAFE_INTEGER));
  expect(lib.timerMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_TIMER_MS);
  expect(lib.sanitizeDescription("a\nline\u0007")).not.toContain("\n");
  expect(lib.redact("token abcdef123456 in a line", ["abcdef123456"])).toBe("token [redacted] in a line");
  // Its classes are core's, frozen with their prototypes: no plugin changes them under core.
  expect(lib.RateLimited).toBe(RateLimited);
  expect(Object.isFrozen(lib.RateLimited.prototype)).toBe(true);
  expect(() => { (lib.NotDone.prototype as unknown as Record<string, unknown>).message = "patched"; }).toThrow();
});

test("core reads lib's errors by their brand: a plugin's RateLimited, and one made by another copy of the class", () => {
  const lib = pluginLib();
  expect(rateLimitedMs(new lib.RateLimited(5_000))).toBe(5_000);
  // Another copy of the class (a plugin's own build of Household's code): no instanceof, the brand alone.
  const copy = Object.assign(new Error("rate limited"), { [HOUSEHOLD_BRAND]: "RateLimited", retryAfterMs: 2_000 });
  expect(copy instanceof RateLimited).toBe(false);
  expect(rateLimitedMs(copy)).toBe(2_000);
  // A brand with no usable wait: read as none, never as a wait past what a timer can.
  expect(rateLimitedMs(Object.assign(new Error("x"), { [HOUSEHOLD_BRAND]: "RateLimited", retryAfterMs: "soon" }))).toBe(0);
  expect(rateLimitedMs(Object.assign(new Error("x"), { [HOUSEHOLD_BRAND]: "RateLimited", retryAfterMs: 10 ** 15 }))).toBe(MAX_TIMER_MS);
  expect(rateLimitedMs(new Error("plain"))).toBeUndefined();
  expect(isBranded(new lib.StatusGone("gone"), "StatusGone")).toBe(true);
  expect(isBranded(new lib.DownloadRefused("too big"), "DownloadRefused")).toBe(true);
  expect(isBranded(new lib.NotDone("no"), "MayHaveHappened")).toBe(false);
});

test("an executor's outcome by its brand: NotDone fails the change with its words, MayHaveHappened is unknown with its words, DoneThen is done then follows", async () => {
  for (const [outcome, state, detail] of [
    [Object.assign(new Error("the plugin's own words: nothing was sent"), { [HOUSEHOLD_BRAND]: "NotDone" }), "failed", "the plugin's own words: nothing was sent"],
    [new (pluginLib().MayHaveHappened)("check the outbox"), "unknown", "check the outbox"],
    [new Error("anything else"), "unknown", "The change may have happened. Inspect the account; this request will never execute again."],
  ] as const) {
    const s = durable(async () => { throw outcome; });
    const call = s.ask("hello", "c1");
    await waitPending(s);
    const record = s.store.approvals.list().find((each) => each.state === "pending")!;
    expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
    await call.catch(() => {});
    expect(s.store.approvals.get(record.id)).toMatchObject({ state, detail });
    s.close();
  }
  let followed = false;
  const lib = pluginLib();
  const s = durable(async () => new lib.DoneThen({ sent: true }, async () => { followed = true; return undefined; }));
  const call = s.ask("hello", "c1");
  await waitPending(s);
  const record = s.store.approvals.list().find((each) => each.state === "pending")!;
  await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint });
  expect(await call).toEqual({ sent: true });
  expect(s.store.approvals.get(record.id)?.state).toBe("done");
  expect(followed).toBe(true);
  s.close();
});

async function waitPending(s: ReturnType<typeof durable>) {
  const until = Date.now() + 5_000;
  while (!s.store.approvals.list().some((each) => each.state === "pending")) {
    if (Date.now() > until) throw new Error("no record came to wait for the owner");
    await Bun.sleep(5);
  }
}

test("M-3: a StatusGone a plugin's channel throws keeps its brand through the host's call; a plain error is the plugin's failure; a getter is never run", async () => {
  const { PluginHost, PortBook, PluginFailure } = await import("../../src/app/plugin-host");
  const { markerPath, StartMarker } = await import("../../src/app/plugin-breaker");
  const { FakeChannel } = await import("./fake-channel");
  const { tempDir } = await import("../helpers");
  let throwing: unknown;
  class Gone extends FakeChannel {
    override async postStatus(): Promise<never> { throw throwing; }
  }
  const stateDir = tempDir();
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", records: new SqliteStore(":memory:").plugins, log: { info() {}, warn() {}, error() {} }, redact: (value) => value,
    bundled: [{
      manifest: { name: "household-plugin-rooms", version: "1.0.0", type: "module", household: { id: "rooms", label: "Rooms", description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"] } },
      load: async () => ({ activate: (ctx: import("../../src/core/plugin").PluginContext) => {
        throwing = new ctx.lib.StatusGone("the post is gone");
        return { messenger: { reconcile: (wanted: { id: string }[]) => new Map(wanted.map(({ id }) => [id, { channel: new Gone() }])) } };
      } }),
    }],
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
  });
  plugins.discover();
  await plugins.prepare({ rooms: { enabled: true } });
  await plugins.activateAll();
  const wanted = [{ id: "work/room", key: "room", house: { name: "work", pets: [], features: {} }, config: { kind: "chat-room", chat: "room" } }] as never;
  const channel = plugins.messengers()[0]!.reconcile(wanted, new Set()).get("work/room")!.channel!;
  const caught = async () => { try { await channel.postStatus({ kind: "pet-thread", pet: "x" } as never, { state: "over", title: "Done" }); } catch (error) { return error; } return undefined; };
  expect(isBranded(await caught(), "StatusGone")).toBe(true);
  expect(rateLimitedMs(await caught())).toBeUndefined();
  throwing = new Error("its own trouble");
  expect(await caught()).toBeInstanceOf(PluginFailure);
  // A brand behind a getter (code of the plugin's) is never run, and reads as no brand.
  let ran = false;
  const sneaky = new Error("sneaky");
  Object.defineProperty(sneaky, HOUSEHOLD_BRAND, { get: () => { ran = true; return "StatusGone"; } });
  throwing = sneaky;
  expect(await caught()).toBeInstanceOf(PluginFailure);
  const retry = Object.defineProperty(Object.assign(new Error("x"), { [HOUSEHOLD_BRAND]: "RateLimited" }), "retryAfterMs", { get: () => { ran = true; return 5; } });
  expect(rateLimitedMs(retry)).toBe(0);
  expect(ran).toBe(false);
  await plugins.stopAll();
});
