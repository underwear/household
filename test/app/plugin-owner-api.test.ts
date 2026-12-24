import { expect, test } from "bun:test";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { aliasedPath, pluginOwnerApi } from "../../src/app/plugin-routes";
import type { BundledPlugin } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import type { PluginLib, PluginRoute } from "../../src/core/plugin";
import { matchSegments, routePlace, routeSegments } from "../../src/core/plugin-route-paths";
import type { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

/*
 * The plugins' owner routes (p3-design.md §4, grant owner-api): only under each one's own place, dispatched to its code
 * as long as it is on, a bot's route only for a bot of the config, the sign-in's headers never handed on, a failure its own.
 */

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["owner-api"], ...household },
});
const bundled = (id: string, routes: (lib: PluginLib) => PluginRoute[] | unknown): BundledPlugin => ({ manifest: manifest(id), load: async () => ({ activate: (ctx: { lib: PluginLib }) => ({ routes: routes(ctx.lib) }) }) });

async function setup(plugins: BundledPlugin[], aliases: { from: string; to: string }[] = []) {
  const stateDir = tempDir();
  // The config as read now: one workspace with its bot.
  const config = { load: async () => ({ houses: [{ name: "work", pets: [{ name: "sibling" }] }] }) } as unknown as Pick<ConfigStore, "load">;
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: plugins, records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling" }] } as unknown as House],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
  });
  host.discover();
  const on = Object.fromEntries(plugins.map((each) => [(each.manifest as { household: { id: string } }).household.id, { enabled: true }]));
  await host.prepare(on);
  await host.activateAll();
  const api = pluginOwnerApi({ host, config, aliases });
  const call = async (method: string, path: string, init: RequestInit = {}) => {
    const answer = await api(new Request(`http://household${path}`, { method, ...init }));
    return answer ? { status: answer.status, body: await answer.text() } : undefined;
  };
  return { host, call, lines };
}

test("a route's path is under its plugin's own place, in plain segments and parameters; the host's own words stay the host's", () => {
  expect(routeSegments("notes", "/api/plugins/notes/items/:key")).toEqual([{ literal: "api" }, { literal: "plugins" }, { literal: "notes" }, { literal: "items" }, { param: "key" }]);
  expect(Array.isArray(routeSegments("notes", "/api/houses/:house/pets/:pet/plugins/notes/entries"))).toBe(true);
  for (const [path, problem] of [
    ["/api/houses/:house/features", "is under /api/plugins/notes/"],
    ["/api/plugins/other/items", "is under /api/plugins/notes/"],
    ["/api/plugins/notes", "goes on past its place"],
    ["/api/plugins/notes/../x", "goes on past its place"],
    ["/api/plugins/notes/settings", "may not start with settings"],
    ["/api/plugins/notes/enable", "may not start with enable"],
    ["/api/houses/:workspace/pets/:pet/plugins/notes/x", "is under"],
    ["/api/plugins/notes/:a/:a", "names a parameter twice"],
    ["api/plugins/notes/x", "starts with /api/"],
  ] as const) expect([path, routeSegments("notes", path)]).toEqual([path, expect.stringContaining(problem)]);
  const segments = routeSegments("notes", "/api/houses/:house/pets/:pet/plugins/notes/entries/:key") as Exclude<ReturnType<typeof routeSegments>, string>;
  expect(matchSegments(segments, "/api/houses/work/pets/sibling/plugins/notes/entries/a%20b")).toEqual({ house: "work", pet: "sibling", key: "a b" });
  expect(matchSegments(segments, "/api/houses/work/pets/sibling/plugins/notes/entries/a%2Fb")).toBeUndefined(); // no / smuggled into a parameter
  expect(matchSegments(segments, "/api/houses/work/pets/sibling/plugins/notes/entries/%E0%A4")).toBeUndefined();
  expect(routePlace("/api/plugins/notes/x")).toEqual({ id: "notes" });
  expect(routePlace("/api/houses/work/pets/sibling/plugins/notes/x")).toEqual({ id: "notes", house: "work", pet: "sibling" });
  expect([routePlace("/api/plugins/notes"), routePlace("/api/plugins/notes/"), routePlace("/api/houses/work/features")]).toEqual([undefined, undefined, undefined]);
});

