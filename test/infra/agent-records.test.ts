// The spawned agents' records (B15): core's first migration moves them out of the key-value records, whatever shape an
// older Household left them in; what the budget reads of them is what it read before; v0.16 refuses the result.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { daemonConfig, forgetUnreadableAgents, unreadableAgentCount, unreadableAgentsLine } from "../../src/app/agent-records";
import { vmFindings } from "../../src/app/doctor";
import { inspectMigrations } from "../../src/app/migrations";
import { Scouts } from "../../src/app/scouts";
import { scoutProjection, sideworkerProjection, workspaceAllocations } from "../../src/core/agent-records";
import { workspaceBudget, type ResourceAllocation } from "../../src/core/resources";
import { CORE_OWNER, MigrationRegistry, type StepDatabase } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS, UNREADABLE_AGENTS_KEY } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { v016Database, v016Registry } from "../agent-records-helpers";

const LAUNCH = { agent: "codex-app-server", key: "openai", model: "gpt-6.1-terra", mode: "auto", settings: { sandbox: "full" } };
/** Sideworkers as Household kept them, from v0.1.0's shape to today's. */
const WORKERS = [
  // v0.1.0: no place, no launch, no announcement.
  { house: "work", name: "sw-old", parent: "sibling", cwd: "/home/agent/projects/a", createdAt: 1, cpus: 1, memoryMiB: 512 },
  // Today's, mid-start (its task still to be given), in its own worktree.
  { channel: "telegram-private:1", originPlace: "pet:sibling@telegram-private:1", place: "pet:sw-new@telegram-private:1", placement: "thread", house: "work", name: "sw-new", parent: "sibling", parentHome: "/home/agent", profile: "fast", launch: LAUNCH, cwd: "/home/agent/projects/b/.worktrees/sw-new", worktree: { branch: "sideworker/sw-new", base: "abc123" }, createdAt: 2, cpus: 2, memoryMiB: 1024, starting: { task: "Do it", reused: true } },
  // Being closed (its VM to go), announced.
  { house: "work", name: "sw-closing", parent: "desk", cwd: "/home/agent/x", createdAt: 3, cpus: 1, memoryMiB: 512, closing: true, idleSince: 10, remindedAt: 20, announcement: { place: "pet:desk@telegram-private:1", ref: "t.1.5" } },
  // Its bot gone from the config (and no parent recorded at all): moved, so the parent-gone cleanup still runs.
  { house: "home", name: "sw-orphan", cwd: "/x", createdAt: 4, cpus: 1, memoryMiB: 512 },
];
const DEFINITION = { name: "general", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "openai", model: "gpt-6.1-terra", resources: { cpus: 1, memoryMiB: 1024 } };
/** Scout runs as Household kept them: legacy `template`, ended, waiting for cleanup, a probe, one still running. */
const RUNS = [
  { id: "scout-legacy", house: "work", scout: "general", template: "general", parent: "sibling", task: "old", report: "owner", status: "done", createdAt: 5, steps: 0, definition: { name: "general" } },
  { id: "scout-cleanup", house: "work", scout: "general", blueprint: "general", parent: "sibling", parentIncarnation: "inc-sibling", task: "t", report: "pet", status: "cancelled", cleanupPending: true, createdAt: 6, steps: 1, actions: [], secretRequests: [], files: [], capabilities: [], definition: DEFINITION },
  { id: "scout-probe", house: "work", scout: "browser", parent: "sibling", task: "Test install", report: "owner", status: "running", probe: true, createdAt: 7, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: { ...DEFINITION, resources: { cpus: 2, memoryMiB: 2048 } } },
  { id: "scout-live", house: "work", scout: "general", blueprint: "general", parent: "desk", task: "t", report: "owner", status: "waiting_approval", createdAt: 8, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: DEFINITION },
];

