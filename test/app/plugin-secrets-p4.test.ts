import { expect, test } from "bun:test";

import { PluginHost, PortBook, pluginHostEnv } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { BundledPlugin } from "../../src/app/plugins";
import type { PluginContext } from "../../src/core/plugin";
import { SecretSlots, SLOT_MAX, SLOT_RETIRED_MS } from "../../src/core/secret-slots";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * Redaction of what a plugin marks (`ctx.secrets.mark`, p4-design.md §2.4, M12): keyed slots, a replaced value kept
 * redacted until its expiry or an hour, the least recently marked evicted past 10 000, never refused; and the daemon's
 * environment variables a plugin may read (`ctx.hostEnv`), each marked.
 */

test("redaction over long uptime: 20 000 rotations across 50 connections, the current tokens always redacted, a mark never refused", () => {
  let now = 1_700_000_000_000;
  const slots = new SecretSlots(() => now);
  const token = (connection: number, round: number) => `ya29.token-${connection}-${round}-${"x".repeat(20)}`;
  for (let round = 0; round < 400; round++) {
    for (let connection = 0; connection < 50; connection++) slots.mark(`google/${connection}/access`, token(connection, round), now + 3_600_000);
    now += 90_000; // a rotation every minute and a half, for ten hours of the fake clock
  }
  const values = new Set(slots.values());
  for (let connection = 0; connection < 50; connection++) expect(values.has(token(connection, 399))).toBe(true);
  // Replaced ones stay until their expiry (an hour after each was marked, the clock now a round past the last): the
  // thirty-eight rounds before the last, no older ones.
  expect(values.has(token(7, 399 - 38))).toBe(true);
  expect(values.has(token(7, 399 - 39))).toBe(false);
  expect(values.size).toBeLessThan(50 * 42);
  // Never refused, never throwing: odd values are ignored.
  for (const odd of [undefined, null, 5, "short", { toString: () => { throw new Error("no"); } }]) expect(() => slots.mark("x", odd)).not.toThrow();
  expect(() => slots.mark({ toString: () => "weird slot" }, "a-value-long-enough")).not.toThrow();
});

test("a replaced value without an expiry stays an hour; past 10 000 live slots the least recently marked goes first (still redacted an hour)", () => {
  let now = 0;
  const slots = new SecretSlots(() => now, { slots: 3 });
  slots.mark("a", "first-value-of-a");
  slots.mark("a", "second-value-of-a");
  now += SLOT_RETIRED_MS - 1;
  expect(slots.values()).toContain("first-value-of-a");
  now += 2;
  expect(slots.values()).not.toContain("first-value-of-a");
  // An expiry already past: dropped as soon as it is replaced.
  slots.mark("b", "value-of-b-past", now - 1);
  slots.mark("b", "value-of-b-now");
  expect(slots.values()).not.toContain("value-of-b-past");
  // Marking the same value again keeps it live and marked last.
  slots.mark("c", "value-of-c-one");
  slots.mark("a", "second-value-of-a");
  slots.mark("d", "value-of-d-one"); // the fourth slot: b, marked longest ago, is evicted
  expect(slots.values()).toEqual(expect.arrayContaining(["second-value-of-a", "value-of-c-one", "value-of-d-one", "value-of-b-now"]));
  now += SLOT_RETIRED_MS + 1;
  expect(slots.values().sort()).toEqual(["second-value-of-a", "value-of-c-one", "value-of-d-one"]);
  expect(SLOT_MAX).toBe(10_000);
});

/** A host with one bundled plugin whose `activate` gives its ctx out, on a fake clock. */
function host(household: Record<string, unknown> = {}, hostEnv: Record<string, string> = {}, now?: () => number) {
  const stateDir = tempDir();
  const lines: string[] = [];
  let ctx: PluginContext | undefined;
  const bundled: BundledPlugin = {
    manifest: { name: "household-plugin-cal", version: "1.0.0", type: "module", household: { id: "cal", label: "Cal", description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [], ...household } },
    load: async () => ({ activate: (given: PluginContext) => { ctx = given; return undefined; } }),
  };
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", bundled: [bundled], records: new SqliteStore(":memory:").plugins,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text.replaceAll("core-secret", "[redacted]"),
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    hostEnv, timeouts: { describe: 200, activate: 200, deactivate: 200, inFlight: 200 }, ...(now ? { now } : {}),
  });
  return { plugins, lines, ctx: () => ctx! };
}

