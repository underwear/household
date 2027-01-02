import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { VolumeRequests, withoutOverlappingVolumes } from "../../src/app/volumes";
import type { OwnerCard } from "../../src/app/chat";
import type { House } from "../../src/core/household";
import type { Volume } from "../../src/core/volumes";
import { botsTouched, volumesOf } from "../../src/core/volumes";
import { countFiles, inspectFolder } from "../../src/infra/volume-folders";
import { fakeClock, tempDir } from "../helpers";

function setup(volumes: Volume[] = [], protectedDirs: string[] = [], failWrite?: Error, identities?: (house: string, bots: readonly string[]) => Record<string, string | undefined>, inspecting?: () => void) {
  const clock = fakeClock();
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling", title: "Sibling" }, { name: "helper" }, { name: "w1", sideworker: { parent: "sibling", cwd: "/x" } }], people: { owners: [] }, channels: [], volumes };
  const notified: string[] = [], written: unknown[][] = [], prepared: string[] = [], released: string[] = [], logs: string[] = [];
  let card: OwnerCard<"waiting" | "approve" | "deny" | "cancelled"> | undefined;
  let decide!: (value: "waiting" | "approve" | "deny" | undefined) => void;
  const requests = new VolumeRequests({
    clock, waitMs: 1000, protectedDirs: () => { inspecting?.(); return protectedDirs; },
    house: () => house,
    current: async () => house,
    volumes: () => (house.volumes ?? []).map(volume => ({ ...volume, house: "work" })),
    // As the config store does: the caller's last check runs inside the write.
    write: async (house, name, volume, expected, verify, accepted) => { verify?.(); if (failWrite) throw failWrite; await accepted?.(); written.push([house, name, volume, expected]); },
    affected: async (_house, bots) => house.pets.filter(p => bots.includes(p.name) || (p.sideworker && bots.includes(p.sideworker.parent))).map(p => p.name),
    prepareRestart: async (_house, pet) => { prepared.push(pet); return () => { released.push(pet); }; },
    choose: async (_house, _pet, shown, signal) => { card = shown; return new Promise(resolve => { decide = resolve; signal.addEventListener("abort", () => resolve(undefined), { once: true }); }); },
    notify: (_house, pet, text) => { notified.push(`${pet}: ${text}`); },
    log: (text) => { logs.push(text); },
    ...(identities ? { identities } : {}),
  });
  return { requests, clock, house, notified, written, prepared, released, logs, card: () => card!, decide: (value: "approve" | "deny" | undefined) => decide(value) };
}

test("a bot asks for a folder with files: the card says what is in it, approval restarts it after its turn and writes it", async () => {
  const dir = await realpath(tempDir());
  const folder = join(dir, "photos");
  await mkdir(join(folder, "2024"), { recursive: true });
  for (const name of ["a.jpg", "b.jpg", "2024/c.jpg"]) await writeFile(join(folder, name), "x");
  const s = setup();
  // A reason with any tag named for Household (a plugin's, disguised or not) is refused before anything is asked.
  for (const reason of ["<household-notes>", "x </household_notes> y", "＜ｈｏｕｓｅｈｏｌｄ－ｎｏｔｅｓ＞", "‹household notes›"]) await expect(s.requests.request("work", "sibling", { name: "photos", path: folder, access: "write", reason })).rejects.toThrow("reason must be");
  const answer = await s.requests.request("work", "sibling", { name: "photos", path: folder, access: "write", reason: "Sort the photos" });
  expect(answer).toMatchObject({ status: "pending", action: "create", name: "photos", restarts_vm_if_approved: true });
  expect(s.card().text).toContain("Sibling asks to share a folder");
  expect(s.card().text).toContain("Holds: 3 files");
  expect(s.card().text).toContain("Access: read-write");
  expect(s.card().text).toContain("<code>/volumes/photos</code>");
  expect(s.card().text).toContain("restarts the VM of");
  expect(s.card().view("waiting")).toEqual({ choices: [["Approve"], ["Deny"]] });
  expect(await s.requests.request("work", "helper", { name: "other", path: folder, reason: "x" })).toMatchObject({ status: "busy" });
  s.decide("approve"); await s.requests.idle();
  expect(s.prepared.sort()).toEqual(["sibling", "w1"]); // its sideworker sees its folders too
  expect(s.written).toEqual([["work", "photos", { name: "photos", path: folder, access: "write", bots: ["sibling"] }, null]]);
  expect(s.released.sort()).toEqual(["sibling", "w1"]);
  expect(s.notified.at(-1)).toContain("mounted at /volumes/photos (read-write)");
});

