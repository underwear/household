import { expect, test } from "bun:test";
import { Routines, routineTools, routinesKey, routineDraftsKey, type DraftState } from "../../src/app/routines";
import { Scouts, type ScoutDeps } from "../../src/app/scouts";
import type { OwnerCard } from "../../src/app/chat";
import type { Household } from "../../src/core/household";
import type { Secret } from "../../src/core/secrets";
import type { ScoutDecision, ScoutRun } from "../../src/core/scouts";
import { routineLine } from "../../src/core/routines";
import { telegramHtml } from "../../src/plugins/telegram/html";
import { CARD_REFERENCE_RESERVE, RENDER_CAP } from "../../src/core/card";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { memoryAgents, seedAgents, storedRuns } from "../agent-records-helpers";
import { fakeSpawnPlace } from "../helpers";
import { petPlaceKey } from "../../src/core/channels";
import { v028ReadRun, v028RunView } from "../fixtures/v028/scout-runs";

/*
 * Routines (scouts phase 2, slices 1 and 2): the owner's saved scout briefs and bots' drafts of them. A routine run is
 * a `scout_spawn` Household writes, on the same full Run card; every requirement of GPT's review of design v3 (H1–H3,
 * M1–M4) has its scenario here.
 */

const harness = { label: "Codex", providers: [{ host: "api.openai.com", port: 443, reach: "public" as const }], image: { label: "Codex image", release: "0.29.0", digest: "sha256:0123456789ab" } };
const secret = (name: string): Secret => ({ name, value: `synthetic-${name}`, hosts: [{ host: `api.${name}.example`, port: 443 }], header: "authorization", env: `${name.toUpperCase()}_TOKEN` });
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
const parent = { house: "work", pet: "parent", incarnation: "i-parent-1" };
const other = { house: "work", pet: "other", incarnation: "i-other-1" };

const busForm = {
  name: "bus-tickets", title: "Bus tickets", emoji: "🚌", purpose: "Find bus tickets for a given day.",
  task: "Find bus tickets Barcelona to Andorra for {date}, in the {time_of_day}; note: {note}. List times, prices, links.",
  params: { date: { type: "date", from: 0, to: 30 }, time_of_day: { type: "choice", values: ["morning", "afternoon", "evening"] }, note: { type: "text", maxLength: 500 } },
  network: ["tickets.example.com", "*.example.org:8443"], secrets: ["alsa"], report: "pet", placement: "thread", bots: ["parent"],
};
const busParams = { date: "2027-01-05", time_of_day: "morning", note: "window seat" };

interface Posted { house: string; pet: string; card: OwnerCard<DraftState>; signal: AbortSignal; resolve: (state: DraftState | undefined) => void }

/** Two workspaces (one with a bot of the same name), bots bound to incarnations the test changes, routines and scouts. */
function world({ run = true, extra = {}, cards = "up" }: { run?: boolean; extra?: Partial<ScoutDeps>; /** What becomes of each Save card: posted, refused by its messenger, or left on its way. */ cards?: "up" | "refused" | "hanging" | "uncertain" | "lost" } = {}) {
  let now = Date.parse("2027-01-01T10:00:00Z");
  const config: Household = { daemon: {}, keys: [], houses: [
    { name: "work", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, scoutAgent: { agent: "codex-app-server", key: "codex" }, secrets: [secret("alsa"), secret("stripe")], resources: { cpus: 16, memoryMiB: 32768 },
      pets: [{ name: "parent", title: "Assistant" }, { name: "other" }, { name: "off", enabled: false }], people: { owners: [] }, channels: [{ kind: "telegram", pets: ["parent", "other"], token: "x" } as never, { kind: "telegram", pets: ["parent", "other"], token: "p" } as never] },
    { name: "elsewhere", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, scoutAgent: { agent: "codex-app-server", key: "codex" }, pets: [{ name: "parent" }], people: { owners: [] }, channels: [{ kind: "telegram", pets: ["parent"], token: "y" } as never] },
  ] };
  const incarnations = new Map([["work/parent", "i-parent-1"], ["work/other", "i-other-1"], ["work/off", "i-off-1"], ["elsewhere/parent", "i-else-1"]]);
  const revisions: Record<string, string> = { work: "rev-1", elsewhere: "rev-1" };
  const store = new SqliteStore(":memory:");
  const posted: Posted[] = [], told: { house: string; to: string; text: string }[] = [];
  const incarnation = (house: string, pet: string) => { const found = config.houses.find((h) => h.name === house)?.pets.find((p) => p.name === pet && p.enabled !== false); return found ? incarnations.get(`${house}/${pet}`) : undefined; };
  const routines = new Routines({
    store, workspace: (house) => revisions[house] ?? "0", incarnation, incarnationAny: (house, pet) => (config.houses.find((h) => h.name === house)?.pets.some((p) => p.name === pet) ? incarnations.get(`${house}/${pet}`) : undefined), configured: async () => config, title: (_h, pet) => (pet === "parent" ? "Assistant" : pet),
    card: (house, pet, card, signal) => new Promise((resolve) => {
      posted.push({ house, pet, card, signal, resolve }); signal.addEventListener("abort", () => resolve(undefined));
      // As the chat says it: up once posted; refused by its messenger (not up, and the chat's promise ends undefined).
      if (cards === "up") queueMicrotask(() => card.posted?.({} as never));
      if (cards === "refused") queueMicrotask(() => { card.unposted?.({ problem: "refused", detail: "Invalid Telegram HTML" } as never); resolve(undefined); });
      // Its messenger's answer lost (a 200 that can't be read): it may be up.
      if (cards === "uncertain") queueMicrotask(() => { card.unposted?.({ problem: "uncertain", detail: "unreadable answer" } as never); resolve(undefined); });
      // Posted, then its channel reloaded away at once (chat.ts: posted, then unposted as channel-closed).
      if (cards === "lost") queueMicrotask(() => { card.posted?.({} as never); card.unposted?.({ problem: "channel-closed", detail: "its channel was reloaded while the card was posted" } as never); resolve(undefined); });
    }),
    cardWaitMs: 50,
    tell: (house, to, text) => { if (incarnation(house, to.name) === to.incarnation) told.push({ house, to: to.name, text }); },
    log: () => {}, now: () => now,
  });
  const allowed = new Set(["alsa"]);
  const launches: { pet: string; text: string; privately: boolean; channel?: string; origin?: string; resolve: (s: never) => void }[] = [];
  /** Every other card asked in a bot's or a run's name (a message, a deletion, a close), with where it was asked. */
  const asked: { pet: string; text: string; privately: boolean; channel?: string; origin?: string }[] = [];
  const decisions = new Map<string, ScoutDecision>();
  const registry = memoryAgents();
  const deps: ScoutDeps = {
    place: fakeSpawnPlace(() => config), registry, configured: async () => config,
    choose: async (c, card, signal, channel, origin, privately) => new Promise((resolve) => {
      if (!card.text.includes(" wants to run ")) asked.push({ pet: c.pet, text: card.text, privately: privately === true, ...(channel ? { channel } : {}), ...(origin ? { origin } : {}) });
      if (card.text.includes(" wants to run ")) { launches.push({ pet: c.pet, text: card.text, privately: privately === true, ...(channel ? { channel } : {}), ...(origin ? { origin } : {}), resolve: resolve as never }); if (run) resolve("yes" as never); }
      signal.addEventListener("abort", () => resolve(undefined));
    }),
    harness: () => harness,
    access: { eligible: (_h, name, s) => (!s ? { ok: false, reason: `no workspace secret is named ${name}` } : allowed.has(name) ? { ok: true } : { ok: false, reason: `your human has not allowed scouts to use ${name}` }), allowed: (_h, s) => allowed.has(s.name) },
    prepare: async (r, d) => { decisions.set(r.id, structuredClone(d)); return { definition: r.scout, parent: r.parent, homePath: "/tmp/test", skillsPath: "/tmp/skills", instructions: "", network: { kind: "allowlist", allow: d.network.entries.map((e) => ({ ...e })) }, gatewaySecrets: [] }; },
    launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {}, notice: async () => {}, send: () => {}, secret: async () => {}, log: () => {},
    parentIdentity: (house, pet) => incarnation(house, pet), parentOf: (r) => ({ valid: () => incarnation(r.house, r.parent) === r.parentIncarnation, home: undefined as never }),
    // The group is channel 1; the bot's private chat with its owner is channel 2 (`Chat.privatePlace`).
    routines, today: () => "2027-01-01", privatePlace: (house, pet) => ({ ...fakeSpawnPlace(() => config)(house, pet, petPlaceKey(pet, "c2")), title: "your private chat with it (Telegram)" }), title: (_h, pet) => (pet === "parent" ? "Assistant" : pet),
    ...extra,
  };
  const scouts = new Scouts(deps);
  return { config, store, routines, scouts, posted, told, launches, asked, decisions, registry, allowed, incarnations, revisions, deps, tick: (ms: number) => { now += ms; } };
}