test("what a plugin marks is taken out of its log, of its failures' words and of Household's own lines (secretValues); a rotated one too", async () => {
  const { plugins, lines, ctx } = host();
  plugins.discover();
  await plugins.prepare({ cal: { enabled: true } });
  await plugins.activateAll();
  ctx().secrets.mark("cal/1/access", "access-token-one-1234");
  ctx().log.info("calling with access-token-one-1234 and core-secret");
  ctx().secrets.mark("cal/1/access", "access-token-two-5678");
  ctx().log.info("now access-token-two-5678; before access-token-one-1234");
  expect(lines.filter((line) => line.startsWith("plugin cal:"))).toEqual(["plugin cal: calling with [redacted] and [redacted]", "plugin cal: now [redacted]; before [redacted]"]);
  expect(plugins.secretValues().sort()).toEqual(["access-token-one-1234", "access-token-two-5678"]);
  // Its failure's own words, logged with a ref, are redacted of them too.
  ctx().timers.timeout(() => { throw new Error("the refresh failed for access-token-two-5678"); }, 1);
  await Bun.sleep(30);
  expect(lines.find((line) => line.includes("a timer failed"))).toMatch(/^plugin cal: a timer failed \(ref [0-9a-f]{8}\): the refresh failed for \[redacted\]$/);
  await plugins.reconcile({ cal: { enabled: false } });
  // Off: a mark still never fails (a value marked late is redacted all the same).
  expect(() => ctx().secrets.mark("cal/2/access", "marked-after-the-end")).not.toThrow();
  expect(plugins.secretValues()).toContain("marked-after-the-end");
});

