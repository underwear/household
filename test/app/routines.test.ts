import { expect, test } from "bun:test";
import { Routines, routineTools, routinesKey, routineDraftsKey, type DraftState } from "../../src/app/routines";
import { Scouts, runCard, type ScoutDeps } from "../../src/app/scouts";
import type { OwnerCard } from "../../src/app/chat";
import type { Household } from "../../src/core/household";
import type { Secret } from "../../src/core/secrets";
import type { ScoutDecision, ScoutRun } from "../../src/core/scouts";
import { routineLine } from "../../src/core/routines";
import { RENDER_CAP } from "../../src/core/card";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { memoryAgents, seedAgents, storedRuns } from "../agent-records-helpers";
import { fakeSpawnPlace } from "../helpers";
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
function world({ run = true, extra = {} }: { run?: boolean; extra?: Partial<ScoutDeps> } = {}) {
  let now = Date.parse("2027-01-01T10:00:00Z");
  const config: Household = { daemon: {}, keys: [], houses: [
    { name: "work", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, scoutAgent: { agent: "codex-app-server", key: "codex" }, secrets: [secret("alsa"), secret("stripe")], resources: { cpus: 16, memoryMiB: 32768 },
      pets: [{ name: "parent", title: "Assistant" }, { name: "other" }, { name: "off", enabled: false }], people: { owners: [] }, channels: [{ kind: "telegram", pets: ["parent", "other"], token: "x" } as never] },
    { name: "elsewhere", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, scoutAgent: { agent: "codex-app-server", key: "codex" }, pets: [{ name: "parent" }], people: { owners: [] }, channels: [{ kind: "telegram", pets: ["parent"], token: "y" } as never] },
  ] };
  const incarnations = new Map([["work/parent", "i-parent-1"], ["work/other", "i-other-1"], ["work/off", "i-off-1"], ["elsewhere/parent", "i-else-1"]]);
  const revisions: Record<string, string> = { work: "rev-1", elsewhere: "rev-1" };
  const store = new SqliteStore(":memory:");
  const posted: Posted[] = [], told: { house: string; to: string; text: string }[] = [];
  const incarnation = (house: string, pet: string) => { const found = config.houses.find((h) => h.name === house)?.pets.find((p) => p.name === pet && p.enabled !== false); return found ? incarnations.get(`${house}/${pet}`) : undefined; };
  const routines = new Routines({
    store, workspace: (house) => revisions[house] ?? "0", incarnation, configured: async () => config, title: (_h, pet) => (pet === "parent" ? "Assistant" : pet),
    card: (house, pet, card, signal) => new Promise((resolve) => { posted.push({ house, pet, card, signal, resolve }); signal.addEventListener("abort", () => resolve(undefined)); }),
    tell: (house, to, text) => { if (incarnation(house, to.name) === to.incarnation) told.push({ house, to: to.name, text }); },
    log: () => {}, now: () => now,
  });
  const allowed = new Set(["alsa"]);
  const launches: { pet: string; text: string; privately: boolean; channel?: string; origin?: string; resolve: (s: never) => void }[] = [];
  const decisions = new Map<string, ScoutDecision>();
  const registry = memoryAgents();
  const deps: ScoutDeps = {
    place: fakeSpawnPlace(() => config), registry, configured: async () => config,
    choose: async (c, card, signal, channel, origin, privately) => new Promise((resolve) => {
      if (card.text.includes(" wants to run ")) { launches.push({ pet: c.pet, text: card.text, privately: privately === true, ...(channel ? { channel } : {}), ...(origin ? { origin } : {}), resolve: resolve as never }); if (run) resolve("yes" as never); }
      signal.addEventListener("abort", () => resolve(undefined));
    }),
    harness: () => harness,
    access: { eligible: (_h, name, s) => (!s ? { ok: false, reason: `no workspace secret is named ${name}` } : allowed.has(name) ? { ok: true } : { ok: false, reason: `your human has not allowed scouts to use ${name}` }), allowed: (_h, s) => allowed.has(s.name) },
    prepare: async (r, d) => { decisions.set(r.id, structuredClone(d)); return { definition: r.scout, parent: r.parent, homePath: "/tmp/test", skillsPath: "/tmp/skills", instructions: "", network: { kind: "allowlist", allow: d.network.entries.map((e) => ({ ...e })) }, gatewaySecrets: [] }; },
    launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {}, notice: async () => {}, send: () => {}, secret: async () => {}, log: () => {},
    parentIdentity: (house, pet) => incarnation(house, pet), parentOf: (r) => ({ valid: () => incarnation(r.house, r.parent) === r.parentIncarnation, home: undefined as never }),
    routines, today: () => "2027-01-01", where: () => "Family (Telegram)", title: (_h, pet) => (pet === "parent" ? "Assistant" : pet),
    ...extra,
  };
  const scouts = new Scouts(deps);
  return { config, store, routines, scouts, posted, told, launches, decisions, registry, allowed, incarnations, revisions, deps, tick: (ms: number) => { now += ms; } };
}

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
  expect(w.routines.view("work", w.routines.get("work", "bus-tickets")!).bots).toEqual([{ name: "parent", current: false }, { name: "other", current: true }]);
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
  expect(text).toContain("<b>Assistant wants to save a new routine</b>");
  expect(text).toContain("Task:\n<blockquote>Find bus tickets Barcelona to Andorra for {date}");
  for (const fact of ["Name: <code>bus-tickets</code>", "Purpose: Find bus tickets for a given day.", "🌐 Network: only tickets.example.com, *.example.org:8443 (copied from the run)", "🔑 Secrets: <code>alsa</code> (copied from the run)", "Reports: to you, in its own thread; the bot may get what you pass", "Size: the workspace's default", "Who may use it: Assistant", "Based on scout run scout-1234567890", "Every run of it still shows you its full Run card."]) expect(text).toContain(fact);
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
  const b = w.routines.propose(other, { form: { ...busForm, bots: ["other"] } as never }).draft;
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
  const edit = (title: string) => w.routines.propose(parent, { form: { ...busForm, title } as never, edit: "bus-tickets" }).draft;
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
  const { draft } = w.routines.propose(other, { form: { ...busForm, bots: ["parent", "other"] } as never });
  w.routines.forgetBot("work", "parent");
  expect(w.posted[0]!.signal.aborted).toBe(true);
  expect(() => w.routines.save("work", draft)).toThrow("no longer pending");
  // Without the hook (made again meanwhile): Save refuses a draft whose bots are no longer the ones it listed.
  const again = w.routines.propose(other, { form: { ...busForm, name: "again", bots: ["parent", "other"] } as never }).draft;
  w.incarnations.set("work/parent", "i-parent-2");
  expect(() => w.routines.save("work", again)).toThrow("a bot it lists (or the bot that proposed it) was deleted or replaced since");
  expect(w.routines.entries("work")).toEqual([]);
});

