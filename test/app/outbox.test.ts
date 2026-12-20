import { expect, test } from "bun:test";
import { outboxTool } from "../../src/app/outbox";
import { HouseholdError } from "../../src/core/errors";
import { HomeLocks } from "../../src/app/home-locks";
import { HomeAccess } from "../../src/app/homes";
import type { HomeVolume } from "../../src/core/names";

/** The caller's home by its name, as a handle that always admits (the daemon's binds it to the caller's incarnation). */
const byName = (caller: { house: string; pet: string }) => ({ run: <T>(work: (volume: HomeVolume) => Promise<T>) => work(`household.${caller.house}.${caller.pet}.home` as HomeVolume) });

const caller = { house: "home", pet: "worker" };
const log = { info() {}, error() {} };

test("send_file reads authenticated pet home and forwards native media and channel", async () => {
  const reads: unknown[] = [], sent: unknown[] = [];
  const tool = outboxTool({ async read(...args) { reads.push(args); return new Uint8Array([1, 2]); } },
    { async sendAttachment(...args) { sent.push(args); return { id: "m1", channel: "c2" }; } }, log, undefined, byName);
  expect(JSON.parse(await tool.call(caller, { path: "nested/voice.ogg", kind: "voice", caption: "Hello", channel: "c2" }))).toEqual({ id: "m1", channel: "c2" });
  expect(reads).toEqual([["household.home.worker.home", "nested/voice.ogg", 50 * 1024 * 1024]]);
  expect(sent).toEqual([["home", "worker", { kind: "voice", name: "voice.ogg", bytes: new Uint8Array([1, 2]), caption: "Hello" }, "c2", undefined]]);
});

test("invalid arguments and unreadable paths never send", async () => {
  let sends = 0;
  const tool = outboxTool({ async read() { throw new Error("unsafe path"); } },
    { async sendAttachment() { sends++; return { id: "m1", channel: "c1" }; } }, log, undefined, byName);
  for (const args of [{}, { path: "x", kind: "video" }, { path: "x", caption: "a".repeat(1025) }, { path: "x", channel: 5 }, { path: "../secret" }]) {
    await expect(tool.call(caller, args)).rejects.toThrow();
  }
  expect(sends).toBe(0);
});

test("a scout's send_file reads its own home, kept in its run's storage", async () => {
  const reads: unknown[] = [];
  const pets = { async read() { throw new Error("not a pet's home"); } };
  const runHome = { async read(...args: unknown[]) { reads.push(args); return new Uint8Array([7]); } };
  const tool = outboxTool(pets, { async sendAttachment() { return { id: "m9", channel: "c1" }; } }, log,
    (house, pet) => house === "home" && pet === "scout-1" ? { files: runHome, volume: "home" } : undefined, byName);
  await tool.call({ house: "home", pet: "scout-1" }, { path: "video.mp4" });
  expect(reads).toEqual([["home", "video.mp4", 50 * 1024 * 1024]]);
  await expect(tool.call(caller, { path: "x" })).rejects.toThrow("not a pet's home"); // a pet: its own home as before
});

test("send_file reads the home of the bot as its request came in: deleted (and another made under its name) meanwhile, nothing is read nor sent", async () => {
  let current = "second"; // the bot the request came in for ("first") was deleted and made again
  const reads: unknown[] = [];
  let sends = 0;
  const access = new HomeAccess(new HomeLocks(), () => current, async (_house, _pet, admitted) => { if (admitted !== current) throw new Error("bot not found: it was deleted since this was asked"); });
  const tool = outboxTool({ async read(...args) { reads.push(args); return new Uint8Array([1]); } }, { async sendAttachment() { sends++; return { id: "m1", channel: "c1" }; } }, log,
    undefined, (caller) => access.bound(caller.house, caller.pet, caller.incarnation));
  await expect(tool.call({ ...caller, incarnation: "first" }, { path: "report.pdf" })).rejects.toThrow("deleted");
  expect([reads, sends]).toEqual([[], 0]);
  current = "first";
});

test("a failed send says why in the owner's log: the bot's own words for an authored refusal, never another error's text", async () => {
  const lines: string[] = [];
  const said = { info() {}, error(text: string) { lines.push(text); } };
  const refusing = outboxTool({ async read() { throw new HouseholdError("no file report.pdf in your outbox"); } }, { async sendAttachment() { return { id: "m1", channel: "c1" }; } }, said, undefined, byName);
  await expect(refusing.call(caller, { path: "report.pdf" })).rejects.toThrow("no file report.pdf");
  const broken = outboxTool({ async read() { return new Uint8Array([1]); } }, { async sendAttachment() { throw new Error("socket at /Users/owner/private hung up"); } }, said, undefined, byName);
  await expect(broken.call(caller, { path: "report.pdf", kind: "photo" })).rejects.toThrow("hung up");
  expect(lines).toEqual([
    "bot home/worker: outgoing document failed: no file report.pdf in your outbox",
    "bot home/worker: outgoing photo failed: an internal error (its details are logged under the ref the bot was given)",
  ]);
});