const legacy = (path: string, extra: Record<string, string> = {}) =>
  v016Database(path, { "sideworkers.v1": JSON.stringify(WORKERS), "scouts.runs.v1": JSON.stringify(RUNS), "sideworkers.v1.used-names": '["work/sw-old"]', ...extra });

const ownerVersion = (path: string) => {
  const db = new Database(path, { readonly: true });
  try { return db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'core'").get()!.version; } finally { db.close(); }
};

test("both old shapes move into the agents' records: each entry a row in its order, its data exactly as it was, its envelope projected; the old keys go, the name history stays", () => {
  const path = join(tempDir(), "household.db");
  legacy(path);
  // Incarnations as v0.16 left them: sw-new's live one; sw-closing has only a retired one; a bot lives under sw-old.
  const seed = new SqliteStore(path, v016Registry());
  const sibling = seed.incarnations.ensure("work", "sibling", "bot")!;
  const worker = seed.incarnations.ensure("work", "sw-new", "sideworker", sibling.id)!;
  seed.incarnations.retire(seed.incarnations.ensure("work", "sw-closing", "sideworker")!.id);
  seed.incarnations.ensure("work", "sw-old", "bot");
  seed.close();

  const store = new SqliteStore(path);
  try {
    expect(ownerVersion(path)).toBe(CORE_MIGRATIONS.length);
    const rows = store.agentRecords.list();
    expect(rows.map(({ role, name }) => `${role}:${name}`)).toEqual([...WORKERS.map(({ name }) => `sideworker:${name}`), ...RUNS.map(({ id }) => `scout:${id}`)]);
    expect(rows.map(({ data }) => JSON.parse(data))).toEqual([...WORKERS, ...RUNS]);
    // The envelope is the projection of each entry (the step's frozen copy agrees with core's today).
    for (const [row, entry] of rows.map((row, at) => [row, [...WORKERS, ...RUNS][at]!] as const)) {
      const projected = row.role === "sideworker" ? sideworkerProjection(entry as never) : scoutProjection(entry as never);
      expect({ state: row.state, status: row.status, cpus: row.cpus, memoryMiB: row.memoryMiB, launch: row.launch }).toEqual({ status: undefined, launch: undefined, ...projected });
    }
    expect(rows.map(({ state }) => state)).toEqual(["active", "starting", "closing", "active", "ended", "cleanup", "active", "active"]);
    // Identity: a sideworker's own id, and its live sideworker incarnation only (never a bot's under the name, nor a retired one).
    const [old, fresh, closing, orphan] = rows;
    expect(rows.slice(0, 4).every(({ agentId }) => /^agt-[0-9a-f]{24}$/.test(agentId))).toBe(true);
    expect(new Set(rows.map(({ agentId }) => agentId)).size).toBe(rows.length);
    expect([fresh!.incarnation, fresh!.parentIncarnation]).toEqual([worker.id, sibling.id]);
    expect([old!.incarnation, closing!.incarnation, orphan!.incarnation, orphan!.parent]).toEqual([undefined, undefined, undefined, undefined]);
    // A run's id is its own; the incarnation of its bot as recorded.
    expect(rows.slice(4).map(({ agentId, incarnation, parentIncarnation }) => [agentId, incarnation, parentIncarnation])).toEqual([
      ["scout-legacy", undefined, undefined], ["scout-cleanup", undefined, "inc-sibling"], ["scout-probe", undefined, undefined], ["scout-live", undefined, undefined],
    ]);
    expect([store.get("sideworkers.v1"), store.get("scouts.runs.v1"), store.get("sideworkers.v1.used-names"), store.get(UNREADABLE_AGENTS_KEY)]).toEqual([undefined, undefined, '["work/sw-old"]', undefined]);
  } finally { store.close(); }
  // Opened again: nothing runs twice.
  const before = new SqliteStore(path);
  const rows = before.agentRecords.list();
  before.close();
  const again = new SqliteStore(path);
  try { expect(again.agentRecords.list()).toEqual(rows); } finally { again.close(); }
});

test("the moved runs load as they were kept (scouts v2.2 amendment 11: an old run's `template` stays, nothing renamed); one left running is cancelled, its cleanup asked", () => {
  const path = join(tempDir(), "household.db");
  legacy(path);
  const store = new SqliteStore(path);
  try {
    const discarded: string[] = [];
    const scouts = new Scouts({ registry: store.agentRecords, discard: (run: { id: string }) => discarded.push(run.id), now: () => 99 } as never);
    expect(scouts.run("work", "scout-legacy")).toMatchObject({ template: "general", capabilities: [], files: [] });
    expect(scouts.run("work", "scout-legacy")).not.toHaveProperty("blueprint");
    expect(scouts.run("work", "scout-live")).toMatchObject({ status: "cancelled", cleanupPending: true, endedAt: 99 });
    expect(discarded.sort()).toEqual(["scout-cleanup", "scout-live", "scout-probe"]);
    expect(store.agentRecords.get("scout-live")).toMatchObject({ state: "cleanup", status: "cancelled" });
  } finally { store.close(); }
});

test("a crash in the middle of the move leaves the database as v0.16 left it; the next open moves everything", () => {
  const path = join(tempDir(), "household.db");
  legacy(path);
  const [move] = CORE_MIGRATIONS;
  const killed = new MigrationRegistry([{ owner: CORE_OWNER, migrations: [(db: StepDatabase) => { (move as (db: StepDatabase) => undefined)(db); throw new Error("killed"); }], required: true }]);
  expect(() => new SqliteStore(path, killed)).toThrow("could not be upgraded from version 0 to 1 (killed)");
  const raw = new Database(path, { readonly: true });
  expect(raw.query("SELECT name FROM sqlite_master WHERE name = 'agents'").get()).toBeNull();
  expect(raw.query<{ value: string }, []>("SELECT value FROM state WHERE key = 'sideworkers.v1'").get()!.value).toBe(JSON.stringify(WORKERS));
  expect(raw.query<{ value: string }, []>("SELECT value FROM state WHERE key = 'scouts.runs.v1'").get()!.value).toBe(JSON.stringify(RUNS));
  raw.close();
  expect(ownerVersion(path)).toBe(0);
  const store = new SqliteStore(path);
  try { expect(store.agentRecords.list()).toHaveLength(WORKERS.length + RUNS.length); } finally { store.close(); }
});

test("a second record for a name or a run id, or one with no workspace or name, is set aside as it was, and said at the start; the first is moved", () => {
  const path = join(tempDir(), "household.db");
  const twin = { ...WORKERS[0]!, cwd: "/elsewhere" };
  const nameless = { parent: "sibling", cpus: 1 };
  const runTwin = { ...RUNS[1]!, house: "home" };
  v016Database(path, { "sideworkers.v1": JSON.stringify([WORKERS[0], twin, nameless, "not a record"]), "scouts.runs.v1": JSON.stringify([RUNS[1], runTwin, { house: "work" }]) });
  const store = new SqliteStore(path);
  try {
    expect(store.agentRecords.list().map(({ name, data }) => [name, JSON.parse(data)])).toEqual([[WORKERS[0]!.name, WORKERS[0]], [RUNS[1]!.id, RUNS[1]]]);
    expect(JSON.parse(store.get(UNREADABLE_AGENTS_KEY)!)).toEqual([
      { key: "sideworkers.v1", why: "a second record for its name", entry: twin },
      { key: "sideworkers.v1", why: "no workspace or name", entry: nameless },
      { key: "sideworkers.v1", why: "no workspace or name", entry: "not a record" },
      { key: "scouts.runs.v1", why: "a second record for its id", entry: runTwin },
      { key: "scouts.runs.v1", why: "no workspace or id", entry: { house: "work" } },
    ]);
    // Said by count, never by what they hold.
    // `house doctor` says how many, never what they hold, and how to drop them once looked at.
    expect(unreadableAgentCount(store)).toBe(5);
    const [finding] = vmFindings({ unreadableAgents: unreadableAgentCount(store) });
    expect(finding).toEqual({ ok: true, warning: true, text: unreadableAgentsLine(5) });
    expect(finding!.text).toStartWith("5 record(s) of sideworkers or scout runs from before this version could not be read");
    expect(finding!.text).toContain("house migrate forget-unreadable");
    expect(finding!.text).not.toContain("/elsewhere");
    expect(forgetUnreadableAgents(store)).toBe(5);
    expect([unreadableAgentCount(store), store.get(UNREADABLE_AGENTS_KEY), vmFindings({})]).toEqual([0, undefined, []]);
  } finally { store.close(); }
});

test("records that are no list are set aside whole, as their text: the move goes on, the start is never stopped by them", () => {
  for (const raw of ["{ half a record", "null", "{}", '"text"']) {
    const path = join(tempDir(), "household.db");
    v016Database(path, { "scouts.runs.v1": raw, "sideworkers.v1": JSON.stringify(WORKERS.slice(0, 1)) });
    const store = new SqliteStore(path);
    try {
      expect(ownerVersion(path)).toBe(CORE_MIGRATIONS.length);
      expect(store.agentRecords.list().map(({ name }) => name)).toEqual([WORKERS[0]!.name]);
      expect(JSON.parse(store.get(UNREADABLE_AGENTS_KEY)!)).toEqual([{ key: "scouts.runs.v1", why: "not a list", entry: raw }]);
      expect(store.get("scouts.runs.v1")).toBeUndefined();
    } finally { store.close(); }
  }
});

test("a budget reads only a workspace's agents not ended, their envelope alone, in the order they came", () => {
  const path = join(tempDir(), "household.db");
  legacy(path);
  const store = new SqliteStore(path);
  try {
    const live = store.agentRecords.live("work");
    expect(live.map(({ name }) => name)).toEqual(["sw-old", "sw-new", "sw-closing", "scout-cleanup", "scout-probe", "scout-live"]);
    expect(live.every((row) => !("data" in row) && !("agentId" in row))).toBe(true);
    expect(store.agentRecords.live("home").map(({ name }) => name)).toEqual(["sw-orphan"]);
    expect(workspaceAllocations(live, "work")).toEqual(workspaceAllocations(store.agentRecords.list(), "work"));
  } finally { store.close(); }
});

test("the daemon's config checks a save against what runs now, from the database open then: none open, nothing runs", async () => {
  const dir = tempDir();
  const path = join(dir, "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    resources: { cpus: 4, memoryMiB: 8192 }\n    network: { allow: [] }\n    pets:\n      sibling: { cpus: 2, memoryMiB: 1024 }\n");
  const store = new SqliteStore(join(dir, "household.db"));
  let open: SqliteStore | undefined;
  const config = daemonConfig(path, () => open?.agentRecords, () => []);
  try {
    store.agentRecords.insert({ agentId: "agt-1", house: "work", name: "sw-one", role: "sideworker", parent: "sibling", created: 1 }, sideworkerProjection({ cpus: 2, memoryMiB: 1024 }), "{}");
    // No database open (before the daemon's): nothing counts.
    await config.updatePet("work", "sibling", { cpus: 3 });
    await config.updatePet("work", "sibling", { cpus: 2 });
    open = store;
    await expect(config.updatePet("work", "sibling", { cpus: 3 })).rejects.toThrow("its enabled bots and the sideworkers and scouts running now would take 5 vCPU");
    await expect(config.addPet("work", "sw-one")).rejects.toThrow("'sw-one' is the name of a sideworker or scout running in workspace 'work'");
    // Being closed, it holds its name, no longer the budget.
    store.agentRecords.update("agt-1", sideworkerProjection({ closing: true, cpus: 2, memoryMiB: 1024 }), "{}");
    await config.updatePet("work", "sibling", { cpus: 3 });
    await expect(config.addPet("work", "sw-one")).rejects.toThrow("is the name of a sideworker or scout");
  } finally { store.close(); }
});

test("v0.16 refuses the moved database in plain words: as it opens, at a start's check, and the moved records stay", () => {
  const path = join(tempDir(), "household.db");
  legacy(path);
  new SqliteStore(path).close();
  expect(() => new SqliteStore(path, v016Registry())).toThrow(`Household's own data is version ${CORE_MIGRATIONS.length}, newer than this Household knows (0)`);
  expect(() => inspectMigrations({ configFile: join(tempDir(), "household.yaml"), database: path }, tempDir(), undefined, v016Registry()))
    .toThrow(`is from a newer Household (Household's own data at version ${CORE_MIGRATIONS.length}); update Household`);
  const store = new SqliteStore(path);
  try { expect(store.agentRecords.list()).toHaveLength(WORKERS.length + RUNS.length); } finally { store.close(); }
});

test("budgets read what they read before: the same allocations, in the same order, as the services' own counts gave", () => {
  const path = join(tempDir(), "household.db");
  // Every state each role has, the vmDeleted end of a run (cancelled, its cleanup pending) among them.
  const workers = [...WORKERS, { house: "work", name: "sw-live", parent: "sibling", cwd: "/y", createdAt: 9, cpus: 3, memoryMiB: 1536 }];
  const runs = [...RUNS, { ...RUNS[3]!, id: "scout-running", status: "running" }, { ...RUNS[3]!, id: "scout-waiting", status: "waiting_owner" }, { ...RUNS[3]!, id: "scout-failed", status: "failed" },
    { ...RUNS[3]!, id: "scout-deleted", status: "cancelled", endedAt: 1, cleanupPending: true }];
  v016Database(path, { "sideworkers.v1": JSON.stringify(workers), "scouts.runs.v1": JSON.stringify(runs) });
  // What Sideworkers.allocations and Scouts.allocations said before B15, from the same records.
  const terminal = (status: string) => ["done", "failed", "cancelled"].includes(status);
  const before = (house: string, resident: ResourceAllocation[]): ResourceAllocation[] => [
    ...workers.filter((worker) => worker.house === house).map((worker) => ({ name: worker.name, kind: "sideworker" as const, cpus: worker.cpus, memoryMiB: worker.memoryMiB, state: "closing" in worker && worker.closing ? "closing" : "allocated" })),
    ...runs.filter((run) => run.house === house && (!terminal(run.status) || ("cleanupPending" in run && run.cleanupPending))).map((run) => ({ name: run.id, kind: "scout" as const, ...(run.definition as { resources: { cpus: number; memoryMiB: number } }).resources, state: "cleanupPending" in run && run.cleanupPending ? "cleanup" : run.status })),
    ...resident,
  ];
  const store = new SqliteStore(path);
  try {
    const resident: ResourceAllocation[] = [{ name: "sibling", kind: "pet", cpus: 2, memoryMiB: 1024, resident: { cpus: 2, memoryMiB: 1024 }, state: "resident" }];
    for (const house of ["work", "home", "none"]) {
      const now = workspaceAllocations(store.agentRecords.list(), house, house === "work" ? resident : []);
      expect(now).toEqual(before(house, house === "work" ? resident : []));
      const config = { pets: [{ name: "sibling" }, { name: "desk", enabled: false }], resources: { cpus: 32, memoryMiB: 32768 } };
      expect(JSON.stringify(workspaceBudget(config, now))).toBe(JSON.stringify(workspaceBudget(config, before(house, house === "work" ? resident : []))));
    }
    expect(workspaceAllocations(store.agentRecords.list(), "work").find(({ name }) => name === "scout-deleted")).toEqual({ name: "scout-deleted", kind: "scout", cpus: 1, memoryMiB: 1024, state: "cleanup" });
  } finally { store.close(); }
});
