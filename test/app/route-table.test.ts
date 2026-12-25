import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { knownAgents } from "../../src/app/agents";
import { channelChecks, messengerSetup } from "../../src/app/channel-fields";
import { Deletions } from "../../src/app/deletions";
import { knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { tabled } from "../../src/app/route-table";
import { WebAuth } from "../../src/app/web-auth";
import { webRoutes } from "../../src/app/web-routes";
import { ConfigStore } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

test("a method a route lacks, HEAD on a GET route too, is answered alike by the main API and every tabled router", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "household.yaml"), "houses: {}\n");
  const reached: string[] = [];
  // A tabled router (as the scout and connector ones are) mounted in front of the main API.
  const router = tabled([{ method: "GET", pattern: /^\/api\/things$/ }], async (request) => { reached.push(request.method); return Response.json([]); });
  const api = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config: new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []), agents: knownAgents(), channelKinds: knownChannelKinds(), platforms: knownPlatforms(),
    checks: channelChecks("http://127.0.0.1:1"), messengers: messengerSetup("http://127.0.0.1:1"), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0", events: new EventLog(join(dir, "events.jsonl"), () => {}), scoutRoutes: router,
  });
  const answer = async (method: string, path: string) => {
    const response = await api.local(new Request(`http://household${path}`, { method }));
    return { status: response.status, body: method === "HEAD" ? "" : await response.text() };
  };
  const main = await answer("HEAD", "/api/keys");
  expect(await answer("HEAD", "/api/things")).toEqual(main);
  expect(main.status).toBe(405);
  expect(await answer("DELETE", "/api/things")).toEqual(await answer("DELETE", "/api/me"));
  expect(reached).toEqual([]); // the router never saw them
  expect((await answer("GET", "/api/things")).status).toBe(200);
});

test("the web chat's router is mounted in front of the main API: its routes answered there, a wrong method a 405 like any other, an unknown workspace a 404", async () => {
  const { chatRoutes } = await import("../../src/app/chat-routes");
  const dir = tempDir();
  writeFileSync(join(dir, "household.yaml"), "houses: {}\n");
  const house = { name: "work", network: { kind: "allowlist" as const, allow: [] }, pets: [], people: { owners: [] }, channels: [] };
  const records = new SqliteStore(":memory:");
  const chat = {
    chatAgents: () => [], hostWrite: async () => ({ outcome: "dropped" as const }), hostPress: async () => undefined, hostLive: () => undefined, liveCard: () => undefined,
    trustOf: () => "guest" as const, builtinChannel: () => ({ key: "web:admin", id: "c1", name: "Web chat" }), homeIsBuiltin: () => false,
  };
  const api = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config: new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []), agents: knownAgents(), channelKinds: knownChannelKinds(), platforms: knownPlatforms(),
    checks: channelChecks("http://127.0.0.1:1"), messengers: messengerSetup("http://127.0.0.1:1"), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0", events: new EventLog(join(dir, "events.jsonl"), () => {}),
    chatRoutes: chatRoutes({ chat, records, stateKey: new Uint8Array(32), house: (name) => (name === "work" ? house : undefined), endedRuns: () => [], secrets: () => [] }),
  });
  const answer = async (method: string, path: string) => {
    const response = await api.local(new Request(`http://household${path}`, { method }));
    return { status: response.status, body: await response.text() };
  };
  expect(await answer("GET", "/api/houses/work/chat")).toEqual({ status: 200, body: '{"agents":[]}' });
  expect(await answer("DELETE", "/api/houses/work/chat")).toEqual(await answer("DELETE", "/api/me"));
  expect((await answer("GET", "/api/houses/nope/chat")).status).toBe(404);
  expect((await answer("GET", "/api/houses/work/pets/ghost/chat/messages")).status).toBe(404);
});

test("the chats a bot sees are one route of the table for the web form and the CLI: start, read, end; any other method a 405", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "household.yaml"), "houses: {}\n");
  const api = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config: new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []), agents: knownAgents(), channelKinds: knownChannelKinds(), platforms: knownPlatforms(),
    checks: channelChecks("http://127.0.0.1:1"), messengers: messengerSetup("http://127.0.0.1:1"), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0", events: new EventLog(join(dir, "events.jsonl"), () => {}),
  });
  const listed = api.routes.filter(({ pattern }) => pattern.source.includes("chat-watches")).map(({ method, pattern }) => `${method} ${pattern.source.replaceAll("\\/", "/")}`);
  expect(listed).toEqual(["POST ^/api/houses/([^/]+)/chat-watches$", "GET ^/api/houses/([^/]+)/chat-watches/([^/]+)$", "DELETE ^/api/houses/([^/]+)/chat-watches/([^/]+)$"]);
  const status = async (method: string, path: string) => (await api.local(new Request(`http://household${path}`, { method }))).status;
  expect(await status("GET", "/api/houses/work/chat-watches")).toBe(405);
  expect(await status("PUT", "/api/houses/work/chat-watches/x")).toBe(405);
  // Without the daemon's lists (a bare API), a list is nowhere to be found.
  expect(await status("GET", "/api/houses/work/chat-watches/x")).toBe(404);
});