/** What a bot read of a routine it proposes a change to: its id and revision. */
const read = (w: ReturnType<typeof world>, name: string) => { const r = w.routines.get("work", name)!; return { id: r.id, revision: r.revision }; };

/** The owner presses a button of a Save card, as the chat does: its action, then what it shows. */
async function press(post: Posted, index: number) { const state = await post.card.act!(post.card.start, index); return { state, view: post.card.view(state) }; }

// ---- Slice 1: the owner's routines ----

test("the owner's routines: made with its bots bound to their incarnations, edited at a revision, renamed (id kept), deleted", async () => {
  const w = world();
  const made = await w.routines.create("work", busForm);
  expect(made).toMatchObject({ name: "bus-tickets", revision: 1, bots: [{ name: "parent", incarnation: "i-parent-1" }] });
  expect(made.id).toMatch(/^rt-[0-9a-f]{10}$/);
  const edited = await w.routines.update("work", "bus-tickets", { ...busForm, title: "Buses" }, { revision: 1 });
  expect(edited).toMatchObject({ id: made.id, revision: 2, title: "Buses" });
  await expect(w.routines.update("work", "bus-tickets", { ...busForm, title: "Late" }, { revision: 1 })).rejects.toThrow("routine bus-tickets changed since (revision 2 now, not 1)");
  const renamed = await w.routines.rename("work", "bus-tickets", "buses");
  expect(renamed).toMatchObject({ id: made.id, name: "buses", revision: 3 });
  await expect(w.routines.create("work", { ...busForm, name: "buses" })).rejects.toThrow("exists already");
  expect(() => w.routines.remove("work", "buses", { revision: 2 })).toThrow("changed since");
  w.routines.remove("work", "buses", { revision: 3 });
  expect(w.routines.entries("work")).toEqual([]);
  expect(w.store.get(routinesKey("work"))).toBeUndefined();
});

test("an owner's routine without bots: every enabled bot now, materialized with its incarnation; a turned-off or unknown bot refused", async () => {
  const w = world();
  const { bots, ...noBots } = busForm;
  expect((await w.routines.create("work", noBots)).bots).toEqual([{ name: "parent", incarnation: "i-parent-1" }, { name: "other", incarnation: "i-other-1" }]);
  await expect(w.routines.create("work", { ...noBots, name: "b", bots: ["off"] })).rejects.toThrow("bots: off is no enabled bot");
  await expect(w.routines.create("work", { ...noBots, name: "c", bots: ["ghost"] })).rejects.toThrow("bots: ghost is no enabled bot");
  // A bot added later is not listed by the earlier default: the list was made as it was saved.
  w.config.houses[0]!.pets.push({ name: "late" }); w.incarnations.set("work/late", "i-late-1");
  expect(w.routines.forCaller({ house: "work", pet: "late", incarnation: "i-late-1" }, "bus-tickets")).toBeUndefined();
});

test("an unreadable record offers nothing and refuses every edit, kept as it is", async () => {
  const w = world();
  // Valid JSON of another shape is as unreadable as no JSON at all.
  w.store.set(routinesKey("work"), JSON.stringify({ workspace: "rev-1", routines: [{ name: "bus-tickets", bots: [{ name: "parent", incarnation: "i-parent-1" }] }] }));
  expect(w.routines.entries("work")).toEqual([]);
  await expect(w.routines.create("work", busForm)).rejects.toThrow("can't be read");
  w.store.set(routinesKey("work"), "{not json");
  expect(w.routines.entries("work")).toEqual([]);
  expect(w.routines.forCaller(parent, "bus-tickets")).toBeUndefined();
  await expect(w.routines.create("work", busForm)).rejects.toThrow("The routines of workspace work can't be read: nothing was changed");
  w.routines.forgetBot("work", "parent");
  expect(w.store.get(routinesKey("work"))).toBe("{not json");
  w.store.set(routineDraftsKey("work"), JSON.stringify({ workspace: "rev-1", drafts: [{ id: "bad" }], ledger: [] }));
  expect(() => w.routines.propose(parent, { form: { ...busForm } as never })).toThrow("The routine drafts of workspace work can't be read");
});

test("H3: a bot deleted and made again under its name inherits nothing: taken off (revision moved), and its replacement is not listed even if the hook never ran (a downgrade meanwhile)", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent", "other"] });
  // Deleted and made again while the hook could not run (an older release ignored the key): a new incarnation.
  w.incarnations.set("work/parent", "i-parent-2");
  expect(w.routines.forCaller({ ...parent, incarnation: "i-parent-2" }, "bus-tickets")).toBeUndefined();
  expect(w.routines.usable({ ...parent, incarnation: "i-parent-2" })).toEqual([]);
  expect(w.routines.view("work", w.routines.get("work", "bus-tickets")!).bots).toEqual([{ name: "parent", current: false, state: "replaced" }, { name: "other", current: true, state: "current" }]);
  // With the hook (this release's deletion): taken off, its revision moved; twice changes nothing more.
  w.routines.forgetBot("work", "parent"); w.routines.forgetBot("work", "parent");
  expect(w.routines.get("work", "bus-tickets")).toMatchObject({ revision: 2, bots: [{ name: "other", incarnation: "i-other-1" }] });
  // The owner lists it again: bound to the one there is now.
  await w.routines.update("work", "bus-tickets", { ...busForm, bots: ["parent", "other"] });
  expect(w.routines.forCaller({ ...parent, incarnation: "i-parent-2" }, "bus-tickets")).toMatchObject({ revision: 3 });
});

test("H3: a workspace deleted and made again under its name finds no routine or draft of the earlier one; one gone from the config takes its records", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  w.routines.propose(parent, { form: { ...busForm, name: "other-errand" } as never });
  w.revisions.work = "rev-2"; // deleted and made again through Household
  expect(w.routines.entries("work")).toEqual([]);
  expect(w.routines.drafts("work")).toEqual([]);
  w.routines.follow(w.config.houses);
  expect([w.store.get(routinesKey("work")), w.store.get(routineDraftsKey("work"))]).toEqual([undefined, undefined]);
  await w.routines.create("elsewhere", { ...busForm, bots: ["parent"] });
  w.routines.follow(w.config.houses.filter((h) => h.name !== "elsewhere"));
  expect(w.store.get(routinesKey("elsewhere"))).toBeUndefined();
});

// ---- Slice 2: drafts and the Save card ----

test("H1/M2: a bot's draft gets a new id and a Save card in its private place; Save writes it, consumed once: a second Save (chat or API) is refused", async () => {
  const w = world();
  const { draft } = w.routines.propose(parent, { form: { ...busForm } as never, from: "scout-1234567890", copied: ["network", "secrets"] });
  expect(draft).toMatch(/^rd-[0-9a-f]{10}$/);
  expect(w.routines.entries("work")).toEqual([]); // nothing without Save
  expect(w.posted).toHaveLength(1);
  expect(w.posted[0]!.pet).toBe("parent");
  const text = w.posted[0]!.card.text;
  expect(text).toContain("<b>Assistant (parent) wants to save a new routine</b>");
  expect(text).toContain("Task:\n<blockquote>Find bus tickets Barcelona to Andorra for {date}");
  for (const fact of ["Name: <code>bus-tickets</code>", "Purpose: Find bus tickets for a given day.", "🌐 Network: only tickets.example.com, *.example.org:8443 (copied from the run)", "🔑 Secrets: <code>alsa</code> (copied from the run)", "Works: privately, in its own thread there", "Reports: to you; the bot gets what you pass", "Size: the workspace's default", "Who may use it: Assistant (parent)", "Based on scout run scout-1234567890", "Every run a bot starts from it still shows you its full Run card, privately."]) expect(text).toContain(fact);
  // Saved through the API while the card waits: the card's Save is refused after, and the card closed.
  expect(w.routines.save("work", draft)).toMatchObject({ name: "bus-tickets", revision: 1, bots: [{ name: "parent", incarnation: "i-parent-1" }] });
  expect(w.posted[0]!.signal.aborted).toBe(true);
  expect((await press(w.posted[0]!, 0)).state).toEqual({ kind: "refused", why: "Not saved: this proposal is no longer pending (saved, declined, replaced or withdrawn)" });
  expect(() => w.routines.save("work", draft)).toThrow("no longer pending");
  expect(w.told.map((t) => t.text)).toEqual([expect.stringContaining("your human saved routine bus-tickets (revision 1)")]);
});

