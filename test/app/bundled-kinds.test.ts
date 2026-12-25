import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachBundled, describedMessengers, offBundled, readBundled } from "../../src/app/bundled-kinds";
import { ChannelRegistry, knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import type { BundledPlugin } from "../../src/app/plugins";
import type { PluginLib } from "../../src/core/plugin";
import { tempDir } from "../helpers";

/*
 * What reads household.yaml with no daemon to ask (app/bundled-kinds.ts): the bundled plugins the config wants on,
 * described (static, no ctx); those off or not working said to need their plugin; and the CLI reading an HTTP endpoint
 * offline as the daemon reads it.
 */

const fixture = (id: string, extra: Record<string, unknown>, module: () => Promise<unknown>): BundledPlugin => ({
  manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", household: { id, label: id.toUpperCase(), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["messenger"], ...extra } },
  load: module,
});
const rooms = fixture("rooms", { provides: { platforms: ["room"], channelKinds: ["room-chat"] } }, async () => ({
  describe: (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [{ spec: { kind: "room-chat", platform: "room", audience: "group", label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string() }) }] } }),
}));
const broken = fixture("broken", { provides: { platforms: ["bad"], channelKinds: ["bad-chat"] } }, async () => ({ describe: () => { throw new Error("no"); } }));
const sleepy = fixture("sleepy", { defaultEnabled: false, provides: { platforms: ["nap"], channelKinds: ["nap-chat"] } }, async () => { throw new Error("never loaded: it is off"); });
const invalid: BundledPlugin = { manifest: { name: "household-plugin-x", household: { id: "x" } }, load: async () => ({}) };

test("the bundled plugins as the config wants them: on ones described, off ones not loaded, one that fails not working, an invalid manifest left out", async () => {
  const read = await readBundled({ sleepy: { enabled: false } }, [rooms, broken, sleepy, invalid]);
  expect(read.map(({ id, on, failed, kinds }) => ({ id, on, failed, kinds }))).toEqual([
    { id: "rooms", on: true, failed: undefined, kinds: ["room-chat"] },
    { id: "broken", on: false, failed: true, kinds: ["bad-chat"] },
    { id: "sleepy", on: false, failed: undefined, kinds: ["nap-chat"] },
  ]);
  expect(describedMessengers(read).flatMap((each) => each.kinds.map((kind) => kind.spec.kind))).toEqual(["room-chat"]);
  expect(offBundled(read, "kind", "bad-chat")).toEqual({ id: "broken", label: "BROKEN", failed: true, problem: "its code would not load" });
  expect(offBundled(read, "platform", "nap")).toEqual({ id: "sleepy", label: "SLEEPY" });
  expect(offBundled(read, "kind", "room-chat")).toBeUndefined(); // on: the registry's
  // Turned on in the config, the off one is read too (and its load runs).
  await expect(readBundled({ sleepy: { enabled: true } }, [sleepy]).then((each) => each[0]!.failed)).resolves.toBe(true);
});

test("attachBundled gives a registry the kinds of the bundled plugins on, and says which plugin a kind of one off needs; an unreadable config leaves it as it was", async () => {
  const registry = new ChannelRegistry();
  await attachBundled(registry, async () => ({ sleepy: { enabled: false } }), [rooms, broken, sleepy]);
  expect(registry.kinds().has("room-chat")).toBe(true);
  expect(registry.platforms().has("room")).toBe(true);
  expect(registry.needs("nap-chat")).toEqual({ id: "sleepy", label: "SLEEPY" });
  expect(registry.needs("bad-chat")).toEqual({ id: "broken", label: "BROKEN", failed: true, problem: "its code would not load" });
  const untouched = new ChannelRegistry();
  expect(await attachBundled(untouched, async () => { throw new Error("unreadable"); }, [rooms])).toEqual([]);
  expect(untouched.kinds().has("room-chat")).toBe(false);
});

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const TOKEN = "s3cret-endpoint-token-0123";

/**
 * `house <args>` with no daemon, on household.yaml `yaml` (the real bundled plugins). `address(file)` may name what
 * to pass last, read from the written file (a channel's id, as the admin shows it).
 */
async function offline(yaml: string, ...args: (string | ((file: string) => Promise<string>))[]) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const file = join(dirs.HOUSEHOLD_CONFIG_DIR, "household.yaml");
  writeFileSync(file, yaml, { mode: 0o600 });
  args = await Promise.all(args.map((arg) => (typeof arg === "string" ? arg : arg(file))));
  const proc = Bun.spawn([process.execPath, cli, ...(args as string[])], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err, text: () => readFileSync(file, "utf8") };
}

const yaml = (plugins = "") => [
  "houses:", "  work:", "    features: {httpChannels: true}",
  "    pets:", "      sibling: {title: Sibling}", "    network: {allow: []}",
  "    people:", "      owners: {http: [homepod]}",
  "    channels:", `      - {kind: http-endpoint, name: HomePod, token: "${TOKEN}", chat: homepod, port: 8790, replyText: "Got it.", pets: [sibling]}`,
  plugins, "",
].join("\n");

test("offline, the CLI reads an HTTP endpoint as the daemon does: listed, removed with its callers' owner; with the plugin off, said to need it and kept", async () => {
  const listed = await offline(yaml(), "ls");
  expect(listed.code).toBe(0);
  expect(listed.out).toContain("1. HomePod  http-endpoint  chat homepod  bots: sibling");
  const off = await offline(yaml("plugins:\n  http-channel: {enabled: false}"), "ls");
  expect(off.out).toContain("! unavailable: it needs plugin HTTP channel, which is off");
  // Added by its own commands, which ask whom its callers speak as: said with no daemon too.
  const add = await offline(yaml(), "channel", "add", "work", "--kind", "http-endpoint", "--chat", "kitchen");
  expect([add.code, add.err]).toEqual([2, expect.stringContaining("a channel of kind http-endpoint (HTTP endpoint) has its own commands, which ask whom its callers speak as: house endpoint add")]);
  const removed = await offline(yaml(), "channel", "rm", "work", "homepod");
  expect([removed.code, removed.out.split("\n")[0]]).toEqual([0, "channel 1 (HomePod) removed from workspace 'work', and its caller's owner http homepod with it"]);
  expect(removed.text()).not.toContain("http-endpoint");
  expect(removed.text()).not.toContain("homepod");
  const kept = await offline(yaml("plugins:\n  http-channel: {enabled: false}"), "channel", "rm", "work", "homepod");
  // Off, it is read as no kind this process knows: not found by its chat, so kept, with its callers' owner.
  expect(kept.code).toBe(1);
  expect(kept.err).toContain("workspace 'work' has no channel of chat 'homepod'");
  expect(kept.text()).toBe(yaml("plugins:\n  http-channel: {enabled: false}"));
  // Nor by an id another process gave it (the admin's: ids are salted per process): out of date, kept with its owner.
  const idOf = async (file: string) => { const store = new ConfigStore(file, knownChannelKinds, []); return store.channelRef(await store.load(), "work", 0); };
  const byId = await offline(yaml("plugins:\n  http-channel: {enabled: false}"), "channel", "rm", "work", idOf);
  expect(byId.code).toBe(1);
  expect(byId.err).toContain("the page is out of date");
  expect(byId.text()).toBe(yaml("plugins:\n  http-channel: {enabled: false}"));
}, 30_000);