test("hostEnv: only the variables its manifest names, as read once at the start, each marked; another plugin's never; none named, none given", async () => {
  const env = pluginHostEnv({ HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret", HOUSEHOLD_P_OTHER__KEY: "another-plugins-key", HOUSEHOLD_LEGACY_ID: "a-legacy-client-id", PATH: "/bin", HOME: "/home/x", UNSET: undefined }, { cal: { env: ["HOUSEHOLD_LEGACY_ID"] } });
  expect(env).toEqual({ HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret", HOUSEHOLD_P_OTHER__KEY: "another-plugins-key", HOUSEHOLD_LEGACY_ID: "a-legacy-client-id" });
  const { plugins, lines, ctx } = host({ hostEnv: ["HOUSEHOLD_P_CAL__CLIENT_SECRET", "HOUSEHOLD_P_CAL__UNSET_ONE"] }, env);
  plugins.discover();
  await plugins.prepare({ cal: { enabled: true } });
  await plugins.activateAll();
  expect(ctx().hostEnv).toEqual({ HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret" });
  expect(Object.isFrozen(ctx().hostEnv)).toBe(true);
  ctx().log.warn("using the-cal-client-secret");
  expect(lines.at(-1)).toBe("plugin cal: using [redacted]");
  expect(plugins.secretValues()).toEqual(["the-cal-client-secret"]);
  const bare = host({}, env);
  bare.plugins.discover();
  await bare.plugins.prepare({ cal: { enabled: true } });
  await bare.plugins.activateAll();
  expect(bare.ctx().hostEnv).toBeUndefined();
});

test("M-4: a value is kept at most 16 KiB; a plugin's values hold at most 4 MiB in all, the latest kept; a line costs a search, not a rebuild", async () => {
  const { SLOT_VALUE_MAX, SLOTS_MAX_BYTES } = await import("../../src/core/secret-slots");
  const now = 0;
  const slots = new SecretSlots(() => now);
  slots.mark("big", `${"a".repeat(SLOT_VALUE_MAX)}${"b".repeat(30_000)}`);
  expect(slots.values()).toEqual(["a".repeat(SLOT_VALUE_MAX)]);
  // Replaced again and again (each old value kept redacted for an hour, room allowing).
  for (let index = 0; index < 1_000; index++) slots.mark("rotating", `${index}-${"v".repeat(SLOT_VALUE_MAX)}`);
  const values = slots.values();
  // Live values and replaced ones each hold at most SLOTS_MAX_BYTES.
  expect(values.reduce((sum, value) => sum + value.length, 0)).toBeLessThanOrEqual(2 * SLOTS_MAX_BYTES);
  expect(values.some((value) => value.startsWith("999-"))).toBe(true);
  // 10 000 live tokens: once its redactor is made, each line is a search (well under what a rebuild per line cost).
  const { plugins, ctx } = host();
  plugins.discover();
  await plugins.prepare({ cal: { enabled: true } });
  await plugins.activateAll();
  for (let index = 0; index < 10_000; index++) ctx().secrets.mark(`cal/${index}/access`, `ya29.token-${index}-${"x".repeat(30)}`);
  const line = `calling with ya29.token-77-${"x".repeat(30)} ${"and more words ".repeat(20)}`;
  expect(plugins.redactMarked(line)).toStartWith("calling with [redacted] and");
  const started = performance.now();
  for (let index = 0; index < 50; index++) plugins.redactMarked(line);
  expect((performance.now() - started) / 50).toBeLessThan(25);
});

test("M-5: two slot names alike in their first 200 characters are two slots; a host environment value is never evicted", async () => {
  let now = 0;
  const slots = new SecretSlots(() => now, { slots: 3 });
  // Pinned (a host environment value): past any number of marks, and any time, still redacted.
  slots.pin("HOUSEHOLD_P_CAL__SECRET", "the-pinned-secret");
  for (let index = 0; index < 50; index++) slots.mark(`flood/${index}`, `flood-value-${index}`);
  now += SLOT_RETIRED_MS * 2;
  expect(slots.values()).toContain("the-pinned-secret");
  // Through the host: slots keyed by their whole name, and a plugin flooding 10 001 slots never evicts its own host
  // environment value, however long after.
  let clock = 1_700_000_000_000;
  const env = { HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret" };
  const { plugins, ctx } = host({ hostEnv: ["HOUSEHOLD_P_CAL__CLIENT_SECRET"] }, env, () => clock);
  plugins.discover();
  await plugins.prepare({ cal: { enabled: true } });
  await plugins.activateAll();
  const prefix = "p".repeat(200);
  ctx().secrets.mark(`${prefix}/a`, "token-of-slot-a");
  ctx().secrets.mark(`${prefix}/b`, "token-of-slot-b");
  clock += SLOT_RETIRED_MS + 1;
  expect(plugins.redactMarked("token-of-slot-a token-of-slot-b")).toBe("[redacted] [redacted]");
  for (let index = 0; index <= 10_000; index++) ctx().secrets.mark(`x/${index}`, `flooding-value-${index}`);
  clock += SLOT_RETIRED_MS * 2;
  expect(plugins.redactMarked("the-cal-client-secret")).toBe("[redacted]");
});

test("the event log redacts every line with what it is given (the plugins' marks), its file and its printed line alike", async () => {
  const { EventLog } = await import("../../src/infra/event-log");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const path = join(tempDir(), "events.jsonl");
  const printed: string[] = [];
  const events = new EventLog(path, (line) => printed.push(line));
  events.redactWith((text) => text.replaceAll("marked-token-1234", "[redacted]"));
  events.info("core said marked-token-1234");
  await events.errorAsync("later marked-token-1234");
  events.agent("work", "sibling", { kind: "text", text: "the bot saw marked-token-1234" } as never);
  const file = readFileSync(path, "utf8");
  expect(file).not.toContain("marked-token-1234");
  expect(printed.join("\n")).not.toContain("marked-token-1234");
  expect(file.match(/\[redacted\]/g)).toHaveLength(3);
});

test("control-socket failures: their logged line goes through the sink's cached redactor (the plugins' marks) after its secrets", async () => {
  const { failureAnswer } = await import("../../src/infra/failures");
  const logged: string[] = [];
  const answer = failureAnswer(new Error("it held a-known-secret and plugin-mark-123456"), "control /x", { log: (line) => logged.push(line), secrets: () => ["a-known-secret"], redact: (text) => text.replaceAll("plugin-mark-123456", "[redacted]") });
  expect(answer).toMatch(/^internal error \(ref [0-9a-f]{8}\): see Household's log$/);
  expect(logged[0]).toMatch(/^control \/x failed \(ref [0-9a-f]{8}\): Error: it held \[redacted\] and \[redacted\]/);
  expect(logged[0]).not.toContain("plugin-mark-123456");
});

test("past the live characters' bound the slot marked longest ago is retired, never dropped: still redacted for its retirement time", () => {
  let now = 0;
  const slots = new SecretSlots(() => now, { bytes: 40 });
  slots.mark("one", "first-live-token-x"); // 18
  slots.mark("two", "second-live-token"); // 17: 35 in all
  slots.mark("three", "third-live-token-x"); // 18: past 40, "one" is retired, not dropped
  expect(slots.values().sort()).toEqual(["first-live-token-x", "second-live-token", "third-live-token-x"]);
  now += SLOT_RETIRED_MS - 1;
  expect(slots.values()).toContain("first-live-token-x");
  now += 2;
  expect(slots.values()).not.toContain("first-live-token-x");
});