test("M2: competing saves of two drafts for one new name: the first wins, the second is refused and dropped, its bot told", async () => {
  const w = world();
  const a = w.routines.propose(parent, { form: { ...busForm } as never }).draft;
  const b = w.routines.propose(other, { form: { ...busForm } as never, bots: ["other"] }).draft;
  const [first, second] = [w.posted[0]!, w.posted[1]!];
  expect((await press(first, 0)).state).toMatchObject({ kind: "saved", name: "bus-tickets", revision: 1 });
  // Saving the first made the second stale: it went with it (its card closed, its bot told).
  expect(second.signal.aborted).toBe(true);
  expect(() => w.routines.save("work", b)).toThrow("no longer pending");
  expect(w.told.some((t) => t.to === "other" && t.text.includes("was withdrawn"))).toBe(true);
  expect(w.routines.get("work", "bus-tickets")!.bots).toEqual([{ name: "parent", incarnation: "i-parent-1" }]);
  expect(a).not.toBe(b);
});

test("M2: an old Save press after the draft was replaced, or its routine edited, renamed, deleted or made again, saves nothing", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const edit = (title: string) => w.routines.propose(parent, { form: { ...busForm, title } as never, edit: read(w, "bus-tickets") }).draft;
  const first = edit("One");
  const second = edit("Two"); // the same bot, the same routine: the newer replaces the older
  expect(w.posted[0]!.signal.aborted).toBe(true);
  expect((await press(w.posted[0]!, 0)).state.kind).toBe("refused");
  expect(() => w.routines.save("work", first)).toThrow("no longer pending");
  expect(w.routines.drafts("work").map((d) => d.id)).toEqual([second]);
  // The owner edits the routine meanwhile: the pending change is stale, and goes; its bot is told.
  await w.routines.update("work", "bus-tickets", { ...busForm, title: "Owner's" });
  expect(w.routines.drafts("work")).toEqual([]);
  expect(() => w.routines.save("work", second)).toThrow("no longer pending");
  expect(w.routines.get("work", "bus-tickets")!.title).toBe("Owner's");
  // Deleted and made again under the name: a draft based on the earlier one never lands on the new one.
  const third = edit("Three");
  w.routines.remove("work", "bus-tickets");
  await w.routines.create("work", busForm);
  expect(() => w.routines.save("work", third)).toThrow("no longer pending");
  expect(w.routines.get("work", "bus-tickets")).toMatchObject({ revision: 1, title: "Bus tickets" });
});

test("H3: a bot deleted while another bot's Save card listing it waits: the draft goes and its card closes; saved later, nothing restores it", async () => {
  const w = world();
  const { draft } = w.routines.propose(other, { form: { ...busForm } as never, bots: ["parent", "other"] });
  w.routines.forgetBot("work", "parent");
  expect(w.posted[0]!.signal.aborted).toBe(true);
  expect(() => w.routines.save("work", draft)).toThrow("no longer pending");
  // Without the hook (made again meanwhile): Save refuses a draft whose bots are no longer the ones it listed.
  const again = w.routines.propose(other, { form: { ...busForm, name: "again" } as never, bots: ["parent", "other"] }).draft;
  w.incarnations.set("work/parent", "i-parent-2");
  expect(() => w.routines.save("work", again)).toThrow("a bot it lists (or the bot that proposed it) was deleted or replaced since");
  expect(w.routines.entries("work")).toEqual([]);
});

test("H1: a bot proposes a change only to a routine it is listed on, checked before anything of it is read; the diff shows what it is now, escaped", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent"] });
  expect(() => w.routines.propose(other, { form: { ...busForm } as never, edit: read(w, "bus-tickets") })).toThrow("no routine by that name that you may use");
  expect(() => w.routines.propose(other, { form: { ...busForm } as never, edit: { id: "rt-00000000aa", revision: 1 } })).toThrow("no routine by that name that you may use");
  expect(w.posted).toHaveLength(0);
  w.routines.propose(parent, { form: { ...busForm, title: "<b>Approved</b>", task: busForm.task.replace("links.", "links & <i>prices</i>.") } as never, edit: read(w, "bus-tickets") });
  const text = w.posted[0]!.card.text;
  expect(text).toContain("<b>Assistant (parent) wants to change routine bus-tickets (revision 1)</b>");
  expect(text).toContain("Title: 🚌 &lt;b&gt;Approved&lt;/b&gt; · <i>changed; now:</i> 🚌 Bus tickets");
  expect(text).toContain("Task (proposed):\n<blockquote>");
  expect(text).toContain("links &amp; &lt;i&gt;prices&lt;/i&gt;.");
  expect(text).toContain("The task now:\n<blockquote>Find bus tickets");
  expect(text).not.toContain("<b>Approved</b>");
});

test("drafts: at most 6 per bot in 10 minutes, at most 10 pending in a workspace; Decline tells the bot and saves nothing", async () => {
  const w = world();
  for (let i = 0; i < 6; i++) w.routines.propose(parent, { form: { ...busForm, name: `errand-${i}` } as never });
  expect(() => w.routines.propose(parent, { form: { ...busForm, name: "errand-7" } as never })).toThrow("at most 6 routine drafts in 10 minutes");
  w.tick(11 * 60_000);
  for (let i = 6; i < 10; i++) w.routines.propose(parent, { form: { ...busForm, name: `errand-${i}` } as never });
  expect(() => w.routines.propose(other, { form: { ...busForm, name: "one-more" } as never, bots: ["other"] })).toThrow("has 10 routine drafts waiting");
  const [first] = w.routines.drafts("work");
  expect((await press(w.posted[0]!, 1)).view).toMatchObject({ outcome: "declined" });
  expect(w.routines.draft("work", first!.id)).toBeUndefined();
  expect(w.told.at(-1)!.text).toContain("declined your routine proposal for errand-0");
  expect(w.routines.entries("work")).toEqual([]);
});

// ---- Slice 2: routine_run ----

/** A routine saved for `parent`, then one run of it and the same request through `scout_spawn`. */
async function bothWays(w: ReturnType<typeof world>, form: Record<string, unknown>, params: Record<string, unknown>, rendered: string, spawnExtra: Record<string, unknown> = {}) {
  await w.routines.create("work", form);
  const viaRoutine = await w.scouts.routineRun(parent, { routine: form.name, params, ...spawnExtra });
  const f = form as typeof busForm & { size?: { cpus?: number; memoryMiB?: number } };
  // The same request from the same place: the bot's private chat, where a routine's scout always works.
  const viaSpawn = await w.scouts.spawn(parent, { place: petPlaceKey("parent", "c2"), task: rendered, network: f.network, ...(f.secrets.length ? { secrets: f.secrets } : {}), report: f.report, placement: f.placement, ...(f.size?.cpus ? { cpus: f.size.cpus } : {}), ...(f.size?.memoryMiB ? { memoryMiB: f.size.memoryMiB } : {}), ...spawnExtra });
  await settle();
  return { viaRoutine, viaSpawn };
}

