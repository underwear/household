import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "bun";

import type { PluginContext, PluginSocket } from "../../src/core/plugin";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { BundledPlugin } from "../../src/app/plugins";
import type { PluginRecords } from "../../src/infra/plugin-store";
import { pluginLines } from "../../src/cli/plugins";
import { tempDir, waitFor } from "../helpers";

/*
 * `ctx.net` as the plugin host gives it (P4.0a): each member with its grant only, the owner told the hosts, and
 * everything open (a response's body, a socket) closed when the plugin is turned off, every call after refused. The
 * rules themselves are test/app/plugin-net.test.ts's; here the named host goes to a local server through the override
 * (`origins`), with the production dialer.
 */

const NO_RECORDS: PluginRecords = { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} };
let server: Server<undefined>;
const seen = { aborted: 0, wsClosed: 0 };

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, bun) {
      const url = new URL(request.url);
      if (url.pathname === "/ws" && bun.upgrade(request)) return undefined;
      if (url.pathname === "/stream") {
        request.signal.addEventListener("abort", () => { seen.aborted++; });
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("first")); } }));
      }
      return Response.json({ host: request.headers.get("host") });
    },
    websocket: { message(ws, message) { ws.send(`echo:${String(message)}`); }, close() { seen.wsClosed++; } },
  });
});
afterAll(() => { void server.stop(true); });

const manifest = (id: string, household: Record<string, unknown>) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true,
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, ...household },
});

function setup(plugins: BundledPlugin[]) {
  const stateDir = tempDir();
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: plugins, records: NO_RECORDS,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text,
    reservedIds: () => [],
    coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)),
    loader: async () => { throw new Error("no local plugins here"); },
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 500 },
    outbound: {
      resolve: async () => { throw new Error("the override is on: nothing is resolved"); },
      origins: new Map([["api.example.org:443", { scheme: "http", address: "127.0.0.1", port: server.port! }]]),
    },
  });
  return { host, lines };
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return (error as Error).message; }
  throw new Error("it was not refused");
}

describe("ctx.net in the plugin host", () => {
  test("each member with its grant only; the owner reads the hosts", async () => {
    const contexts: Record<string, PluginContext> = {};
    const plugin = (id: string, household: Record<string, unknown>): BundledPlugin => ({ manifest: manifest(id, household), load: async () => ({ activate: (ctx: PluginContext) => { contexts[id] = ctx; return undefined; } }) });
    const { host } = setup([
      plugin("caller", { grants: ["outbound"], outbound: { hosts: ["api.example.org", "files.example.org:8443"] } }),
      plugin("ears", { grants: ["listen"] }),
      plugin("quiet", { grants: [] }),
    ]);
    host.discover();
    await host.prepare({ caller: { enabled: true }, ears: { enabled: true }, quiet: { enabled: true } });
    await host.activateAll();
    expect(Object.keys(contexts.caller!.net!).sort()).toEqual(["fetch", "socket"]);
    expect(Object.keys(contexts.ears!.net!)).toEqual(["listen"]);
    expect(contexts.quiet!.net).toBeUndefined();
    expect(host.list().find((each) => each.id === "ears")!.outbound).toBeUndefined();
    expect(host.list().find((each) => each.id === "caller")!.grants).toEqual([{ grant: "outbound", words: "connects from this computer to: api.example.org, files.example.org:8443" }]);
  });

  test("turned off: an open body and an open socket are closed, and every call after is refused", async () => {
    let ctx: PluginContext | undefined;
    const { host } = setup([{ manifest: manifest("caller", { grants: ["outbound"], outbound: { hosts: ["api.example.org"] } }), load: async () => ({ activate: (given: PluginContext) => { ctx = given; return undefined; } }) }]);
    host.discover();
    await host.prepare({ caller: { enabled: true } });
    await host.activateAll();
    const net = ctx!.net!;
    expect(await (await net.fetch!("https://api.example.org/echo")).json()).toEqual({ host: "api.example.org" });
    const body = (await net.fetch!("https://api.example.org/stream")).body!.getReader();
    await body.read();
    const reading = body.read();
    const socket: PluginSocket = await net.socket!("wss://api.example.org/ws");
    const replies: string[] = [];
    socket.onMessage((data) => replies.push(String(data)));
    socket.send("hi");
    await waitFor(() => replies.length === 1);
    expect(host.outboundLedger("caller")).toEqual({ dispatched: 3, refused: 0 });
    expect(await rejection(net.fetch!("https://elsewhere.example.org/"))).toBe("plugin Caller may not reach elsewhere.example.org: it is not among the hosts its manifest declares");

    await host.reconcile({});
    expect(await rejection(reading)).toBe("plugin Caller is turned off");
    await waitFor(() => seen.aborted > 0 && seen.wsClosed > 0);
    expect(() => socket.send("after")).toThrow("plugin Caller is turned off");
    expect(await rejection(net.fetch!("https://api.example.org/echo"))).toBe("plugin Caller is turned off");
    expect(await rejection(net.socket!("wss://api.example.org/ws"))).toBe("plugin Caller is turned off");
    expect(host.outboundLedger("caller")).toEqual({ dispatched: 3, refused: 1 });
    const view = host.list().find((each) => each.id === "caller")!;
    expect(view.outbound).toEqual({ dispatched: 3, refused: 1 });
    expect(pluginLines(view)).toContain("  connects outward since Household started: 3 requests sent, 1 refused");
  });
});