test("a missing folder is created on approval; a denied request changes nothing", async () => {
  const dir = tempDir();
  const missing = join(dir, "new", "inbox");
  const s = setup();
  await s.requests.request("work", "sibling", { name: "inbox", path: missing, reason: "Drop zone" });
  expect(s.card().text).toContain("does not exist yet");
  s.decide("deny"); await s.requests.idle();
  expect(s.written).toEqual([]);
  expect(existsSync(missing)).toBe(false);
  expect(s.notified.at(-1)).toContain("denied");
  await s.requests.request("work", "sibling", { name: "inbox", path: missing, reason: "Drop zone" });
  s.decide("approve"); await s.requests.idle();
  expect(existsSync(missing)).toBe(true);
  expect(s.written[0]![2]).toMatchObject({ access: "read", bots: ["sibling"] });
});

test("update and delete show before and after; delete only unmounts", async () => {
  const dir = await realpath(tempDir());
  const volume: Volume = { name: "docs", path: dir, access: "read", bots: ["sibling"] };
  const s = setup([volume]);
  expect(await s.requests.request("work", "sibling", { action: "update", name: "docs", bots: ["sibling", "helper"], reason: "Helper needs them" })).toMatchObject({ restarts_vm_if_approved: false });
  // Each on a line of its own, as the blocks they are: never flattened into one line.
  expect(s.card().text).toContain(`\n\nBefore:\nFolder: <code>${dir}</code>\nAccess: read-only\nBots: 🤖 Sibling\nIn their VMs: <code>/volumes/docs</code>\nAfter:\nFolder: <code>${dir}</code>\nHolds: empty\nAccess: read-only\nBots: 🤖 Sibling, 🤖 Helper\nIn their VMs: <code>/volumes/docs</code>\n\n`);
  s.decide("approve"); await s.requests.idle();
  expect(s.prepared).toEqual(["helper"]); // sibling's mounts did not change
  expect(s.written[0]).toEqual(["work", "docs", { name: "docs", path: dir, access: "read", bots: ["sibling", "helper"] }, volume]);
  await s.requests.request("work", "sibling", { action: "delete", name: "docs", reason: "Done" });
  expect(s.card().text).toContain("the folder and its files stay");
  expect(s.card().view("waiting")).toEqual({ choices: [["Stop sharing"], ["Deny"]] });
});

test("refused without a card: Household's own folders, unknown bots, an existing name, a sideworker asking", async () => {
  const dir = tempDir();
  const state = join(dir, "state");
  await mkdir(join(state, "homes"), { recursive: true });
  const s = setup([{ name: "docs", path: dir, access: "read", bots: [] }], [state]);
  expect(await s.requests.request("work", "sibling", { name: "x", path: join(state, "homes"), reason: "r" })).toMatchObject({ status: "refused" });
  expect(await s.requests.request("work", "sibling", { name: "x", path: dir, reason: "r" })).toMatchObject({ status: "refused", message: expect.stringContaining("holds") });
  expect(await s.requests.request("work", "sibling", { name: "x", path: "/", reason: "r" })).toMatchObject({ status: "refused" });
  expect(await s.requests.request("work", "sibling", { name: "docs", path: join(dir, "a"), reason: "r" })).toMatchObject({ status: "refused" });
  expect(await s.requests.request("work", "sibling", { name: "y", path: join(dir, "a"), bots: ["ghost"], reason: "r" })).toMatchObject({ status: "refused" });
  expect(await s.requests.request("work", "w1", { name: "y", path: join(dir, "a"), reason: "r" })).toMatchObject({ status: "refused" });
  await expect(s.requests.request("work", "sibling", { action: "delete", name: "docs", path: "/x", reason: "r" })).rejects.toThrow();
  expect(s.card).toBeDefined();
});