test("the equivalence: through a routine, the decision, the record and the Run card equal a scout_spawn with the rendered arguments from the bot's private chat, but for the routine line", async () => {
  const cases: [Record<string, unknown>, Record<string, unknown>, string, Record<string, unknown>?][] = [
    [busForm, busParams, "Find bus tickets Barcelona to Andorra for 2027-01-05 (Tuesday), in the morning; note: window seat. List times, prices, links."],
    [{ name: "prices", title: "Prices", purpose: "Compare prices.", task: "Compare {count} offers, under {max} euros, refurbished: {refurb}.", params: { count: { type: "number", min: 1, max: 9, decimals: 0 }, max: { type: "number", min: 0, max: 1000, decimals: 2 }, refurb: { type: "yesno" } }, network: "open", secrets: [], report: "owner", placement: "same", size: { cpus: 1, memoryMiB: 1024 }, bots: ["parent"] },
      { count: 3, max: 0.29, refurb: false }, "Compare 3 offers, under 0.29 euros, refurbished: no.", { values: { card: "4111-SYNTHETIC" } }],
  ];
  for (const [form, params, rendered, extra] of cases) {
    const w = world();
    const { viaRoutine, viaSpawn } = await bothWays(w, form, params, rendered, extra ?? {});
    const [a, b] = [viaRoutine.id, viaSpawn.id];
    // The decision the owner's Run froze, as the run is prepared with it: the same, but for its own place.
    const place = (d: ScoutDecision, id: string) => ({ ...d, place: d.place.replace(id, "<id>") });
    expect(place(w.decisions.get(a)!, a)).toEqual(place(w.decisions.get(b)!, b));
    // The record: the same, but for its id, number, times, and which routine it came from.
    const runs = storedRuns(w.registry);
    const strip = (r: ScoutRun) => { const { id, number, createdAt, startedAt, fromRoutine, place: p, ...rest } = r; return { ...rest, place: p?.replace(id, "<id>") }; };
    expect(strip(runs.find((r) => r.id === a)!)).toEqual(strip(runs.find((r) => r.id === b)!));
    const routine = w.routines.get("work", form.name as string)!;
    expect(runs.find((r) => r.id === a)!.fromRoutine).toEqual({ id: routine.id, name: routine.name, revision: 1 });
    expect(runs.find((r) => r.id === b)!.fromRoutine).toBeUndefined();
    expect(runs.find((r) => r.id === a)!.routine).toBeUndefined(); // never the legacy flag
    // The card: the routine line on top, then exactly the spawn's card.
    const [routineCard, spawnCard] = [w.launches.find((l) => l.privately)!.text, w.launches.find((l) => !l.privately)!.text];
    expect(routineCard).toBe(`${routineLine({ name: form.name as string, revision: 1 })}\n\n${spawnCard}`);
    await w.scouts.stop();
  }
});

test("D1: a routine's run is private end to end: it works in the bot's private chat whatever the bot asks, its Run card is asked privately; scout_spawn's stays where it was asked", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams, placement: "same" });
  await w.scouts.spawn(parent, { task: "x", network: "open", placement: "same" });
  await settle();
  expect(w.launches.map((l) => ({ privately: l.privately, channel: l.channel, origin: l.origin }))).toEqual([{ privately: true, channel: undefined, origin: undefined }, { privately: false, channel: expect.stringContaining("telegram"), origin: expect.any(String) }]);
  expect(w.launches[0]!.text).toContain("Reports: to you here, in this conversation");
  const run = storedRuns(w.registry).find((r) => r.id === id)!;
  expect([run.place, run.originPlace]).toEqual([petPlaceKey("parent", "c2"), expect.stringContaining("parent")]);
  expect(w.decisions.get(id)!.publicOrigin).toBe(petPlaceKey("parent", "c2"));
  // A place of the bot's choosing is refused, never taken: not the group, not its own place there.
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams, place: petPlaceKey("parent", "c1") })).rejects.toThrow("place: a routine's scout works only in the private chat with your human");
  await w.scouts.stop();
});

test("H2: the routine line repeats no slot value; a value also passed as data is masked in the task and in nothing kept; hidden characters are removed and counted once", async () => {
  const w = world({ run: false });
  await w.routines.create("work", busForm);
  const secretValue = "PASSPORT-X1234567";
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: { ...busParams, note: `passport ${secretValue}\u200B\u200Bthanks` }, values: { passport: secretValue } });
  await settle();
  const card = w.launches[0]!.text;
  expect(card.split("\n\n")[0]).toBe("🔁 Household routine: <code>bus-tickets</code> · revision 1");
  expect(card).toContain("note: passport [masked]thanks.");
  expect(card).toContain("Hidden characters removed: 2");
  expect(card).toContain("The task held data Assistant passes as a value: it shows, and the scout gets, [masked] there");
  const kept = JSON.stringify(storedRuns(w.registry));
  expect(kept).not.toContain(secretValue);
  expect(card).not.toContain(secretValue);
  const run = storedRuns(w.registry).find((r) => r.id === id)!;
  expect(run.fromRoutine).toEqual({ id: w.routines.get("work", "bus-tickets")!.id, name: "bus-tickets", revision: 1 }); // no params kept
  expect(run.taskHidden).toBe(2);
  await w.scouts.stop();
});

test("a text slot's line break is refused before anything is cleaned; a card too long to show in full refuses the run before anything is kept", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: { ...busParams, note: "a\nb" } })).rejects.toThrow("params.note: text on one line");
  // Rendered past a bot's task: refused by spawn itself, as a bot's own task would be.
  await w.routines.create("work", { ...busForm, name: "long", task: `${"Read this. ".repeat(50)}{a} {b}`, params: { a: { type: "text", maxLength: 500 }, b: { type: "text", maxLength: 500 } } });
  await expect(w.scouts.routineRun(parent, { routine: "long", params: { a: "x".repeat(300), b: "y".repeat(300) } })).rejects.toThrow("Task is too long: at most 10 lines and 1000 characters");
  expect(storedRuns(w.registry)).toEqual([]);
  await w.scouts.stop();
});

test("every refusal of scout_spawn holds through a routine: a secret scouts may no longer use (D2: never named to the bot, told the owner), no harness, capacity; unknown arguments", async () => {
  const logs: string[] = [];
  const w = world({ extra: { log: (text) => logs.push(text) } });
  await w.routines.create("work", busForm);
  w.allowed.delete("alsa");
  const refusal = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams }).catch((error: Error) => error.message);
  expect(refusal).toBe("a secret this routine uses is not available to scouts right now: your human sees which one in Scouts → Routines");
  expect(logs).toContain("routine work/bus-tickets: not started for parent: your human has not allowed scouts to use alsa");
  // Gone from the workspace: not named either.
  w.config.houses[0]!.secrets = [secret("stripe")];
  expect(await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams }).catch((error: Error) => error.message)).not.toContain("alsa");
  w.config.houses[0]!.secrets = [secret("alsa"), secret("stripe")];
  // A bot's own scout_spawn names what it named itself, as before.
  await expect(w.scouts.spawn(parent, { task: "x", network: "open", secrets: ["alsa"] })).rejects.toThrow("secrets: your human has not allowed scouts to use alsa");
  w.allowed.add("alsa");
  await w.routines.update("work", "bus-tickets", { ...busForm, size: { cpus: 512 } });
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams })).rejects.toThrow("Workspace resource budget exceeded");
  await w.routines.update("work", "bus-tickets", { ...busForm });
  delete w.config.houses[0]!.scoutAgent;
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams })).rejects.toThrow("has not chosen a harness for scouts yet");
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams, task: "other" })).rejects.toThrow("unknown arguments: task");
  expect(storedRuns(w.registry)).toEqual([]);
  await w.scouts.stop();
});

test("a caller not listed, a replaced one, and another workspace's routine of the same name: refused alike, never found", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  await w.routines.create("elsewhere", { ...busForm, name: "only-there" });
  const refused = "no routine named";
  await expect(w.scouts.routineRun(other, { routine: "bus-tickets", params: busParams })).rejects.toThrow(refused);
  await expect(w.scouts.routineRun(parent, { routine: "only-there", params: busParams })).rejects.toThrow(refused);
  await expect(w.scouts.routineRun({ house: "elsewhere", pet: "parent", incarnation: "i-else-1" }, { routine: "bus-tickets", params: busParams })).rejects.toThrow(refused);
  await expect(w.scouts.routineRun({ ...parent, incarnation: "i-parent-0" }, { routine: "bus-tickets", params: busParams })).rejects.toThrow(refused);
  await w.scouts.stop();
});