test("a plugin's routes answer as its code while it is on: its parameters, a copy of the request without the sign-in's headers; off, 409", async () => {
  const seen: { cookie?: string | null; auth?: string | null; body?: unknown } = {};
  const { host, call } = await setup([bundled("notes", () => [
    { method: "GET", path: "/api/plugins/notes/items/:key", handle: async (_request: Request, params: Record<string, string>) => Response.json({ key: params.key }) },
    { method: "POST", path: "/api/houses/:house/pets/:pet/plugins/notes/entries", handle: async (request: Request, params: Record<string, string>) => {
      seen.cookie = request.headers.get("cookie"); seen.auth = request.headers.get("authorization"); seen.body = await request.json();
      return Response.json({ ...params, ok: true }, { status: 201 });
    } },
  ])]);
  expect(await call("GET", "/api/plugins/notes/items/a%20b")).toEqual({ status: 200, body: '{"key":"a b"}' });
  expect(await call("POST", "/api/houses/work/pets/sibling/plugins/notes/entries", { headers: { cookie: "household-session=secret", authorization: "Bearer x", "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) }))
    .toEqual({ status: 201, body: '{"house":"work","pet":"sibling","ok":true}' });
  expect(seen).toEqual({ cookie: null, auth: null, body: { text: "hi" } });
  expect((await call("POST", "/api/houses/work/pets/ghost/plugins/notes/entries", { body: "{}" }))).toEqual({ status: 404, body: '{"error":"workspace \'work\' has no bot \'ghost\'"}' });
  expect((await call("POST", "/api/houses/home/pets/sibling/plugins/notes/entries", { body: "{}" }))!.status).toBe(404);
  expect(await call("GET", "/api/plugins/notes/nothing")).toEqual({ status: 404, body: '{"error":"not found"}' });
  expect(await call("DELETE", "/api/plugins/notes/items/a")).toEqual({ status: 405, body: '{"error":"method not allowed"}' });
  expect(await call("GET", "/api/plugins/unknown/items/a")).toBeUndefined(); // no such plugin: the API's 404
  expect(await call("GET", "/api/houses/work/features")).toBeUndefined();
  await host.reconcile({ notes: { enabled: false } });
  expect(await call("GET", "/api/plugins/notes/items/a")).toEqual({ status: 409, body: JSON.stringify({ error: "plugin Notes is off: turn it on first (Settings → Plugins, or `house plugin enable notes`)" }) });
  // Failed (here: an error nothing handled came from it), it says so, and where to look.
  await host.reconcile({ notes: { enabled: true } });
  await host.strayError("notes", "abcd1234");
  expect(await call("GET", "/api/plugins/notes/items/a")).toEqual({ status: 409, body: JSON.stringify({ error: "plugin Notes failed: `house plugin ls` says why" }) });
});

test("a route that throws is its own plugin's: 500 with a ref (its words to the log), a lib.userError its refusal; other plugins answer", async () => {
  const { host, call, lines } = await setup([
    bundled("broken", (lib) => [
      { method: "GET", path: "/api/plugins/broken/boom", handle: async () => { throw new Error("ENOENT /Users/someone/secret"); } },
      { method: "GET", path: "/api/plugins/broken/refuse", handle: async () => { throw lib.userError("that note is locked", 423); } },
      { method: "GET", path: "/api/plugins/broken/nothing", handle: async () => "not a response" },
    ]),
    bundled("fine", () => [{ method: "GET", path: "/api/plugins/fine/ok", handle: async () => new Response("ok") }]),
  ]);
  const boom = await call("GET", "/api/plugins/broken/boom");
  expect(boom!.status).toBe(500);
  expect(JSON.parse(boom!.body).error).toMatch(/^plugin Broken: its route GET \/api\/plugins\/broken\/boom failed \(ref [0-9a-f]{8}\)$/);
  expect(lines.some((line) => line.includes("ENOENT /Users/someone/secret"))).toBe(true);
  expect(await call("GET", "/api/plugins/broken/refuse")).toEqual({ status: 423, body: '{"error":"that note is locked"}' });
  expect(await call("GET", "/api/plugins/broken/nothing")).toEqual({ status: 500, body: '{"error":"plugin Broken: its route gave no answer"}' });
  expect(await call("GET", "/api/plugins/fine/ok")).toEqual({ status: 200, body: "ok" });
  expect(host.list().find((each) => each.id === "fine")!.state).toBe("active");
});

test("routes outside its place, or two of the same, fail the plugin at its activation", async () => {
  const { host } = await setup([
    bundled("squat", () => [{ method: "GET", path: "/api/houses/:house/features", handle: async () => new Response("x") }]),
    bundled("twice", () => [{ method: "GET", path: "/api/plugins/twice/:a", handle: async () => new Response("x") }, { method: "GET", path: "/api/plugins/twice/:b", handle: async () => new Response("y") }]),
    bundled("hosty", () => [{ method: "PUT", path: "/api/plugins/hosty/settings", handle: async () => new Response("x") }]),
  ]);
  const reason = (id: string) => host.list().find((each) => each.id === id)!.reason;
  expect(reason("squat")).toBe("its route GET /api/houses/:house/features: a route's path is under /api/plugins/squat/, or under plugins/squat/ of a bot's own API path");
  expect(reason("twice")).toBe("it has two routes GET /api/plugins/twice/:b");
  expect(reason("hosty")).toBe("its route PUT /api/plugins/hosty/settings: a route's path may not start with settings (Household's own)");
});

test("off or failed, a plugin that keeps data says it is kept, in its manifest's words (`data.keeps`), else as its data", async () => {
  const keeping = (id: string, data: Record<string, unknown>): BundledPlugin => ({
    manifest: { ...manifest(id, { grants: ["owner-api", "storage"], data }) },
    load: async () => ({ activate: () => ({ routes: [{ method: "GET", path: `/api/plugins/${id}/items`, handle: async () => Response.json([]) }] }) }),
  });
  const { host, call } = await setup([keeping("diary", { tables: ["p_diary__pages"], keeps: "the bots' diaries" }), keeping("notes", { tables: ["p_notes__items"] })]);
  await host.reconcile({ diary: { enabled: false }, notes: { enabled: false } });
  expect(await call("GET", "/api/plugins/diary/items")).toEqual({ status: 409, body: JSON.stringify({ error: "plugin Diary is off: the bots' diaries is kept; turn it on first (Settings → Plugins, or `house plugin enable diary`)" }) });
  expect(await call("GET", "/api/plugins/notes/items")).toEqual({ status: 409, body: JSON.stringify({ error: "plugin Notes is off: its data is kept; turn it on first (Settings → Plugins, or `house plugin enable notes`)" }) });
  await host.reconcile({ diary: { enabled: true }, notes: { enabled: false } });
  await host.strayError("diary", "abcd1234");
  expect(await call("GET", "/api/plugins/diary/items")).toEqual({ status: 409, body: JSON.stringify({ error: "plugin Diary failed: the bots' diaries is kept; `house plugin ls` says why" }) });
});

test("a legacy bot path (memory's /memory) stands for the plugin's only as a whole segment, the rest of the path kept", () => {
  const aliases = [{ from: "memory", to: "plugins/memory/entries" }];
  const at = "/api/houses/work/pets/sibling";
  expect(aliasedPath(`${at}/memory`, aliases)).toBe(`${at}/plugins/memory/entries`);
  expect(aliasedPath(`${at}/memory/k/history`, aliases)).toBe(`${at}/plugins/memory/entries/k/history`);
  for (const other of [`${at}/memoryx`, `${at}/memory-export`, `${at}/memoryx/k`, `${at}/instructions`, "/api/houses/work/memory", `${at}/plugins/memory/entries`, "/api/memory"]) {
    expect(aliasedPath(other, aliases)).toBe(other);
  }
});

test("through the owner's API, a legacy path keeps its query; one that only starts like it is not the plugin's", async () => {
  const seen: string[] = [];
  const { call } = await setup([bundled("notes", () => [
    { method: "GET", path: "/api/houses/:house/pets/:pet/plugins/notes/entries", handle: async (request: Request) => { const url = new URL(request.url); seen.push(url.pathname + url.search); return Response.json({ entries: [] }); } },
  ])], [{ from: "notes", to: "plugins/notes/entries" }]);
  expect((await call("GET", "/api/houses/work/pets/sibling/notes?query=deploy&deleted=true"))!.status).toBe(200);
  expect(seen).toEqual(["/api/houses/work/pets/sibling/plugins/notes/entries?query=deploy&deleted=true"]);
  expect(await call("GET", "/api/houses/work/pets/sibling/notes-export")).toBeUndefined(); // the API's, not the plugin's
  expect(await call("GET", "/api/houses/work/pets/sibling/notesx")).toBeUndefined();
});