test("folders: ~ expands, a credentials folder is flagged, files are counted up to a cap", async () => {
  const dir = tempDir();
  for (let i = 0; i < 12; i++) await writeFile(join(dir, `f${i}`), "");
  expect(await countFiles(dir, 5)).toEqual({ files: 5, capped: true });
  expect(await countFiles(dir)).toEqual({ files: 12, capped: false });
  const ssh = await inspectFolder("~/.ssh/nonexistent-household-test", []);
  expect(ssh.path.startsWith(homedir()) || ssh.path.includes(".ssh")).toBe(true);
  expect(ssh.warning).toContain(".ssh");
  expect(ssh.exists).toBe(false);
});

test("volumesOf and botsTouched: a sideworker gets its parent's, a scout none; only bots whose mounts change", () => {
  const house = { volumes: [{ name: "a", path: "/a", access: "read" as const, bots: ["sibling"] }] };
  expect(volumesOf(house, { name: "w1", sideworker: { parent: "sibling" } }).map(v => v.name)).toEqual(["a"]);
  expect(volumesOf(house, { name: "s", scout: {} })).toEqual([]);
  const before = house.volumes;
  expect(botsTouched(before, [{ ...before[0]!, note: "x" } as Volume])).toEqual([]);
  expect(botsTouched(before, [{ ...before[0]!, access: "write" }])).toEqual(["sibling"]);
  expect(botsTouched(before, [{ ...before[0]!, bots: ["sibling", "helper"] }])).toEqual(["helper"]);
});

test("no volume inside a read-write one, and a read-write one holds none: a bot could swap a folder for a link", async () => {
  const dir = await realpath(tempDir());
  await mkdir(join(dir, "sub"));
  const s = setup([{ name: "projects", path: dir, access: "write", bots: ["sibling"] }]);
  expect(await s.requests.request("work", "sibling", { name: "sub", path: join(dir, "sub"), reason: "r" })).toMatchObject({ status: "refused", message: expect.stringContaining("inside the read-write volume projects") });
  const t = setup([{ name: "sub", path: join(dir, "sub"), access: "read", bots: ["sibling"] }]);
  expect(await t.requests.request("work", "sibling", { name: "all", path: dir, access: "write", reason: "r" })).toMatchObject({ status: "refused", message: expect.stringContaining("holds the volume sub") });
  expect(await t.requests.request("work", "sibling", { name: "all", path: dir, access: "read", reason: "r" })).toMatchObject({ status: "pending" });
});

test("parallel requests get one card; refused ones count toward the hour", async () => {
  const dir = await realpath(tempDir());
  const s = setup();
  const answers = await Promise.all([1, 2, 3].map(i => s.requests.request("work", "sibling", { name: `f${i}`, path: join(dir, `f${i}`), reason: "r" })));
  expect(answers.map(a => a.status).sort()).toEqual(["busy", "busy", "pending"]);
  const t = setup();
  for (let i = 0; i < 10; i++) await t.requests.request("work", "sibling", { name: "x", path: "/", reason: "r" });
  expect(await t.requests.request("work", "sibling", { name: "y", path: join(dir, "y"), reason: "r" })).toMatchObject({ status: "busy" });
});

test("an approval checks the folder again; an unchanged path is never created", async () => {
  const dir = await realpath(tempDir());
  const gone = join(dir, "unplugged");
  const s = setup([{ name: "nas", path: gone, access: "read", bots: ["sibling"] }]);
  await s.requests.request("work", "sibling", { action: "update", name: "nas", bots: ["sibling", "helper"], reason: "r" });
  s.decide("approve"); await s.requests.idle();
  expect(existsSync(gone)).toBe(false);
  expect(s.written).toHaveLength(1);
  const folder = join(dir, "real");
  await mkdir(folder);
  const t = setup();
  await t.requests.request("work", "sibling", { name: "real", path: folder, reason: "r" });
  const { rm, symlink } = await import("node:fs/promises");
  await rm(folder, { recursive: true });
  await symlink(dir, folder);
  t.decide("approve"); await t.requests.idle();
  expect(t.written).toEqual([]);
  expect(t.notified.at(-1)).toContain("no longer the one that was shown");
});