test("an edit or deletion after the card was posted leaves the card, its decision and its run as they were; nothing is prepared before Run", async () => {
  const w = world({ run: false });
  let prepared = 0;
  const base = w.deps.prepare;
  w.deps.prepare = async (r, d) => { prepared++; return base(r, d); };
  await w.routines.create("work", busForm);
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle();
  const card = w.launches[0]!.text;
  const before = storedRuns(w.registry).find((r) => r.id === id)!;
  await w.routines.update("work", "bus-tickets", { ...busForm, task: "Something else entirely, {date} {time_of_day} {note}", network: "open" });
  w.routines.remove("work", "bus-tickets");
  expect(prepared).toBe(0);
  w.launches[0]!.resolve("yes" as never);
  await settle();
  expect(prepared).toBe(1);
  expect(w.launches[0]!.text).toBe(card);
  const after = storedRuns(w.registry).find((r) => r.id === id)!;
  expect([after.task, after.network, after.fromRoutine]).toEqual([before.task, before.network, before.fromRoutine]);
  expect(w.decisions.get(id)!.network.mode).toBe("limited");
  await w.scouts.stop();
});

test("discovery: the scouts tool lists the routines this bot may use, never their task; a secret scouts may no longer use is not named", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  await w.routines.create("work", { ...busForm, name: "theirs", bots: ["other"] });
  let catalog = await w.scouts.catalog(parent);
  expect(catalog.routines).toEqual([{ name: "bus-tickets", title: "Bus tickets", purpose: "Find bus tickets for a given day.", params: { date: "a date (YYYY-MM-DD) from today to 30 days ahead", time_of_day: 'one of: "morning", "afternoon", "evening"', note: "text on one line, at most 500 characters" }, network: "only tickets.example.com, *.example.org:8443", secrets: ["alsa"] }]);
  expect(JSON.stringify(catalog)).not.toContain("Barcelona to Andorra for");
  w.allowed.delete("alsa");
  catalog = await w.scouts.catalog(parent);
  expect(catalog.routines[0]).toMatchObject({ secrets: [], needs_attention: expect.stringContaining("a secret it names is not available") });
  expect(JSON.stringify(catalog.routines)).not.toContain("alsa");
  await w.scouts.stop();
});

test("M1: a bot's draft from a run: only its own run, done with success; built from that run's defaults, never its private fields or a secret that lost eligibility", async () => {
  const w = world();
  const tools = routineTools(w.scouts, w.routines);
  const draft = tools.find((t) => t.name === "routine_draft")!;
  seedAgents(w.registry, { scouts: [
    { id: "scout-mine", house: "work", scout: "scout", parent: "parent", parentIncarnation: "i-parent-1", task: "PRIVATE TASK TEXT", report: "owner", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], reportText: "PRIVATE REPORT", values: [{ name: "passport_hint", size: 9 }],
      network: { mode: "limited", entries: ["tickets.example.com"] }, secretNames: ["alsa", "stripe"], placement: "thread", definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 2, memoryMiB: 2048 } } },
    { id: "scout-failed", house: "work", scout: "scout", parent: "parent", parentIncarnation: "i-parent-1", task: "t", report: "owner", status: "done", outcome: "failed", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 2, memoryMiB: 2048 } } },
    { id: "scout-owner", house: "work", scout: "scout", parent: "parent", byOwner: true, task: "t", report: "owner", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 2, memoryMiB: 2048 } } },
    { id: "scout-allports", house: "work", scout: "scout", parent: "parent", parentIncarnation: "i-parent-1", task: "t", report: "owner", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], network: { mode: "all-ports", entries: ["*:*"] }, definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 2, memoryMiB: 2048 } } },
  ] });
  const scouts = new Scouts(w.deps); // reads the seeded runs
  const bound = routineTools(scouts, w.routines).find((t) => t.name === "routine_draft")!;
  const fields = { name: "from-run", title: "From a run", purpose: "Again.", task: "Look for {what}.", params: { what: { type: "text", maxLength: 50 } } };
  await expect(bound.call(other, { ...fields, from: "scout-mine" })).rejects.toThrow("Only the calling bot may do this");
  await expect(bound.call({ ...parent, incarnation: "i-parent-0" }, { ...fields, from: "scout-mine" })).rejects.toThrow();
  await expect(bound.call(parent, { ...fields, from: "scout-failed" })).rejects.toThrow("Only a run that is done, with success");
  await expect(bound.call(parent, { ...fields, from: "scout-owner" })).rejects.toThrow("started this scout themself");
  await expect(bound.call(parent, { ...fields, from: "scout-allports" })).rejects.toThrow("that run's network can't be a routine's");
  w.allowed.delete("stripe");
  const answer = JSON.parse(await bound.call(parent, { ...fields, from: "scout-mine" }));
  expect(answer).toEqual({ draft: expect.stringMatching(/^rd-/), status: "waiting_owner", said: expect.any(String), note: "1 secret of that run is not available to scouts now and was left out" });
  expect(JSON.stringify(answer)).not.toMatch(/PRIVATE|passport|stripe/);
  const saved = w.routines.draft("work", answer.draft)!;
  expect(saved).toMatchObject({ form: { network: ["tickets.example.com"], secrets: ["alsa"], report: "owner", placement: "thread", size: { cpus: 2, memoryMiB: 2048 }, task: "Look for {what}." }, copied: ["network", "secrets", "report", "placement", "size"], from: "scout-mine" });
  expect(JSON.stringify(saved) + w.posted.map((p) => p.card.text).join("")).not.toMatch(/PRIVATE|passport_hint|stripe/);
  expect(draft.name).toBe("routine_draft");
  await scouts.stop(); await w.scouts.stop();
});

test("M3: the owner's own start keeps the routine: resolved at submission at the revision looked at, recorded on the run, no card", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, name: "a" });
  await w.routines.create("work", { ...busForm, name: "b" }); // the same text: told apart by id
  const routine = w.routines.get("work", "b")!;
  const started = await w.scouts.ownerSpawn("work", { task: "Find bus tickets Barcelona to Andorra for 2027-01-05 (Tuesday), in the morning; note: x. List times, prices, links.", network: routine.network, secrets: routine.secrets }, { id: routine.id, name: "b", revision: 1 });
  await settle();
  const run = storedRuns(w.registry).find((r) => r.id === started.id)!;
  expect(run).toMatchObject({ byOwner: true, fromRoutine: { id: routine.id, name: "b", revision: 1 } });
  expect(w.launches).toEqual([]); // the owner's own: no Run card
  await w.scouts.stop();
});

test("v0.28 and v0.29 readers take a run with fromRoutine as an ordinary run; this release keeps it through a restart", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle();
  const row = w.registry.get(id)!;
  const old = v028ReadRun(row.data);
  expect(v028RunView(old as never)).not.toHaveProperty("routine");
  expect((old as { blueprint?: string }).blueprint).toBeUndefined();
  // v0.29's reader: the row as read, every field kept (amendment 11): a restart here keeps it too.
  const again = new Scouts(w.deps);
  expect(again.list("work").find((r) => r.id === id)!.fromRoutine).toMatchObject({ name: "bus-tickets", revision: 1 });
  await w.scouts.stop(); await again.stop();
});

test("H2/D4: the card is checked whole, as composed (its routine line included) and with room for a channel's reference, before the run is kept", async () => {
  // How long the card is for a bot's title of 0 and of 10 characters: the rest grows by a fixed step per character.
  const probe = async (title: string) => {
    const w = world({ run: false, extra: { title: () => title } });
    await w.routines.create("work", busForm);
    await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
    await settle();
    const text = w.launches[0]!.text;
    await w.scouts.stop();
    return text.length;
  };
  const [zero, ten] = [await probe(""), await probe("W".repeat(10))];
  const step = (ten - zero) / 10;
  // A title that brings the card just under the limit itself (runCard's own check passes), but not with the room a
  // channel's reference needs: only the composed check refuses it.
  const length = Math.floor((RENDER_CAP - 10 - zero) / step);
  expect(zero + step * length).toBeLessThanOrEqual(RENDER_CAP);
  expect(zero + step * length + CARD_REFERENCE_RESERVE).toBeGreaterThan(RENDER_CAP);
  const w = world({ extra: { title: () => "W".repeat(length) } });
  await w.routines.create("work", busForm);
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams })).rejects.toThrow("Too long to review here; nothing was done.");
  expect(storedRuns(w.registry)).toEqual([]);
  await w.scouts.stop();
});

