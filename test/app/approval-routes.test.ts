// The admin's Approvals (P2.5): one implementation for the web and the CLI. Lists across workspaces, one in full, and
// the owner's decision on the fingerprint of what they saw: every refusal a 409 saying why, the record as it was.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { APPROVAL_ROUTES, approvalRoutes, RECENT_MS, type ApprovalsView } from "../../src/app/approval-routes";
import { ApprovalService, type InRunExecutor } from "../../src/app/approvals";
import type { ApprovalView } from "../../src/core/approval-records";
import { HouseholdError } from "../../src/core/errors";
import type { StoredApproval } from "../../src/infra/approval-store";
import { SqliteStore } from "../../src/infra/sqlite-store";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const PREVIEW = { kind: "message" as const, what: "an email", to: "Ann", text: "Hello", shown: ["to", "text"] };

function setup(executor: Partial<InRunExecutor> = {}) {
  const store = new SqliteStore(":memory:");
  let now = NOW;
  const service = new ApprovalService({ store: store.approvals, now: () => now });
  const router = approvalRoutes({
    store: store.approvals, service, preview: () => PREVIEW, label: (provider) => (provider === "connector:mail" ? "Email" : provider),
    title: (_house, agent) => agent.charAt(0).toUpperCase() + agent.slice(1), setAside: () => 2, now: () => now,
  });
  let made = 0, executed = 0;
  /** A record of this run, asked for (waiting), carried out by an executor counting its runs. */
  const waiting = (over: Partial<StoredApproval> = {}) => {
    const basis = `{"v":1,"n":${++made}}`;
    const record: StoredApproval = {
      id: `appr-${made}-0000`, provider: "connector:mail", operation: "messages.send", operationVersion: 1, house: "home", agent: "alice", incarnation: "i",
      accountId: "a", account: "me@example.org", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: `k${made}`, requestHash: "h", params: {},
      basis, fingerprint: createHash("sha256").update(basis).digest("hex"), state: "preparing", cards: [], run: store.approvals.run,
      createdAt: now, updatedAt: now, expiresAt: now + 600_000, data: {}, ...over,
    };
    service.create(record, { authorize: () => {}, execute: async () => { executed++; return { ok: 1 }; }, ...executor });
    service.ask(record.id);
    return record;
  };
  const call = async (method: string, path: string, body?: unknown, surface: "admin" | "cli" = "admin") => {
    const response = (await router(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), surface))!;
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { store, service, call, waiting, executed: () => executed, tick: (ms: number) => { now += ms; } };
}

test("the routes, all of them: a list, one in full, a decision", () => {
  expect(APPROVAL_ROUTES.map(({ method, pattern }) => `${method} ${pattern.source}`)).toEqual([
    "GET ^\\/api\\/approvals$", "GET ^\\/api\\/approvals\\/[^/]+$", "POST ^\\/api\\/approvals\\/[^/]+\\/decision$",
    "POST ^\\/api\\/approvals\\/[^/]+\\/card$",
  ]);
});

test("the list: what waits, soonest expiry first, across workspaces or of one; how many wait; how many cannot be read; never a key or what only its provider keeps", async () => {
  const s = setup();
  const later = s.waiting({ expiresAt: NOW + 500_000 });
  const sooner = s.waiting({ house: "work", agent: "bob", expiresAt: NOW + 100_000 });
  const all = (await s.call("GET", "/api/approvals")).body as unknown as ApprovalsView;
  expect(all.approvals.map(({ id }) => id)).toEqual([sooner.id, later.id]);
  expect(all).toMatchObject({ waiting: 2, unreadable: 2 });
  const [first] = all.approvals as ApprovalView[];
  expect(first).toMatchObject({ house: "work", agent: "bob", agentTitle: "Bob", providerLabel: "Email", account: "me@example.org", preview: PREVIEW, fingerprint: sooner.fingerprint, state: "pending", expiresAt: new Date(NOW + 100_000).toISOString() });
  for (const key of ["idempotencyKey", "requestHash", "data", "params", "basis", "cards", "run"]) expect(Object.keys(first!)).not.toContain(key);
  const home = (await s.call("GET", "/api/approvals?house=home")).body as unknown as ApprovalsView;
  expect(home.approvals.map(({ id }) => id)).toEqual([later.id]);
  expect((await s.call("GET", "/api/approvals?state=nope")).status).toBe(400);
});