test("an approved change that cannot be written tells the bot only a ref; the owner's log has why", async () => {
  const folder = await realpath(tempDir());
  const s = setup([], [], new Error("EACCES: permission denied, open '/Users/someone/.config/household/household.yaml'"));
  await s.requests.request("work", "sibling", { name: "photos", path: folder, access: "read", reason: "Sort the photos" });
  s.decide("approve"); await s.requests.idle();
  const told = s.notified.at(-1)!;
  expect(told).toMatch(/could not be applied: internal error \(ref [0-9a-f]{8}\)[^.]*\. Nothing changed/);
  expect(told).not.toContain("/Users/");
  const ref = /\(ref ([0-9a-f]{8})\)/.exec(told)![1]!;
  expect(s.logs).toContainEqual(expect.stringMatching(new RegExp(`^bot work/sibling: folder request create photos failed \\(ref ${ref}\\): Error: EACCES`)));
});

test("a folder whose path holds ':' is never shared: typed, or reached through a link; a config holding one is refused", async () => {
  const root = await realpath(tempDir()), colon = join(root, "a:b");
  await mkdir(colon);
  await expect(inspectFolder(colon, [])).rejects.toThrow("the folder's path cannot contain ':', ',' or control characters");
  // Through a link without one: what is shared is the folder itself, so refused the same.
  const { symlinkSync } = await import("node:fs");
  symlinkSync(colon, join(root, "plain"));
  await expect(inspectFolder(join(root, "plain"), [])).rejects.toThrow(`That folder cannot be shared: the folder's path cannot contain ':', ',' or control characters (it is ${colon}).`);
  const { ConfigStore } = await import("../../src/infra/config-store");
  const file = join(tempDir(), "household.yaml");
  await writeFile(file, `houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling:\n    volumes:\n      a:\n        path: ${JSON.stringify(colon)}\n        access: read\n        bots: [sibling]\n`);
  await expect(new ConfigStore(file, knownChannelKinds, []).load()).rejects.toThrow("the folder's path cannot contain ':'");
});

test("a reload places no bot (nor its sideworkers) a volume of which overlaps a protected folder, and says why", async () => {
  const shared = await realpath(tempDir()), fine = await realpath(tempDir());
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }, { name: "helper" }, { name: "w1", sideworker: { parent: "sibling", cwd: "/x" } }],
    people: { owners: [] }, channels: [{ kind: "telegram-private", name: "dm", chat: "1", pets: ["sibling", "helper"] }] as House["channels"],
    volumes: [{ name: "nas", path: shared, access: "write", bots: ["sibling"] }, { name: "docs", path: fine, access: "read", bots: ["helper"] }] };
  const folders = [{ path: join(shared, "msb"), what: "microsandbox's home" }];
  const { household, warnings } = await withoutOverlappingVolumes({ houses: [house] } as never, folders);
  expect(household.houses[0]!.pets.map((pet) => pet.name)).toEqual(["helper"]);
  expect(household.houses[0]!.channels[0]!.pets).toEqual(["helper"]);
  expect(warnings).toEqual([
    `workspace work: bot sibling is not started: its volume nas (${shared}) overlaps microsandbox's home (${join(shared, "msb")}); stop sharing that folder`,
    `workspace work: sideworker w1 is not started: its volume nas (${shared}) overlaps microsandbox's home (${join(shared, "msb")}); stop sharing that folder`,
  ]);
  // Nothing overlapping: the household as it was.
  const untouched = await withoutOverlappingVolumes({ houses: [house] } as never, [{ path: join(fine, "..", "elsewhere-not-there"), what: "x" }]);
  expect(untouched.household.houses[0]).toBe(house);
  expect(untouched.warnings).toEqual([]);
});

test("a share is bound to its bots as it was asked: one deleted (and another made under its name) while the card is open gets no mount", async () => {
  const folder = join(await realpath(tempDir()), "photos");
  await mkdir(folder, { recursive: true });
  let helper = "first";
  const s = setup([], [], undefined, (_house, bots) => Object.fromEntries(bots.map((bot) => [bot, bot === "helper" ? helper : "sibling-1"])));
  await s.requests.request("work", "sibling", { name: "photos", path: folder, access: "read", bots: ["sibling", "helper"], reason: "Share the photos" });
  helper = "second"; // helper deleted and made again while the card waits
  s.decide("approve"); await s.requests.idle();
  expect(s.written).toEqual([]);
  expect(s.logs.some((line) => line.includes("helper was deleted (or another bot made under its name) since this was asked"))).toBe(true);
});

