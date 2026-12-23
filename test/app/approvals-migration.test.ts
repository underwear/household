// Core's third step (P2.2): the connector writes as their service kept them move into the stored approvals, and every
// request id used before stays used, byte for byte: a replay after the upgrade never executes again, whatever the policy.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ConnectorWrites, type ConnectorProvider } from "../../src/app/connector-writes";
import { CORE_OWNER, MigrationRegistry } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS, LEGACY_WRITES_KEY, LEGACY_WRITES_USED_PREFIX, UNREADABLE_APPROVALS_KEY } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/** As the service hashed them, and hashes them still. */
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const caller = { house: "home", pet: "alice" };
const EXPIRES = "2026-12-20T10:10:00.000Z";

/** A database as v0.18 left it: core at its second step (no approvals' tables), the records' values given as they were kept. */
function v018Database(path: string, values: Record<string, string>): void {
  new SqliteStore(path, new MigrationRegistry([{ owner: CORE_OWNER, migrations: CORE_MIGRATIONS.slice(0, 2), required: true }])).close();
  const db = new Database(path);
  try { for (const [key, value] of Object.entries(values)) db.run("INSERT INTO state (key, value) VALUES (?, ?)", [key, value]); }
  finally { db.close(); }
}

const kv = (path: string) => new Database(path, { readonly: true }).query<{ key: string; value: string }, []>("SELECT key, value FROM state ORDER BY key").all();

test("the writes as kept become records: each as it ended (waiting cancelled, under way unknown), its key, hash, result, incarnation and card's words kept; the old keys go", () => {
  const path = join(tempDir(), "household.db");
  const preview = { kind: "change", where: "Gmail", action: "Star it", shown: ["id"] };
  const writes = [
    { id: "w-done", provider: "google", connection: "conn-1", account: "me@example.org", operation: "gmail.messages.modify", params: { id: "m1" }, state: "succeeded", expiresAt: EXPIRES, ...caller, key: "k-done", fingerprint: "f-done", result: { trust: "external", data: { id: "m1" } }, approved: true, preview, label: "Google", incarnation: "inc-1" },
    { id: "w-wait", provider: "slack", connection: "conn-2", account: "Team · me", operation: "chat.postMessage", params: { text: "hi" }, state: "pending", expiresAt: EXPIRES, ...caller, key: "k-wait", fingerprint: "f-wait" },
    { id: "w-run", provider: "whatsapp", connection: "conn-3", account: "+1", operation: "messages.send", params: { to: "x", text: "y" }, state: "executing", expiresAt: EXPIRES, house: "home", pet: "bob", key: "k-run", fingerprint: "f-run", approved: true },
    { id: "w-no", provider: "microsoft", connection: "conn-4", account: "me", operation: "todo.tasks.create", params: {}, state: "denied", expiresAt: EXPIRES, ...caller, key: "k-no", fingerprint: "f-no", detail: "No owner approval was granted. Nothing changed." },
    { id: "w-off", provider: "mail", connection: "conn-5", account: "me", operation: "messages.trash", params: {}, state: "unknown", expiresAt: EXPIRES, ...caller, key: "k-off", fingerprint: "f-off", detail: "The change may have happened." },
    // Set aside, as they were: no id; a second record for an id; a state never written.
    { provider: "google", state: "succeeded", ...caller },
    { id: "w-done", provider: "google", state: "succeeded", ...caller },
    { id: "w-odd", provider: "google", state: "approved", ...caller },
  ];
  v018Database(path, {
    [LEGACY_WRITES_KEY]: JSON.stringify(writes),
    ...Object.fromEntries(writes.slice(0, 5).map((w) => [`${LEGACY_WRITES_USED_PREFIX}${w.key}`, w.fingerprint])),
    // A request id whose record the old service had dropped from its history already.
    [`${LEGACY_WRITES_USED_PREFIX}k-dropped`]: "f-dropped",
    // Mail's own sends stay where they are (their step comes later).
    "house.connectors.mail.sends.v1": "[]",
    "house.connectors.mail.used.v1.k-mail": "{}",
  });
  const store = new SqliteStore(path);
  expect(store.dataProblems).toEqual([]);
  const records = Object.fromEntries(store.approvals.list().map((record) => [record.id, record]));
  expect(Object.keys(records).sort()).toEqual(["w-done", "w-no", "w-off", "w-run", "w-wait"]);
  expect(records["w-done"]).toEqual({
    id: "w-done", provider: "connector:google", operation: "gmail.messages.modify", operationVersion: 1, house: "home", agent: "alice", incarnation: "inc-1", connection: "conn-1",
    accountId: "", account: "me@example.org", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: "k-done", requestHash: "f-done", params: { id: "m1" },
    fingerprint: "", state: "done", result: { trust: "external", data: { id: "m1" } }, decidedBy: { via: "chat" }, cards: [], run: "legacy",
    createdAt: Date.parse(EXPIRES) - 600_000, updatedAt: Date.parse(EXPIRES) - 600_000, expiresAt: Date.parse(EXPIRES), endedAt: Date.parse(EXPIRES) - 600_000,
    data: { label: "Google", preview },
  });
  expect(records["w-wait"]).toMatchObject({ provider: "connector:slack", state: "cancelled", detail: "Household restarted before approval." });
  expect(records["w-run"]).toMatchObject({ provider: "connector:whatsapp", agent: "bob", state: "unknown", detail: "Household restarted during the change. Inspect the account before trying again." });
  expect(records["w-no"]).toMatchObject({ state: "denied", detail: "No owner approval was granted. Nothing changed." });
  expect(records["w-off"]).toMatchObject({ provider: "connector:mail", state: "unknown", detail: "The change may have happened." });
  // None is durable, none has a basis: none is ever executed again.
  expect(Object.values(records).every((record) => !record.durable && record.basis === undefined && record.fingerprint === "")).toBe(true);
  expect(store.approvals.openIds()).toEqual([]);
  // Every request id used before stays used, with its record when there is one.
  expect(store.approvals.used("writes", "k-done")).toEqual({ approval: "w-done", requestHash: "f-done" });
  expect(store.approvals.used("writes", "k-dropped")).toEqual({ requestHash: "f-dropped" });
  store.close();
  const left = kv(path);
  expect(left.map(({ key }) => key)).toEqual([UNREADABLE_APPROVALS_KEY, "house.connectors.mail.sends.v1", "house.connectors.mail.used.v1.k-mail"]);
  expect((JSON.parse(left[0]!.value) as { why: string }[]).map(({ why }) => why)).toEqual(["no id, workspace, bot or kind", "a second record for its id", "a state Household never wrote"]);
});

