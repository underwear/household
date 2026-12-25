import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openChannels } from "../../src/app/channels";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { ChannelRegistry } from "../../src/app/kinds";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import type { SenderRef } from "../../src/core/channel";
import { callerOwner, channelKey, type ChannelKindSpec } from "../../src/core/channels";
import type { MessageDraft } from "../../src/core/message";
import type { PluginContext, PluginLib } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { FakeChannel, text } from "./fake-channel";

/*
 * A plugin's messenger end to end (p3-design.md §3.2, §5.2, P3.1's seam): its kind parses from household.yaml through
 * the registry's getter, its channel opens through `openChannels`, its platform's owner is trusted only through its own
 * channels; turned off, its channels are of a kind unknown and an old channel's onMessage is dropped.
 */

const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** The fixture messenger's channel: a fake channel whose people are `chat.user.<id>`, and the onMessage it was given. */
class RoomChannel extends FakeChannel {
  given?: (message: never) => Promise<unknown>;
  override start(onMessage: Parameters<FakeChannel["start"]>[0]): void { super.start(onMessage); this.given = onMessage as never; }
  override isSender(ref: SenderRef, id: string): boolean { return ref === `chat.user.${id}`; }
}

function fixture(valid: (id: string) => boolean = (id) => /^[a-z]+$/.test(id)) {
  const opened = new Map<string, RoomChannel>();
  const room: BundledPlugin = {
    manifest: { name: "household-plugin-rooms", version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" }, household: { id: "rooms", label: "Rooms", description: "Chat rooms.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } } },
    load: async () => ({
      describe: (lib: PluginLib) => ({
        messenger: {
          platforms: [{ platform: "chat", label: "Chat", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Chat user id" }, valid }],
          kinds: [{ spec: { kind: "chat-room", platform: "chat", audience: "group", label: "Chat room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [], callerOwner: "chat" } as unknown as ChannelKindSpec, schema: lib.z.strictObject({ chat: lib.z.string().regex(/^room-\d+$/, "a room is room-<n>") }), checks: {} }],
        },
      }),
      activate: (_ctx: PluginContext) => ({
        messenger: {
          reconcile: (wanted: { id: string }[]) => new Map(wanted.map(({ id }) => {
            const channel = opened.get(id) ?? new RoomChannel();
            opened.set(id, channel);
            return [id, { channel }];
          })),
        },
      }),
    }),
  };
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  stops.push(() => store.close());
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: [room], records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (value) => value,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
  });
  const registry = new ChannelRegistry();
  registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap() });
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, [
    "plugins:", "  rooms: {enabled: true}",
    "houses:", "  work:",
    "    pets:", "      sibling: {title: Sibling, agent: claude-code-tmux}",
    "    network: {allow: []}",
    "    people:", "      owners: {chat: [boss]}",
    "    channels:", "      - {kind: chat-room, chat: room-1, pets: [sibling]}", "      - {kind: chat-room, chat: lobby, pets: [sibling]}", "",
  ].join("\n"));
  const config = new ConfigStore(path, registry.kinds, []);
  const sent: MessageDraft[] = [];
  const delivery = {
    send: (_house: string, _pet: string, draft: MessageDraft) => { sent.push(draft); return { activity: "idle" as const, queued: 1 }; },
    answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true,
  };
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const chat = new Chat(delivery, openChannels({ state: store, events, messengers: registry.messengers }), events, new Dialogs(events), store, undefined, { known: registry });
  stops.push(() => chat.stop());
  return { host, registry, config, chat, opened, sent, store };
}