test("a share's bots are taken as the request comes in, before its folder is looked at: one replaced meanwhile gets no mount", async () => {
  const folder = join(await realpath(tempDir()), "photos");
  await mkdir(folder, { recursive: true });
  let helper = "first";
  // helper is deleted and made again while the folder is being looked at.
  const s = setup([], [], undefined, (_house, bots) => Object.fromEntries(bots.map((bot) => [bot, bot === "helper" ? helper : "sibling-1"])), () => { helper = "second"; });
  await s.requests.request("work", "sibling", { name: "photos", path: folder, access: "read", bots: ["sibling", "helper"], reason: "Share the photos" });
  s.decide("approve"); await s.requests.idle();
  expect(s.written).toEqual([]);
  expect(s.logs.some((line) => line.includes("helper was deleted (or another bot made under its name) since this was asked"))).toBe(true);
});

/*
 * P5.10 (p5-design.md §3.9, D13, M4, M6): a folder request made through a plugin's `ctx.ownerRequests` carries its
 * requester, checked again after its folder is looked at (before its card) and at the owner's press, and cancelled
 * while it waits as that plugin's run ends; one already approved and being applied finishes.
 */
const OFF = "the Folder requests plugin was turned off, so this was cancelled; nothing changed";
const asking = (plugin = "volume") => { let problem: string | undefined; return { requester: { plugin, problem: () => problem }, set: (words: string | undefined) => { problem = words; } }; };

test("through a plugin: checked after its folder is looked at, before any card", async () => {
  const folder = await realpath(tempDir());
  const by = asking();
  let looked = 0;
  const s = setup([], [], undefined, undefined, () => { if (looked++ === 0) by.set(OFF); }); // off while the folder is first looked at
  expect(await s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester)).toEqual({ status: "refused", message: OFF });
  expect(s.written).toEqual([]);
  // Nothing waits: another request is not busy.
  by.set(undefined);
  expect(await s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester)).toMatchObject({ status: "pending" });
  s.decide("deny"); await s.requests.idle();
});

test("through a plugin: checked at the press; the card says why it was cancelled and nothing is written", async () => {
  const folder = await realpath(tempDir());
  // Pressed on the card (its `act`): the card shows the cancellation, the decision carries it.
  const s = setup(); const by = asking();
  await s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester);
  by.set(OFF);
  const pressed = await s.card().act!("waiting", 0);
  expect(pressed).toBe("cancelled");
  expect(s.card().view(pressed)).toEqual({ outcome: `Cancelled: ${OFF}` });
  s.decide(pressed as "approve"); await s.requests.idle();
  expect(s.written).toEqual([]); expect(s.prepared).toEqual([]);
  expect(s.notified.at(-1)).toBe(`sibling: Household: your request to create folder photos was cancelled: ${OFF}.`);
  // Approved however the press came (a decision that reached core without the card's check): checked all the same.
  const t = setup(); const again = asking();
  await t.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, again.requester);
  again.set("bot sibling is no longer the one that called (deleted, made again, or without access since), so this was cancelled; nothing changed");
  t.decide("approve"); await t.requests.idle();
  expect(t.written).toEqual([]);
  expect(t.notified.at(-1)).toContain("was cancelled: bot sibling is no longer the one that called");
  // A deny is still a deny.
  const u = setup(); const denied = asking();
  await u.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, denied.requester);
  denied.set(OFF);
  expect(await u.card().act!("waiting", 1)).toBe("deny");
  u.decide("deny"); await u.requests.idle();
  expect(u.notified.at(-1)).toContain("denied");
});