test("a list that is no list is set aside whole; nothing kept means only the tables are made", () => {
  const path = join(tempDir(), "household.db");
  v018Database(path, { [LEGACY_WRITES_KEY]: "{oops" });
  const store = new SqliteStore(path);
  expect(store.approvals.list()).toEqual([]);
  expect(store.get(UNREADABLE_APPROVALS_KEY)).toBe(JSON.stringify([{ key: LEGACY_WRITES_KEY, why: "not a list", entry: "{oops" }]));
  expect(store.get(LEGACY_WRITES_KEY)).toBeUndefined();
  store.close();
  const empty = join(tempDir(), "household.db");
  v018Database(empty, {});
  const fresh = new SqliteStore(empty);
  expect(fresh.approvals.list()).toEqual([]);
  expect(fresh.get(UNREADABLE_APPROVALS_KEY)).toBeUndefined();
  fresh.close();
});

const PROVIDERS: ConnectorProvider[] = ["google", "slack", "microsoft", "mail", "whatsapp"];
const input = (provider: ConnectorProvider, requireApproval: boolean, execute: () => Promise<unknown>, params: unknown = { id: "m1" }) => ({
  caller, provider, connection: "conn-1", account: "me", operation: "gmail.messages.modify", params, requireApproval, clientRequestId: "crid-1",
  signal: new AbortController().signal, validate: () => {}, execute,
});

test("a request id used before the upgrade refuses its replay after it, for every connector, asked or not: never executed again, no new record", async () => {
  for (const provider of PROVIDERS) {
    for (const asked of [true, false]) {
      const key = digest([caller.house, caller.pet, provider, "conn-1", "crid-1"]);
      const hash = digest(["gmail.messages.modify", { id: "m1" }]);
      // Its record dropped from the old history already: only its used key says it was asked.
      const path = join(tempDir(), "household.db");
      v018Database(path, { [`${LEGACY_WRITES_USED_PREFIX}${key}`]: hash });
      const store = new SqliteStore(path);
      let executions = 0, asks = 0;
      const writes = new ConnectorWrites(store, { ask: async () => { asks++; return "approved"; } });
      const run = () => writes.run(input(provider, asked, async () => { executions++; return { ok: true }; }));
      expect(run).toThrow("clientRequestId was already used; its history expired. No change was retried.");
      expect({ provider, asked, executions, asks, records: store.approvals.list().length }).toEqual({ provider, asked, executions: 0, asks: 0, records: 0 });
      store.close();
      // Its record kept: replayed as it ended, never executed again; other parameters refused.
      const kept = join(tempDir(), "household.db");
      v018Database(kept, {
        [LEGACY_WRITES_KEY]: JSON.stringify([{ id: "w-1", provider, connection: "conn-1", account: "me", operation: "gmail.messages.modify", params: { id: "m1" }, state: "succeeded", expiresAt: EXPIRES, ...caller, key, fingerprint: hash, result: { done: 1 } }]),
        [`${LEGACY_WRITES_USED_PREFIX}${key}`]: hash,
      });
      const after = new SqliteStore(kept);
      const replaying = new ConnectorWrites(after, { ask: async () => { asks++; return "approved"; } });
      expect(await replaying.run(input(provider, asked, async () => { executions++; return { again: true }; }))).toEqual({ done: 1 });
      expect(() => replaying.run(input(provider, asked, async () => { executions++; return {}; }, { id: "m2" }))).toThrow("clientRequestId was already used for different parameters");
      expect({ provider, asked, executions, asks, records: after.approvals.list().length }).toEqual({ provider, asked, executions: 0, asks: 0, records: 1 });
      after.close();
    }
  }
});

test("a new record's request id and hash are today's bytes: the connector's short kind name, never its provider's", async () => {
  const store = new SqliteStore(":memory:");
  const writes = new ConnectorWrites(store);
  await writes.run(input("google", false, async () => ({ ok: true })));
  const [record] = store.approvals.list();
  expect(record!.provider).toBe("connector:google");
  expect(record!.idempotencyKey).toBe("3a1a6433137a19226db0cfced5ca58fb8665bd52cfb8ac0197366613822ab94a");
  expect(record!.requestHash).toBe("f8b35b4880b334cd1bcbd9de3a39a14dfb6624a8898409ebd88b469c60ff1d2f");
  expect(record!.idempotencyKey).toBe(digest(["home", "alice", "google", "conn-1", "crid-1"]));
  expect(store.approvals.used("writes", record!.idempotencyKey)).toEqual({ approval: record!.id, requestHash: record!.requestHash });
  expect(record).toMatchObject({ policy: "auto", state: "done", decidedBy: { via: "policy" }, durable: false });
});
