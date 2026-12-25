import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { daemonWatch } from "../../src/cli/telegram/setup-watch";
import type { Contact, FoundGroup } from "../../src/core/onboarding";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir, waitFor } from "../helpers";

const stops: (() => Promise<void>)[] = [];
/** Where the daemon's setup wait is, as `house onboard` finds it for a kind: its messenger plugin's setup. */
const PLUGIN_WATCH = async (_kind: string) => "/api/plugins/telegram/setup/watch";
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** A daemon whose setup wait answers `statuses` in turn (the last again); every call recorded. */
async function daemon(statuses: Record<string, unknown>[], deleteMs = 0) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock") } as Paths;
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      if (call.method === "POST") return { status: 201, body: { id: "w1", bot: "@new_bot", link: "https://t.me/new_bot" } };
      if (call.method === "GET") return { status: 200, body: statuses.length > 1 ? statuses.shift() : statuses[0] };
      if (deleteMs) await Bun.sleep(deleteMs); // a daemon slow to answer
      return { status: 200, body: {} };
    },
  });
  stops.push(control.stop);
  return { paths, calls };
}

test("house onboard's watch, with a daemon running, is the daemon's own setup wait: what it finds said as it comes, the wait ended after", async () => {
  const oleg = { id: "100200300", name: "Oleg" };
  const group = { id: "-1001234567890", title: "Home", problems: [] };
  const { paths, calls } = await daemon([{ status: "waiting", needsGroup: true }, { status: "waiting", needsGroup: true, contact: oleg }, { status: "ready", needsGroup: true, contact: oleg, group }]);
  const contacts: Contact[] = [], groups: FoundGroup[] = [];
  const end = await daemonWatch(paths, { path: PLUGIN_WATCH, everyMs: 5 })("4242:token", { group: true, signal: new AbortController().signal, onContact: (found) => contacts.push(found), onGroup: (found) => groups.push(found), house: "home", kind: "telegram-group" });
  expect(end).toBe("done");
  expect(contacts).toEqual([oleg]); // once, though asked again
  expect(groups).toEqual([group]);
  expect(calls[0]).toEqual({ method: "POST", path: "/api/plugins/telegram/setup/watch", body: { house: "home", kind: "telegram-group", token: "4242:token" } });
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/plugins/telegram/setup/watch/w1" });
});

test("a wait the daemon could not keep is the watch's failure; one the CLI stops looking at is ended", async () => {
  const failing = await daemon([{ status: "failed", needsGroup: false, error: "Household stopped watching the bot: another list of this bot's groups reads it now" }]);
  await expect(daemonWatch(failing.paths, { path: PLUGIN_WATCH, everyMs: 5 })("4242:token", { group: false, signal: new AbortController().signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" })).rejects.toThrow("another list of this bot's groups");
  expect(failing.calls.at(-1)!.method).toBe("DELETE");
  const waiting = await daemon([{ status: "waiting", needsGroup: false }]);
  const stop = new AbortController();
  const watching = daemonWatch(waiting.paths, { path: PLUGIN_WATCH, everyMs: 5 })("4242:token", { group: false, signal: stop.signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" });
  await Bun.sleep(30);
  stop.abort();
  expect(await watching).toBe("timeout");
  expect(waiting.calls.at(-1)).toEqual({ method: "DELETE", path: "/api/plugins/telegram/setup/watch/w1" });
});

/** Ctrl-C as the watch hears it, and the exits it asks for, recorded. */
function interrupts() {
  const handlers = new Set<() => void>();
  const exits: number[] = [];
  return { handlers, exits, press: () => { for (const run of [...handlers]) run(); }, on: (run: () => void) => void handlers.add(run), off: (run: () => void) => void handlers.delete(run), exit: (code: number) => void exits.push(code) };
}

test("Ctrl-C while the daemon waits for a bot ends the daemon's wait before the CLI exits, within a bound; the handler goes after", async () => {
  const { paths, calls } = await daemon([{ status: "waiting", needsGroup: false }]);
  const keys = interrupts();
  const watching = daemonWatch(paths, { path: PLUGIN_WATCH, everyMs: 5, interrupts: keys })("4242:token", { group: false, signal: new AbortController().signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" });
  await waitFor(() => keys.handlers.size === 1); // set once the daemon's wait is made: an answer over its socket
  keys.press();
  expect(await watching).toBe("timeout");
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/plugins/telegram/setup/watch/w1" });
  await Bun.sleep(5);
  expect(keys.exits).toEqual([130]); // after the DELETE was answered
  expect(keys.handlers.size).toBe(0);
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  // A daemon that does not answer the DELETE in time holds nobody up: the CLI exits after the bound.
  const slow = await daemon([{ status: "waiting", needsGroup: false }], 1000);
  const later = interrupts();
  const stuck = daemonWatch(slow.paths, { path: PLUGIN_WATCH, everyMs: 5, cleanupMs: 50, interrupts: later })("4242:token", { group: false, signal: new AbortController().signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" });
  await waitFor(() => later.handlers.size === 1);
  const at = Date.now();
  later.press();
  await stuck;
  await Bun.sleep(5);
  expect(later.exits).toEqual([130]);
  // Below the DELETE's second: an exit that waited for its answer could not come sooner.
  expect(Date.now() - at).toBeLessThan(1000);
  // A watch that ended by itself leaves no handler, and exits nothing.
  const done = await daemon([{ status: "ready", needsGroup: false, contact: { id: "1", name: "Oleg" } }]);
  const quiet = interrupts();
  expect(await daemonWatch(done.paths, { path: PLUGIN_WATCH, everyMs: 5, interrupts: quiet })("4242:token", { group: false, signal: new AbortController().signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" })).toBe("done");
  expect(quiet.handlers.size).toBe(0);
  expect(quiet.exits).toEqual([]);
});