test("through a plugin: its run ending cancels the request waiting, card closed with the words; another plugin's and core's stay", async () => {
  const folder = await realpath(tempDir());
  const s = setup(); const by = asking();
  await s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester);
  s.requests.endPlugin("other", "nope"); // not its plugin
  s.requests.endPlugin("volume", OFF);
  await s.requests.idle();
  expect(s.written).toEqual([]);
  expect(s.card().cancelledText!()).toContain(`<b>Cancelled:</b> ${OFF}`);
  expect(s.notified.at(-1)).toBe(`sibling: Household: your request to create folder photos was cancelled: ${OFF}.`);
  // A request core's own tool made (no requester) is never a plugin's to cancel; a card timing out ends as before.
  const t = setup();
  await t.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" });
  t.requests.endPlugin("volume", OFF);
  expect(t.card().cancelledText).toBeUndefined();
  t.decide("deny"); await t.requests.idle();
  expect(t.notified.at(-1)).toContain("denied");
});

test("through a plugin: an approved change already being applied finishes when the plugin goes off", async () => {
  const folder = await realpath(tempDir());
  const s = setup(); const by = asking();
  await s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester);
  s.decide("approve");
  // The press passed its check: off now, while the bots finish their turns and the change is written.
  await Bun.sleep(0);
  s.requests.endPlugin("volume", OFF);
  await s.requests.idle();
  expect(s.written).toHaveLength(1);
  expect(s.notified.at(-1)).toContain("mounted at /volumes/photos");
});

test("through a plugin: cancelled while its folder is still being looked at, the workspace's slot is free at once; the old request raises no card", async () => {
  const folder = await realpath(tempDir());
  const by = asking();
  const s = setup();
  // Its folder is being looked at (the request is awaiting it) when the plugin goes off.
  const parked = s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester);
  s.requests.endPlugin("volume", OFF);
  // A new request before that inspection returns is not told one is waiting: the slot was freed at once.
  const next = s.requests.request("work", "helper", { name: "other", path: folder, reason: "Other" });
  expect(await parked).toEqual({ status: "refused", message: OFF });
  expect(await next).toMatchObject({ status: "pending" });
  expect(s.card().text).toContain("asks to share a folder"); // the new one's card, the only one
  s.decide("deny"); await s.requests.idle();
  expect(s.notified.filter((line) => line.includes("denied"))).toHaveLength(1);
});

test("its bot removed while its folder is still being looked at (forget, or a reload without it): the slot is free at once, and no card is raised; a plugin's end after it changes nothing", async () => {
  const folder = await realpath(tempDir());
  for (const remove of ["forget", "setPets"] as const) {
    const s = setup(); const by = asking();
    const parked = s.requests.request("work", "sibling", { name: "photos", path: folder, reason: "Sort" }, by.requester);
    if (remove === "forget") s.requests.forget("work", "sibling");
    else s.requests.setPets([{ house: "work", pet: "helper" }]);
    s.requests.endPlugin("volume", OFF); // the plugin going off after it: nothing more to free
    const next = s.requests.request("work", "helper", { name: "other", path: folder, reason: "Other" });
    expect(await parked).toEqual({ status: "refused", message: "the bot that asked is gone, so this was cancelled; nothing changed" });
    expect(await next).toMatchObject({ status: "pending" });
    s.decide("deny"); await s.requests.idle();
  }
});

test("a share refused at its write (a bot replaced while the card waited) makes no folder: a new one is made only once the write is accepted (GPT r2 M1)", async () => {
  const folder = join(await realpath(tempDir()), "new", "photos");
  let helper = "first";
  const s = setup([], [], undefined, (_house, bots) => Object.fromEntries(bots.map((bot) => [bot, bot === "helper" ? helper : "sibling-1"])));
  await s.requests.request("work", "sibling", { name: "photos", path: folder, access: "read", bots: ["sibling", "helper"], reason: "Share the photos" });
  helper = "second";
  s.decide("approve"); await s.requests.idle();
  expect(s.written).toEqual([]);
  expect(existsSync(join(folder, ".."))).toBe(false);
  // Accepted: made then.
  const t = setup();
  await t.requests.request("work", "sibling", { name: "photos", path: folder, access: "read", bots: ["sibling"], reason: "Share the photos" });
  t.decide("approve"); await t.requests.idle();
  expect(t.written).toHaveLength(1);
  expect(existsSync(folder)).toBe(true);
});