test("H1: a bot proposes a change only to a routine it is listed on, checked before anything of it is read; the diff shows what it is now, escaped", async () => {
  const w = world();
  await w.routines.create("work", { ...busForm, bots: ["parent"] });
  expect(() => w.routines.propose(other, { form: { ...busForm } as never, edit: "bus-tickets" })).toThrow("no routine named bus-tickets that you may use");
  expect(() => w.routines.propose(other, { form: { ...busForm } as never, edit: "no-such" })).toThrow("no routine named no-such that you may use");
  expect(() => w.routines.propose(other, { form: { ...busForm } as never })).toThrow("the name bus-tickets is taken");
  expect(w.posted).toHaveLength(0);
  w.routines.propose(parent, { form: { ...busForm, title: "<b>Approved</b>", task: busForm.task.replace("links.", "links & <i>prices</i>.") } as never, edit: "bus-tickets" });
  const text = w.posted[0]!.card.text;
  expect(text).toContain("<b>Assistant wants to change routine <code>bus-tickets</code> (revision 1)</b>");
  expect(text).toContain("Title: 🚌 &lt;b&gt;Approved&lt;/b&gt; · <i>changed; now:</i> Bus tickets");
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
  expect(() => w.routines.propose(other, { form: { ...busForm, name: "one-more", bots: ["other"] } as never })).toThrow("has 10 routine drafts waiting");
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
  const viaSpawn = await w.scouts.spawn(parent, { task: rendered, network: f.network, ...(f.secrets.length ? { secrets: f.secrets } : {}), report: f.report, placement: f.placement, ...(f.size?.cpus ? { cpus: f.size.cpus } : {}), ...(f.size?.memoryMiB ? { memoryMiB: f.size.memoryMiB } : {}), ...spawnExtra });
  await settle();
  return { viaRoutine, viaSpawn };
}

test("the equivalence: through a routine, the decision, the record and the Run card equal a scout_spawn with the rendered arguments, but for the routine line and where the private card says the run works", async () => {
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
    // The card: the routine line on top, then the spawn's card, which says where the run works instead of "here".
    const [routineCard, spawnCard] = [w.launches.find((l) => l.text.includes(a) || l.privately)!.text, w.launches.find((l) => !l.privately)!.text];
    const [line, ...restOfCard] = routineCard.split("\n\n");
    expect(line).toBe(routineLine({ name: form.name as string, revision: 1 }));
    const away = (form.placement === "same" ? "here, in this conversation" : "in its own thread");
    expect(restOfCard.join("\n\n")).toBe(spawnCard.replace(`Reports: to you ${away}`, `Reports: to you ${form.placement === "same" ? "in Family (Telegram), the conversation it was asked from" : "in its own thread, beside Family (Telegram)"}`));
    await w.scouts.stop();
  }
});

