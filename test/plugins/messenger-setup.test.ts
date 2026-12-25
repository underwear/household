import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { householdConfig } from "../../src/app/kinds";
import { messengerSetupRoutes, onboardingSetups } from "../../src/app/messenger-setup-routes";
import { knownChannelKinds } from "../../src/app/kinds";
import { Onboarding } from "../../src/app/onboarding";
import { routeSegments } from "../../src/core/plugin-route-paths";
import { tempDir, waitFor } from "../helpers";
import { roomsHost } from "./rooms-kit";

/*
 * A messenger plugin's setup (p4-design.md §4.9), served by core at `/api/plugins/<id>/setup/*`: each credential checked
 * by its kind's field check before the plugin sees it, what the plugin gives made plain text and checked, its own kinds
 * only, and the wait for a new bot's first message run by core's Onboarding over the plugin's watch (under its own lock).
 */

const TOKEN = "room-token-aaaa-1111";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function setupApi(yaml = "houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n") {
  const rooms = await roomsHost();
  stops.push(rooms.stop);
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, yaml, { mode: 0o600 });
  const config = householdConfig(path, undefined, undefined, () => rooms.registry.kinds());
  const onboarding = new Onboarding({
    watch: (token, options) => rooms.host.setupFor(options.kind!)!.watch!(token, { kind: options.kind!, group: options.group, signal: options.signal, timeoutMs: options.timeoutMs ?? 60_000, onContact: options.onContact, onGroup: options.onGroup }),
    checkGroup: (token, chat, kind) => rooms.host.setupFor(kind)!.checkChat!(token, chat, kind),
    apply: async () => undefined,
  });
  stops.push(() => onboarding.stopAll());
  const routes = messengerSetupRoutes({ host: rooms.host, config, kinds: rooms.registry.liveKinds, checks: rooms.registry.liveChecks, onboarding: () => onboarding });
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await routes(new Request(`http://household.test${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
    return answer ? { status: answer.status, body: await answer.json() as Record<string, unknown> } : undefined;
  };
  return { ...rooms, call, config, onboarding };
}

describe("a messenger plugin's setup, served by core", () => {
  test("its bot's name, a chat's needs, a member's chat: each credential checked first, each answer made plain", async () => {
    const { call, platform } = await setupApi();
    // The kind's own check refuses a token it does not know, before the plugin's setup is asked anything.
    const sent = platform.calls.length;
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "work", kind: "rooms-chat", token: "not-a-token" })).toEqual({ status: 400, body: { error: "Rooms does not know this bot token" } });
    expect(platform.calls.length).toBe(sent);
    // The plugin's name for its bot, on one line of plain text.
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "work", kind: "rooms-chat", token: TOKEN })).toEqual({ status: 200, body: { name: "@rooms_bot <b>(the bot)</b>" } });
    expect(await call("POST", "/api/plugins/rooms/setup/check-chat", { house: "work", kind: "rooms-chat", token: TOKEN, chat: "r-closed" })).toEqual({ status: 200, body: { id: "r-closed", title: "Room r-closed", problems: ["the room is closed to bots"] } });
    expect(await call("POST", "/api/plugins/rooms/setup/resolve-chat", { house: "work", kind: "rooms-chat", fields: { token: TOKEN }, member: "u7" })).toEqual({ status: 200, body: { chat: "dm-u7", owner: "u7", url: "https://rooms.example/dm/u7" } });
    // Its own kinds only; an unknown workspace; a body that is not the route's.
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "work", kind: "telegram-private", token: TOKEN })).toMatchObject({ status: 400, body: { error: "plugin Rooms sets up rooms-chat, not telegram-private" } });
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "nowhere", kind: "rooms-chat", token: TOKEN })).toMatchObject({ status: 404 });
    // The kind is weighed before anything else of the request.
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "nowhere", kind: "telegram-private", token: TOKEN })).toMatchObject({ status: 400, body: { error: "plugin Rooms sets up rooms-chat, not telegram-private" } });
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "work", kind: "rooms-chat", token: TOKEN, extra: 1 })).toMatchObject({ status: 400 });
    // Not a setup path, or no such plugin: not this router's, or 404.
    expect(await call("POST", "/api/plugins/rooms/notes")).toBeUndefined();
    expect(await call("POST", "/api/plugins/nothere/setup/bot-name", { house: "work", kind: "rooms-chat", token: TOKEN })).toMatchObject({ status: 404 });
    expect(await call("GET", "/api/plugins/rooms/setup/bot-name")).toMatchObject({ status: 405 });
  });

  test("what a plugin's setup gives that is not what core takes is its failure, never passed on", async () => {
    const { call, host } = await setupApi();
    const setup = host.setupFor("rooms-chat")!;
    expect(setup.kinds).toEqual(["rooms-chat"]);
    // Its own kinds only, whoever asks (core's onboarding too).
    await expect(setup.botName!(TOKEN, "telegram-private")).rejects.toThrow("plugin Rooms sets up rooms-chat, not telegram-private");
    // An answer with an http link, or without a chat, is refused by core (502: the plugin's), whatever the plugin says.
    const original = (host as unknown as { entries: Map<string, { activation: { contributions: { messenger: { setup: Record<string, unknown> } } } }> }).entries.get("rooms")!.activation.contributions.messenger.setup;
    original.resolveChat = async () => ({ chat: "dm-1", owner: "u1", url: "http://rooms.example/dm" });
    original.checkChat = async () => ({ title: "no id" });
    expect(await call("POST", "/api/plugins/rooms/setup/resolve-chat", { house: "work", kind: "rooms-chat", fields: { token: TOKEN }, member: "u1" })).toMatchObject({ status: 502, body: { error: expect.stringContaining("resolveChat gave no chat, owner and https link") } });
    expect(await call("POST", "/api/plugins/rooms/setup/check-chat", { house: "work", kind: "rooms-chat", token: TOKEN, chat: "r1" })).toMatchObject({ status: 502, body: { error: expect.stringContaining("checkChat gave no chat") } });
  });

  test("the wait for a new bot's first message: core's, over the plugin's watch under its own lock; another plugin's wait is none of its", async () => {
    const { call, platform, reservations, onboarding } = await setupApi();
    const started = await call("POST", "/api/plugins/rooms/setup/watch", { house: "work", kind: "rooms-chat", token: TOKEN });
    expect(started).toMatchObject({ status: 201, body: { bot: "@rooms_bot" } });
    const id = started!.body.id as string;
    // The plugin reads the bot as a reader for a while, under the lock core keys with its platform.
    await waitFor(() => reservations.holderOf("rooms:1111")?.kind === "setup");
    expect(await call("GET", `/api/plugins/rooms/setup/watch/${id}`)).toMatchObject({ status: 200, body: { status: "waiting", needsGroup: false, bot: "@rooms_bot" } });
    platform.deliver("1111", { type: "message", room: "dm-u7", id: 1, user: { id: "u7", name: "Ann" }, text: "hi" });
    await waitFor(() => onboarding.status(id).status === "ready");
    // Its contact as core keeps it: plain text (the bell character gone).
    expect(await call("GET", `/api/plugins/rooms/setup/watch/${id}`)).toMatchObject({ status: 200, body: { status: "ready", contact: { id: "u7", name: "Ann", username: "someone" } } });
    await waitFor(() => reservations.holderOf("rooms:1111") === undefined);
    // A wait of another kind (core's, another plugin's) is not reached through this plugin's path.
    const other = onboarding.listen("123:core-telegram-token", "work", "telegram-private", "@core_bot", false);
    expect(await call("GET", `/api/plugins/rooms/setup/watch/${other}`)).toMatchObject({ status: 404 });
    expect(await call("DELETE", `/api/plugins/rooms/setup/watch/${id}`)).toEqual({ status: 200, body: {} });
    expect(await call("GET", `/api/plugins/rooms/setup/watch/${id}`)).toMatchObject({ status: 404 });
  });

  test("a bot the config gives a channel already is the daemon's: its wait is the owner's to type; turned off, the setup answers 409", async () => {
    const { call, host } = await setupApi("houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n    channels:\n      - {kind: rooms-chat, chat: dm-u7, token: room-token-aaaa-1111, pets: [sibling]}\n");
    const started = await call("POST", "/api/plugins/rooms/setup/watch", { house: "work", kind: "rooms-chat", token: TOKEN });
    expect(started).toMatchObject({ status: 201 });
    expect(await call("GET", `/api/plugins/rooms/setup/watch/${started!.body.id as string}`)).toMatchObject({ body: { status: "manual" } });
    await host.disable("rooms");
    expect(await call("POST", "/api/plugins/rooms/setup/bot-name", { house: "work", kind: "rooms-chat", token: TOKEN })).toMatchObject({ status: 409, body: { error: expect.stringContaining("plugin Rooms is off") } });
  });

  test("core's onboarding sends a plugin's kind to its setup, core's kinds to core's messengers, and refuses any other: a plugin's credential never reaches a core service", async () => {
    const { host } = await setupApi();
    const asked: string[] = [];
    const core = {
      watch: async (token: string) => { asked.push(`core watch ${token}`); return "timeout" as const; },
      checkGroup: async (token: string, chat: string) => { asked.push(`core check ${token}`); return { id: chat, title: "", problems: [] }; },
    };
    const setups = onboardingSetups({ setupFor: (kind) => host.setupFor(kind), offOwner: (kind) => host.offOwner("kind", kind), coreKinds: knownChannelKinds, core });
    const options = (kind: string) => ({ kind, group: false, signal: AbortSignal.timeout(5_000), timeoutMs: 50, onContact() {}, onGroup() {} });
    // Its own kind: the plugin's setup (it times out here, nobody writes).
    expect(await setups.watch(TOKEN, options("rooms-chat"))).toBe("timeout");
    expect(await setups.checkGroup(TOKEN, "r1", "rooms-chat")).toMatchObject({ id: "r1", title: "Room r1" });
    // A core kind: core's.
    await setups.watch("123:core", options("telegram-private"));
    await setups.checkGroup("123:core", "-100", "telegram-group");
    expect(asked).toEqual(["core watch 123:core", "core check 123:core"]);
    // The plugin off: its kind is refused, said with its plugin; never core's messengers.
    await host.disable("rooms");
    await expect(setups.watch(TOKEN, options("rooms-chat"))).rejects.toThrow("plugin Rooms is off");
    await expect(setups.checkGroup(TOKEN, "r1", "rooms-chat")).rejects.toThrow("plugin Rooms is off");
    await expect(setups.watch(TOKEN, options("nobody-chat"))).rejects.toThrow("no messenger sets up channels of kind nobody-chat");
    expect(asked).toHaveLength(2);
  });

  test("what a plugin's watch tells after it was turned off (while it drains) reaches nobody", async () => {
    const rooms = await roomsHost({ inFlight: 300 });
    stops.push(rooms.stop);
    const contacts: unknown[] = [];
    const watching = rooms.host.setupFor("rooms-chat")!.watch!(TOKEN, { kind: "rooms-chat", group: false, signal: new AbortController().signal, timeoutMs: 5_000, onContact: (contact) => void contacts.push(contact), onGroup() {} });
    await waitFor(() => rooms.platform.listeners.has("1111"));
    const off = rooms.host.disable("rooms");
    // Ended, its watch still in flight (draining, its signal not fired yet): the person writes.
    rooms.platform.deliver("1111", { type: "message", room: "dm-u7", id: 1, user: { id: "u7", name: "Ann" }, text: "hi" });
    await off;
    await watching.catch(() => undefined);
    expect(contacts).toEqual([]);
  });

  test("`setup` under a plugin's own path is core's: no plugin route may take it", () => {
    expect(routeSegments("rooms", "/api/plugins/rooms/setup/bot-name")).toBe("a route's path may not start with setup (Household's own)");
  });
});