test("M2: Save compares the target itself, even where no other path voided the draft first (the record changed underneath)", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const edit = w.routines.propose(parent, { form: { ...busForm, title: "Mine" } as never, edit: read(w, "bus-tickets") }).draft;
  const fresh = w.routines.propose(parent, { form: { ...busForm, name: "fresh" } as never }).draft;
  // The routine's revision moves, and a routine takes the new draft's name, without a word to the drafts.
  const kept = JSON.parse(w.store.get(routinesKey("work"))!);
  kept.routines[0].revision = 5;
  kept.routines.push({ ...kept.routines[0], id: "rt-00000000ff", name: "fresh", revision: 1 });
  w.store.set(routinesKey("work"), JSON.stringify(kept));
  expect(() => w.routines.save("work", edit)).toThrow("routine bus-tickets changed since it was proposed (revision 5 now)");
  expect(() => w.routines.save("work", fresh)).toThrow("a routine named fresh exists already");
  expect(w.routines.get("work", "bus-tickets")!.title).toBe("Bus tickets");
  expect(w.routines.drafts("work")).toEqual([]);
});

test("the routine tools are a bot's only: a sideworker and a scout have neither", async () => {
  const { mayUseTool, PROFILES } = await import("../../src/core/agent-profile");
  for (const tool of ["routine_run", "routine_draft"]) expect([tool, mayUseTool(PROFILES.bot, tool), mayUseTool(PROFILES.sideworker, tool), mayUseTool(PROFILES.scout, tool)]).toEqual([tool, true, false, false]);
  const w = world();
  expect(routineTools(w.scouts, w.routines).map((t) => [t.name, t.inputSchema.additionalProperties])).toEqual([["routine_run", false], ["routine_draft", false]]);
});

test("the Save card's own press shows what it did: its card is not withdrawn by its own save or decline", async () => {
  const w = world();
  w.routines.propose(parent, { form: { ...busForm } as never });
  w.routines.propose(parent, { form: { ...busForm, name: "second" } as never });
  const saved = await press(w.posted[0]!, 0);
  expect(saved.view).toMatchObject({ outcome: "saved", text: expect.stringContaining("Saved: routine bus-tickets, revision 1.") });
  expect(w.posted[0]!.signal.aborted).toBe(false); // the chat shows its outcome, not "Withdrawn"
  const declined = await press(w.posted[1]!, 1);
  expect(declined.view).toMatchObject({ outcome: "declined", text: expect.stringContaining("Declined. Nothing was saved.") });
  expect(w.posted[1]!.signal.aborted).toBe(false);
});

// ---- Fix round 1: every reproduction of both reviews ----

test("GPT 1 / D1: while Run waits, and after a cancel, a deletion prompt quoting a routine's task goes to the bot's private place only", async () => {
  const w = world({ run: false, extra: { removeThread: async () => 1, canRemoveThread: () => true, ownsThread: () => true } });
  await w.routines.create("work", busForm);
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle();
  const control = new AbortController();
  void w.scouts.deleteThread(parent, id, control.signal).catch(() => {});
  await settle();
  const quoting = w.asked.filter((card) => card.text.includes("Barcelona to Andorra"));
  expect(quoting.map((card) => [card.privately, card.channel, card.origin])).toEqual([[true, undefined, undefined]]);
  control.abort(); await settle();
  // Cancelled (no run at all): still its bot's private place for any card that quotes it.
  await w.scouts.cancel(parent, id);
  const again = new AbortController();
  void w.scouts.deleteThread(parent, id, again.signal).catch(() => {});
  await settle();
  expect(w.asked.filter((card) => card.text.includes("Barcelona to Andorra")).map((card) => card.privately)).toEqual([true, true]);
  again.abort(); await settle();
  // A plain scout_spawn's prompt stays where it was asked, as before.
  const plain = await w.scouts.spawn(parent, { task: "A plain errand", network: "open" });
  await settle();
  await w.scouts.cancel(parent, plain.id);
  const third = new AbortController();
  void w.scouts.deleteThread(parent, plain.id, third.signal).catch(() => {});
  await settle();
  expect(w.asked.find((card) => card.text.includes("A plain errand"))?.privately).toBe(false);
  third.abort();
  await w.scouts.stop();
});

test("GPT 2 / D1: the owner's start of a routine works in the bot's private place, not its home group, and names it", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const routine = w.routines.get("work", "bus-tickets")!;
  expect(await w.scouts.routineDestination("work", "parent")).toEqual({ bot: "parent", title: "Assistant", place: "your private chat with it (Telegram)", publicOrigin: petPlaceKey("parent", "c2") });
  const started = await w.scouts.ownerSpawn("work", { task: "Find buses", network: "open", pet: "parent", placement: "same" }, { id: routine.id, name: routine.name, revision: 1 }, true);
  const run = storedRuns(w.registry).find((r) => r.id === started.id)!;
  expect([run.place, w.decisions.get(started.id)?.publicOrigin ?? petPlaceKey("parent", "c2")]).toEqual([petPlaceKey("parent", "c2"), petPlaceKey("parent", "c2")]);
  await expect(w.scouts.ownerSpawn("work", { task: "x", network: "open", pet: "parent", place: petPlaceKey("parent", "c1") }, undefined, true)).rejects.toThrow("place: a routine's scout works only in the private chat");
  await w.scouts.stop();
});

test("GPT 3 / Opus M-2 / D3: an unrelated edit by a listed bot never lists a replaced bot's new incarnation; the card shows it kept off", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent", "other"] });
  w.incarnations.set("work/other", "i-other-2"); // deleted and made again while the hook could not run
  const otherNow = { ...other, incarnation: "i-other-2" };
  expect(w.routines.usable(otherNow)).toEqual([]);
  const draft = routineTools(w.scouts, w.routines).find((t) => t.name === "routine_draft")!;
  const answer = JSON.parse(await draft.call(parent, { routine: "bus-tickets", title: "New label" }));
  expect(w.posted.at(-1)!.card.text).toContain("Who may use it: Assistant (parent), other (replaced since: stays off until you list it again)");
  expect(w.routines.save("work", answer.draft).bots).toEqual([{ name: "parent", incarnation: "i-parent-1" }, { name: "other", incarnation: "i-other-1" }]);
  expect(w.routines.usable(otherNow)).toEqual([]);
  // Listing it again is explicit, and the card says so.
  const again = JSON.parse(await draft.call(parent, { routine: "bus-tickets", bots: ["parent", "other"] }));
  expect(w.posted.at(-1)!.card.text).toContain("other (a new bot under a name listed before)");
  w.routines.save("work", again.draft);
  expect(w.routines.usable(otherNow).map((r) => r.name)).toEqual(["bus-tickets"]);
  await w.scouts.stop();
});

test("GPT 8: a draft is built from one revision: a routine changed while the run it copies from is looked up refuses it", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow = { routineRun: w.scouts.routineRun.bind(w.scouts), draftSource: async () => { await gate; return { network: "open" as const, secrets: [], left: 0, report: "owner" as const, placement: "thread" as const, size: { cpus: 2, memoryMiB: 2048 } }; } };
  const draft = routineTools(slow as never, w.routines).find((t) => t.name === "routine_draft")!;
  const asked = draft.call(parent, { routine: "bus-tickets", from: "scout-x", title: "Mine" });
  await w.routines.update("work", "bus-tickets", { ...busForm, task: "Owner's task for {date} {time_of_day} {note}." });
  release();
  await expect(asked).rejects.toThrow("routine bus-tickets changed while you proposed this (revision 2 now)");
  expect(w.routines.drafts("work")).toEqual([]);
  await w.scouts.stop();
});

test("GPT 6 / D4: one masking pipeline: a value's hidden-character form and the routine's name are covered; the stored task equals the card's", async () => {
  const w = world({ run: false });
  await w.routines.create("work", busForm);
  const value = "demo\u200bvalue";
  const { id } = await w.scouts.routineRun(parent, { routine: "bus-tickets", params: { ...busParams, note: `see ${value}` }, values: { data: value } });
  await settle();
  const card = w.launches[0]!.text, kept = JSON.stringify(storedRuns(w.registry));
  for (const form of [value, "demovalue"]) { expect(card).not.toContain(form); expect(kept).not.toContain(form); }
  expect(storedRuns(w.registry).find((r) => r.id === id)!.task).toContain("note: see [masked].");
  // A value in the routine's name, which the card and record keep: refused.
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams, values: { data: "bus-t" } })).rejects.toThrow("values: value 1 is also in the routine's name");
  await w.scouts.stop();
});