test("H1: a routine's Run card goes to the bot's private place only, whatever the bot asks; scout_spawn's stays where it was asked", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  await w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams, placement: "same" });
  await w.scouts.spawn(parent, { task: "x", network: "open", placement: "same" });
  await settle();
  expect(w.launches.map((l) => ({ privately: l.privately, channel: l.channel, origin: l.origin }))).toEqual([{ privately: true, channel: undefined, origin: undefined }, { privately: false, channel: expect.stringContaining("telegram"), origin: expect.any(String) }]);
  expect(w.launches[0]!.text).toContain("Reports: to you in Family (Telegram), the conversation it was asked from");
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

test("every refusal of scout_spawn holds through a routine: a secret scouts may no longer use, no harness, capacity; unknown arguments", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  w.allowed.delete("alsa");
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams })).rejects.toThrow("secrets: your human has not allowed scouts to use alsa");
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
  expect(catalog.routines).toEqual([{ name: "bus-tickets", title: "Bus tickets", purpose: "Find bus tickets for a given day.", params: { date: "a date (YYYY-MM-DD) from today to 30 days ahead", time_of_day: "one of: morning, afternoon, evening", note: "text on one line, at most 500 characters" }, network: "only tickets.example.com, *.example.org:8443", secrets: ["alsa"] }]);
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

test("H2: the card is checked whole, as composed (its routine line and where it works included), before the run is kept", async () => {
  // How long the card is with no place named: its routine line, then the rest.
  const probe = world({ run: false, extra: { where: () => "" } });
  await probe.routines.create("work", busForm);
  await probe.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams });
  await settle();
  const [line] = probe.launches[0]!.text.split("\n\n");
  const rest = probe.launches[0]!.text.length - line!.length - 2;
  await probe.scouts.stop();
  // A place whose name brings the rest just under the limit: the rest alone would show, the card with its line would not.
  const w = world({ extra: { where: () => "W".repeat(RENDER_CAP - rest - 5) } });
  await w.routines.create("work", busForm);
  await expect(w.scouts.routineRun(parent, { routine: "bus-tickets", params: busParams })).rejects.toThrow("Too long to review here; nothing was done.");
  expect(storedRuns(w.registry)).toEqual([]);
  await w.scouts.stop();
});

test("a card shown away from where the run works says that place, escaped", () => {
  const text = runCard({ pet: "Assistant", decision: { task: "t", network: { mode: "open", entries: [] }, providers: [], secrets: [], values: [], valuesDigest: "", agent: { agent: "a", key: "k" }, resources: { cpus: 1, memoryMiB: 512 }, image: harness.image, report: "owner", channel: "c", origin: "o", publicOrigin: "p", place: "p", placement: "thread" }, away: "<Family>" });
  expect(text).toContain("Reports: to you in its own thread, beside &lt;Family&gt;; Assistant gets only its status");
});

test("M2: Save compares the target itself, even where no other path voided the draft first (the record changed underneath)", async () => {
  const w = world();
  await w.routines.create("work", busForm);
  const edit = w.routines.propose(parent, { form: { ...busForm, title: "Mine" } as never, edit: "bus-tickets" }).draft;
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