test("recent: those ended this week, newest first, automatic ones too; one in full by its id; an unknown one is 404", async () => {
  const s = setup();
  const denied = s.waiting();
  await s.service.decide(denied.id, "deny", { via: "admin", fingerprint: denied.fingerprint });
  s.tick(1000);
  const old = s.waiting();
  await s.service.decide(old.id, "deny", { via: "chat", fingerprint: old.fingerprint });
  const recent = (await s.call("GET", "/api/approvals?state=recent")).body as unknown as ApprovalsView;
  expect(recent.approvals.map(({ id, state }) => [id, state])).toEqual([[old.id, "denied"], [denied.id, "denied"]]);
  s.tick(RECENT_MS);
  expect(((await s.call("GET", "/api/approvals?state=recent")).body as unknown as ApprovalsView).approvals.map(({ id }) => id)).toEqual([old.id]);
  expect((await s.call("GET", `/api/approvals/${denied.id}`)).body).toMatchObject({ id: denied.id, state: "denied", decidedBy: { via: "admin" } });
  expect((await s.call("GET", "/api/approvals/no-such")).status).toBe(404);
});

test("a decision on what was shown: approved and carried out, the surface that took it recorded; every refusal a 409 saying why, nothing done", async () => {
  const s = setup();
  const one = s.waiting();
  expect(await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "approve", fingerprint: "0".repeat(64) })).toEqual({ status: 409, body: { error: "It changed since you saw it: look at it again", refused: "changed", closed: false } });
  expect(s.executed()).toBe(0);
  const approved = await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "approve", fingerprint: one.fingerprint }, "cli");
  // Claimed: under way, or done already by the time it answers.
  expect(approved.status).toBe(200);
  expect(["executing", "done"]).toContain(approved.body.state as string);
  await s.service.ended(one.id);
  expect(s.store.approvals.get(one.id)).toMatchObject({ state: "done", decidedBy: { via: "cli" } });
  expect(s.executed()).toBe(1);
  // Decided already: 409, saying where.
  expect(await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "approve", fingerprint: one.fingerprint })).toEqual({ status: 409, body: { error: "Already decided from the CLI", refused: "not-waiting", closed: true } });
  // Expired as it is decided.
  const late = s.waiting({ expiresAt: NOW + 10 });
  s.tick(10);
  expect((await s.call("POST", `/api/approvals/${late.id}/decision`, { decision: "approve", fingerprint: late.fingerprint })).body).toMatchObject({ refused: "expired" });
  // A bad body: 400, nothing taken.
  expect((await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "maybe", fingerprint: "" })).status).toBe(400);
  expect((await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "approve" })).status).toBe(400);
  expect(s.executed()).toBe(1);
});

test("its connector not working: the admin's decision is refused (409) and it waits; a check after the decision that refuses ends it, saying why", async () => {
  let working = false;
  const s = setup({ unavailable: () => (working ? undefined : "Its connector is not working now: try again once it works. Nothing was done.") });
  const one = s.waiting();
  expect(await s.call("POST", `/api/approvals/${one.id}/decision`, { decision: "approve", fingerprint: one.fingerprint })).toEqual({ status: 409, body: { error: "Its connector is not working now: try again once it works. Nothing was done.", refused: "unavailable", closed: false } });
  expect(s.store.approvals.get(one.id)!.state).toBe("pending");
  working = true;
  const refusing = setup({ authorize: () => { throw new HouseholdError("Writing is disabled for this connection"); } });
  const two = refusing.waiting();
  expect(await refusing.call("POST", `/api/approvals/${two.id}/decision`, { decision: "approve", fingerprint: two.fingerprint })).toEqual({ status: 200, body: { state: "cancelled", detail: "Writing is disabled for this connection" } });
});

test("the startup window: a record the start kept is shown checking, and a decision on it is a 409 saying Household is still starting, nothing done", async () => {
  const s = setup();
  // As the start's claim keeps one from the run before (here: a record inserted waiting, not of this run's continuations).
  const basis = '{"v":1,"kept":true}';
  const record: StoredApproval = {
    id: "kept-0001", provider: "connector:mail", operation: "messages.send", operationVersion: 1, house: "home", agent: "alice", incarnation: "i",
    accountId: "a", account: "me@example.org", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "kk", requestHash: "h", params: {},
    basis, fingerprint: createHash("sha256").update(basis).digest("hex"), state: "pending", cards: [], run: s.store.approvals.run,
    createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 600_000, data: {},
  };
  s.store.approvals.insert(record);
  s.service.keep([record.id]);
  expect((await s.call("GET", `/api/approvals/${record.id}`)).body).toMatchObject({ checking: true, state: "pending" });
  const refused = await s.call("POST", `/api/approvals/${record.id}/decision`, { decision: "approve", fingerprint: record.fingerprint });
  expect(refused).toEqual({ status: 409, body: { error: "Household is still starting: decide in a moment", refused: "starting", closed: false } });
  expect([s.store.approvals.get(record.id)!.state, s.executed()]).toEqual(["pending", 0]);
});