test("GPT 15: a workspace made again closes its Save cards still up, whatever its records now read", async () => {
  const w = world();
  w.routines.propose(parent, { form: { ...busForm } as never });
  w.revisions.work = "rev-2";
  w.routines.follow(w.config.houses);
  expect(w.posted[0]!.signal.aborted).toBe(true);
  // And a workspace removed outright.
  w.revisions.work = "rev-2";
  w.routines.propose(parent, { form: { ...busForm, name: "later" } as never });
  w.routines.follow(w.config.houses.filter((h) => h.name !== "work"));
  expect(w.posted[1]!.signal.aborted).toBe(true);
});

test("GPT 16: a Save card too long once a channel's reference is added is refused before anything is kept", () => {
  const routinesWith = (title: string) => new Routines({ store: new SqliteStore(":memory:"), workspace: () => "rev-1", incarnation: () => "i-1", configured: async () => ({ daemon: {}, keys: [], houses: [] }), title: () => title, card: async (_h, _p, card) => { shown.push(card.text); return undefined; }, log: () => {} });
  const shown: string[] = [];
  // How long the card is for a bot's title of 10 and of 20 characters: it grows by a fixed step per character.
  routinesWith("W".repeat(10)).propose({ house: "work", pet: "parent" }, { form: { ...busForm } as never });
  routinesWith("W".repeat(20)).propose({ house: "work", pet: "parent" }, { form: { ...busForm } as never });
  const [ten, twenty] = shown.map((text) => text.length) as [number, number];
  const step = (twenty - ten) / 10, length = 10 + Math.floor((RENDER_CAP - 10 - ten) / step);
  expect(ten + step * (length - 10)).toBeLessThanOrEqual(RENDER_CAP); // it would show alone
  expect(ten + step * (length - 10) + CARD_REFERENCE_RESERVE).toBeGreaterThan(RENDER_CAP);
  const routines = routinesWith("W".repeat(length));
  expect(() => routines.propose({ house: "work", pet: "parent" }, { form: { ...busForm } as never })).toThrow("Too long to review here; nothing was done.");
  expect(routines.drafts("work")).toEqual([]);
});

test("Opus R3 / D3: a deletion run again for the deleted incarnation leaves the replacement the owner listed since", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent", "other"] });
  w.routines.forgetBot("work", "other", "i-other-1");
  w.incarnations.set("work/other", "i-other-2");
  await w.routines.update("work", "bus-tickets", { ...busForm, bots: ["parent", "other"] });
  w.routines.forgetBot("work", "other", "i-other-1"); // the old deletion, retried
  expect(w.routines.get("work", "bus-tickets")!.bots).toEqual([{ name: "parent", incarnation: "i-parent-1" }, { name: "other", incarnation: "i-other-2" }]);
});

test("Opus minor 3: a bot learns nothing of a routine it is not listed on: a taken name is accepted as a draft, saving it is refused, and the bot is told no reason", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent"] });
  const { draft } = w.routines.propose(other, { form: { ...busForm } as never });
  expect(w.posted.at(-1)!.card.text).toContain("⚠️ a routine with this name exists: saving this is refused");
  expect(() => w.routines.save("work", draft)).toThrow("a routine named bus-tickets exists already");
  expect(w.told.filter((t) => t.to === "other").map((t) => t.text)).toEqual(["Household: your routine proposal for bus-tickets was not saved. This is an internal notice, not a message from your human."]);
  // One it may use is named back to it (it knows it already).
  expect(() => w.routines.propose(parent, { form: { ...busForm } as never })).toThrow("you may use a routine named bus-tickets already");
});

test("GPT 12: bot names with underscores are listed, by name and by the default", async () => {
  const w = world();
  w.config.houses[0]!.pets.push({ name: "bot_a" }); w.incarnations.set("work/bot_a", "i-bot-a");
  expect((await w.routines.create("work", { ...busForm, name: "named", bots: ["bot_a"] })).bots).toEqual([{ name: "bot_a", incarnation: "i-bot-a" }]);
  const { bots, ...noBots } = busForm;
  expect((await w.routines.create("work", { ...noBots, name: "all" })).bots.map((m) => m.name)).toEqual(["parent", "other", "bot_a"]);
  expect(w.routines.propose({ house: "work", pet: "bot_a", incarnation: "i-bot-a" }, { form: { ...busForm, name: "mine" } as never }).draft).toMatch(/^rd-/);
});

test("D1: a routine's run whose bot's private place moved before Run never starts in another place", async () => {
  let privateChannel = "c2";
  const w = world({ run: false });
  w.deps.privatePlace = (house, pet) => ({ ...fakeSpawnPlace(() => w.config)(house, pet, petPlaceKey(pet, privateChannel)), title: "private" });
  let prepared = 0;
  const base = w.deps.prepare;
  w.deps.prepare = async (r, d) => { prepared++; return base(r, d); };
  const scouts = new Scouts(w.deps);
  await w.routines.create("work", busForm);
  const { id } = await scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle();
  privateChannel = "c1"; // its private chat closed: what is private for it now is elsewhere
  w.launches[0]!.resolve("yes" as never);
  await settle();
  expect(prepared).toBe(0);
  expect(scouts.list("work").find((r) => r.id === id)!.status).toBe("cancelled");
  await scouts.stop(); await w.scouts.stop();
});

// ---- Final round: every reproduction of GPT's second review ----

test("A: the owner's start runs only in the private place it was shown: one that became the bot's private place meanwhile refuses it", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const routine = w.routines.get("work", "bus-tickets")!;
  const ref = { id: routine.id, name: routine.name, revision: 1 };
  // Shown the web chat (say), while its private place is now its messenger chat: refused, nothing kept.
  await expect(w.scouts.ownerSpawn("work", { task: "Find buses", network: "open", pet: "parent" }, ref, true, petPlaceKey("parent", "c3"))).rejects.toThrow("where it would work changed since you looked");
  expect(storedRuns(w.registry)).toEqual([]);
  // As shown: started there, and its place is the one shown.
  const started = await w.scouts.ownerSpawn("work", { task: "Find buses", network: "open", pet: "parent", placement: "same" }, ref, true, petPlaceKey("parent", "c2"));
  expect(started.place).toBe(petPlaceKey("parent", "c2"));
  await w.scouts.stop();
});

test("D: a private run's card quoting its task is never posted once its bot's private place moved, not even in the old chat", async () => {
  let moved = false, routed = false;
  const posts: string[] = [];
  const w = world({ extra: {
    status: async (_run, text, handle) => { if (handle) { posts.push(text); return handle; } if (!routed) return undefined; posts.push(text); return "card"; },
    launch: async () => { moved = true; routed = true; w.scouts.opened(); await settle(); },
  } });
  w.deps.privatePlace = (house, pet) => ({ ...fakeSpawnPlace(() => w.config)(house, pet, petPlaceKey(pet, moved ? "c1" : "c2")), title: "private" });
  const scouts = new Scouts(w.deps);
  (w as { scouts: Scouts }).scouts = scouts;
  await w.routines.create("work", busForm);
  const { id } = await scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle(); await settle();
  expect(posts.filter((text) => text.includes("Barcelona to Andorra"))).toEqual([]);
  expect(scouts.list("work").find((r) => r.id === id)!.status).toBe("cancelled");
  await scouts.stop();
});

test("H: a bot turned off for now is the same bot: it stays listed through an edit, and is back when turned on again", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent", "other"] });
  w.config.houses[0]!.pets.find((p) => p.name === "other")!.enabled = false;
  expect(w.routines.view("work", w.routines.get("work", "bus-tickets")!).bots).toEqual([{ name: "parent", current: true, state: "current" }, { name: "other", current: false, state: "disabled" }]);
  // A title-only edit that sends who is listed (the editor keeps the turned-off bot checked): kept as listed.
  await w.routines.update("work", "bus-tickets", { ...busForm, title: "New title", bots: ["parent", "other"] });
  expect(w.routines.get("work", "bus-tickets")!.bots).toEqual([{ name: "parent", incarnation: "i-parent-1" }, { name: "other", incarnation: "i-other-1" }]);
  w.config.houses[0]!.pets.find((p) => p.name === "other")!.enabled = true;
  expect(w.routines.usable(other).map((r) => r.name)).toEqual(["bus-tickets"]);
  // One made again meanwhile is another bot: naming it lists the one there is now, only because the owner named it.
  w.incarnations.set("work/other", "i-other-2");
  expect(w.routines.view("work", w.routines.get("work", "bus-tickets")!).bots[1]).toEqual({ name: "other", current: false, state: "replaced" });
});

