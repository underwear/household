import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { daemonWatch } from "../../src/cli/telegram/setup-watch";
import type { Contact, FoundGroup } from "../../src/core/onboarding";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** A daemon whose setup wait answers `statuses` in turn (the last again); every call recorded. */
async function daemon(statuses: Record<string, unknown>[]) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock") } as Paths;
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      if (call.method === "POST") return { status: 201, body: { id: "w1", bot: "@new_bot", link: "https://t.me/new_bot" } };
      if (call.method === "GET") return { status: 200, body: statuses.length > 1 ? statuses.shift() : statuses[0] };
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
  const end = await daemonWatch(paths, 5)("4242:token", { group: true, signal: new AbortController().signal, onContact: (found) => contacts.push(found), onGroup: (found) => groups.push(found), house: "home", kind: "telegram-group" });
  expect(end).toBe("done");
  expect(contacts).toEqual([oleg]); // once, though asked again
  expect(groups).toEqual([group]);
  expect(calls[0]).toEqual({ method: "POST", path: "/api/onboarding/telegram", body: { house: "home", kind: "telegram-group", token: "4242:token" } });
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/onboarding/telegram/w1" });
});

test("a wait the daemon could not keep is the watch's failure; one the CLI stops looking at is ended", async () => {
  const failing = await daemon([{ status: "failed", needsGroup: false, error: "Household stopped watching the bot: another list of this bot's groups reads it now" }]);
  await expect(daemonWatch(failing.paths, 5)("4242:token", { group: false, signal: new AbortController().signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" })).rejects.toThrow("another list of this bot's groups");
  expect(failing.calls.at(-1)!.method).toBe("DELETE");
  const waiting = await daemon([{ status: "waiting", needsGroup: false }]);
  const stop = new AbortController();
  const watching = daemonWatch(waiting.paths, 5)("4242:token", { group: false, signal: stop.signal, onContact: () => {}, onGroup: () => {}, house: "home", kind: "telegram-dm" });
  await Bun.sleep(30);
  stop.abort();
  expect(await watching).toBe("timeout");
  expect(waiting.calls.at(-1)).toEqual({ method: "DELETE", path: "/api/onboarding/telegram/w1" });
});