test("a plugin's kind parses through the getter, opens through openChannels, and its platform's owner is trusted through its own channel", async () => {
  const { host, registry, config, chat, opened, sent, store } = fixture();
  expect((await config.load()).houses[0]!.channels.map((channel) => channel.unavailable?.cause ?? "ok")).toEqual(["kind", "kind"]); // before it runs
  host.discover();
  await host.prepare((await config.load()).plugins);
  host.parsed();
  await host.activateAll();
  const household = await config.load();
  const [room, lobby] = household.houses[0]!.channels;
  expect(room!.unavailable).toBeUndefined();
  expect(lobby!.unavailable).toMatchObject({ cause: "fields" }); // its schema refused "lobby"
  expect(callerOwner(registry.kinds(), room!)).toEqual({ platform: "chat", id: "room-1" });
  await chat.setHouses(household.houses);
  await waitFor(() => opened.get(`work/${channelKey(room!)}`)?.given !== undefined);
  const channel = opened.get(`work/${channelKey(room!)}`)!;
  // A reload with the plugin on keeps its channel as it is (its messenger the same object: what it opened stays its own).
  await chat.setHouses((await config.load()).houses);
  await channel.say(text("hello", { from: { ref: "chat.user.boss" as SenderRef, name: "Boss" } }));
  await waitFor(() => sent.length === 1);
  const via = store.channelId("work", channelKey(room!));
  expect(chat.conversation("work", "sibling")!.trust("chat.user.boss" as SenderRef, via)).toBe("owner");
  expect(chat.conversation("work", "sibling")!.trust("chat.user.guest" as SenderRef, via)).toBe("guest");
  expect(chat.conversation("work", "sibling")!.trust("fake.user.1" as SenderRef, via)).toBe("guest");

  // Turned off: its kind is unknown (unavailable: kind, never a crash), its channel closed, an old onMessage dropped.
  await host.reconcile({});
  const after = await config.load();
  expect(after.houses[0]!.channels.map((each) => each.unavailable?.cause)).toEqual(["kind", "kind"]);
  await chat.setHouses(after.houses);
  await waitFor(() => channel.stopped === true);
  const before = sent.length;
  await channel.given!(text("after it is off", { from: { ref: "chat.user.boss" as SenderRef, name: "Boss" } }) as never);
  expect(sent.length).toBe(before);
  expect(chat.conversation("work", "sibling")!.trust("chat.user.boss" as SenderRef, via)).toBe("guest");

  // On again: the same channel object the plugin kept is opened anew, under its new activation; messages flow, and
  // its platform's owner is trusted again.
  await host.reconcile({ rooms: { enabled: true } });
  const again = await config.load();
  expect(again.houses[0]!.channels[0]!.unavailable).toBeUndefined();
  const onBefore = channel.given;
  await chat.setHouses(again.houses);
  await waitFor(() => channel.given !== onBefore);
  await channel.say(text("back again", { from: { ref: "chat.user.boss" as SenderRef, name: "Boss" } }));
  await waitFor(() => sent.length === before + 1);
  expect(sent.at(-1)!.text).toContain("back again");
  expect(chat.conversation("work", "sibling")!.trust("chat.user.boss" as SenderRef, via)).toBe("owner");
});

test("an owner whose platform's check throws (its plugin's code) matches nobody, and the config still reads (review H2)", async () => {
  let broken = false;
  const { host, config, chat, opened, store } = fixture((id) => { if (broken) throw new Error("the check broke"); return /^[a-z]+$/.test(id); });
  host.discover();
  await host.prepare((await config.load()).plugins);
  host.parsed();
  await host.activateAll();
  const household = await config.load();
  const [room] = household.houses[0]!.channels;
  await chat.setHouses(household.houses);
  await waitFor(() => opened.get(`work/${channelKey(room!)}`)?.given !== undefined);
  const via = store.channelId("work", channelKey(room!));
  expect(chat.conversation("work", "sibling")!.trust("chat.user.boss" as SenderRef, via)).toBe("owner");
  broken = true;
  expect(chat.conversation("work", "sibling")!.trust("chat.user.boss" as SenderRef, via)).toBe("guest");
  expect((await config.load()).houses[0]!.people.owners).toEqual([{ platform: "chat", id: "boss" }]);
  expect(host.list().find((each) => each.id === "rooms")!.state).toBe("degraded");
});