test("I: a changed choice list shows as changed on the Save card, each choice quoted", async () => {
  const w = world();
  const form = { ...busForm, params: { ...busForm.params, time_of_day: { type: "choice", values: ["A, B", "C"] } } };
  await w.routines.create("work", form);
  w.routines.propose(parent, { form: { ...form, params: { ...form.params, time_of_day: { type: "choice", values: ["A", "B, C"] } } } as never, edit: read(w, "bus-tickets") });
  const text = w.posted.at(-1)!.card.text;
  expect(text).toContain("time_of_day: one of: &quot;A&quot;, &quot;B, C&quot;");
  expect(text).toContain("<i>changed; now:</i> date: a date (YYYY-MM-DD) from today to 30 days ahead · time_of_day: one of: &quot;A, B&quot;, &quot;C&quot;");
});

test("Opus minor 3 (rest): a change that renames a routine to a name another routine holds is refused without telling the bot that name is taken", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  await w.routines.create("work", { ...busForm, name: "hidden-one", bots: ["other"] });
  const { draft } = w.routines.propose(parent, { form: { ...busForm, name: "hidden-one" } as never, edit: read(w, "bus-tickets") });
  expect(() => w.routines.save("work", draft)).toThrow("a routine named hidden-one exists already");
  expect(w.told.filter((t) => t.to === "parent").map((t) => t.text)).toEqual(["Household: your routine proposal for hidden-one was not saved. This is an internal notice, not a message from your human."]);
});

test("QA F1: every Save card (a new routine, a change, each of their ends) passes Telegram's own HTML check; the bot is told a card waits only when one is up", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent", "other"] });
  const tools = routineTools(w.scouts, w.routines);
  const draft = tools.find((t) => t.name === "routine_draft")!;
  // A change: its heading names the routine, and its facts hold code spans of their own.
  const change = JSON.parse(await draft.call(parent, { routine: "bus-tickets", title: "Buses <now>", task: busForm.task.replace("links.", "links & prices."), secrets: [] }));
  const fresh = JSON.parse(await draft.call(parent, { ...busForm, name: "fresh-one", bots: ["parent"] }));
  for (const answer of [change, fresh]) expect(answer).toMatchObject({ status: "waiting_owner", said: "Your human has a Save card for it; you are told when they save or decline it." });
  expect(w.posted).toHaveLength(2);
  for (const post of w.posted) {
    const shown = [post.card.text, post.card.cancelledText!(), ...(["saved", "declined", "refused"] as const).map((kind) => post.card.view(kind === "saved" ? { kind, name: "bus-tickets", revision: 2 } : kind === "refused" ? { kind, why: "a <reason> & more" } : { kind }).text!)];
    for (const text of shown) expect(() => telegramHtml(text)).not.toThrow();
  }
  expect(w.posted[0]!.card.text).toContain("<b>Assistant (parent) wants to change routine bus-tickets (revision 1)</b>");
  expect(w.posted[0]!.card.text).toContain("Blanks: date: a date");
  // Its messenger refuses the card: the bot is told so, and where its human finds the proposal; the draft is kept.
  const refused = world({ cards: "refused" });
  const refusedDraft = routineTools(refused.scouts, refused.routines).find((t) => t.name === "routine_draft")!;
  const notUp = JSON.parse(await refusedDraft.call(parent, { ...busForm, name: "refused-one" }));
  expect(notUp.said).toBe("Household could not show your human a Save card for it in the chat. The proposal is kept: tell your human it waits for them in Household's admin, Scouts → Proposed by bots (or house routine drafts). You are told when they save or decline it.");
  expect(refused.routines.drafts("work").map((d) => d.id)).toEqual([notUp.draft]);
  // Still on its way when the wait ends: said as such, never as a card that waits.
  const hanging = world({ cards: "hanging" });
  const hangingDraft = routineTools(hanging.scouts, hanging.routines).find((t) => t.name === "routine_draft")!;
  expect(JSON.parse(await hangingDraft.call(parent, { ...busForm, name: "slow-one" })).said).toStartWith("Household is still posting your human a Save card for it.");
  await w.scouts.stop(); await refused.scouts.stop(); await hanging.scouts.stop();
});

test("QA m5, m3: a routine run's thread card keeps its routine's line on top, as its Run card had it; the delete-thread card says its state in plain words", async () => {
  const statuses: string[] = [];
  const w = world({ extra: { status: async (_r, text) => { statuses.push(text); return "card"; } } });
  await w.routines.create("work", busForm);
  await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams }); await settle();
  expect(statuses.length).toBeGreaterThan(0);
  for (const text of statuses) expect(text.startsWith(`${routineLine({ name: "bus-tickets", revision: 1 })}\n\n`)).toBe(true);
  expect(statuses.at(-1)).toContain("🧭 Scout #1 · called by Assistant");
  // A manual run's card has none.
  statuses.length = 0;
  await w.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses.some((text) => text.includes("Household routine"))).toBe(false);
  await w.scouts.stop();
  // Its bot asks to delete its thread while the Run card waits: "waiting for your Run", never waiting_approval.
  const waiting = world({ run: false, extra: { removeThread: async () => 1 } });
  await waiting.routines.create("work", busForm);
  const { id } = await waiting.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams }); await settle();
  void waiting.scouts.deleteThread(parent, id); await settle();
  const card = waiting.asked.find((each) => each.text.includes("wants to delete the thread"))!.text;
  expect(card).toContain("Status: waiting for your Run");
  expect(card).not.toContain("waiting_approval");
  await waiting.scouts.stop();
});

test("GPT review of the QA fixes, F1: a proposal closed meanwhile is never said to wait; a lost answer says it could not be confirmed; a card lost right after its post is not up", async () => {
  // Two drafts for the same name at once: the first is replaced by the second before its card is up.
  const w = world();
  const draft = routineTools(w.scouts, w.routines).find((t) => t.name === "routine_draft")!;
  const [first, second] = await Promise.all([draft.call(parent, { ...busForm, name: "twice", title: "One" }), draft.call(parent, { ...busForm, name: "twice", title: "Two" })]).then((answers) => answers.map((each) => JSON.parse(each)));
  expect(w.routines.drafts("work").map((d) => d.id)).toEqual([second.draft]);
  expect(first).toEqual({ draft: first.draft, status: "closed", said: "This proposal is no longer waiting: it was replaced by a newer one of yours, or saved, declined or withdrawn already." });
  expect(second).toMatchObject({ status: "waiting_owner", said: "Your human has a Save card for it; you are told when they save or decline it." });
  // Saved in the admin while its card is still on its way: closed, never "still posting".
  const slow = world({ cards: "hanging" });
  const slowDraft = routineTools(slow.scouts, slow.routines).find((t) => t.name === "routine_draft")!;
  const pending = slowDraft.call(parent, { ...busForm, name: "saved-meanwhile" });
  await settle();
  slow.routines.save("work", slow.routines.drafts("work")[0]!.id);
  expect(JSON.parse(await pending)).toMatchObject({ status: "closed" });
  // Its messenger's answer lost: maybe up; said so, and where the proposal waits.
  const unsure = world({ cards: "uncertain" });
  const unsureAnswer = JSON.parse(await routineTools(unsure.scouts, unsure.routines).find((t) => t.name === "routine_draft")!.call(parent, { ...busForm, name: "unsure" }));
  expect(unsureAnswer).toMatchObject({ status: "waiting_owner", said: "Household posted your human a Save card for it but could not confirm it arrived. Either way the proposal waits for them in Household's admin, Scouts → Proposed by bots (or house routine drafts). You are told when they save or decline it." });
  // Posted, then its channel reloaded away at once: not up.
  const lost = world({ cards: "lost" });
  const lostAnswer = JSON.parse(await routineTools(lost.scouts, lost.routines).find((t) => t.name === "routine_draft")!.call(parent, { ...busForm, name: "lost" }));
  expect(lostAnswer.said).toStartWith("Household could not show your human a Save card for it in the chat.");
  for (const each of [w, slow, unsure, lost]) await each.scouts.stop();
});
