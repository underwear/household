import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  APPROVAL_STATES, APPROVAL_TRANSITIONS, ASKED_CHANGE, ASKED_EMAIL, NotDone, askedFor, connectionRemovedDetail, OPEN_STATES, RESTART_DETAIL, TERMINAL_STATES, basisOf, canMove, canonical, isTerminal, move, pinOf, requestCanonical, requestDigest, restartFate,
  frozenRequest, plainRequest, type ApprovalBasis, type ApprovalOperationDescriptor, type ApprovalRecord, type ApprovalState, type RestartContext,
} from "../../src/core/approval-records";
import { HouseholdError } from "../../src/core/errors";

const NOW = Date.parse("2026-12-23T10:00:00Z");

const record = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: "6f1c2b9e-0000-4000-8000-000000000001",
  provider: "connector:kind",
  operation: "things.create",
  operationVersion: 1,
  house: "home",
  agent: "alice",
  incarnation: "inc-1",
  connection: "conn-1",
  accountId: "subject-1",
  account: "me@example.org",
  policy: "approval",
  durable: true,
  keyNamespace: "writes",
  idempotencyKey: "k",
  requestHash: "h",
  params: { title: "x" },
  basis: "{}",
  fingerprint: "f",
  state: "pending",
  cards: [],
  run: "run-1",
  createdAt: NOW - 60_000,
  updatedAt: NOW - 60_000,
  expiresAt: NOW + 540_000,
  ...over,
});

/** Every move the model allows, written out: the table must say exactly this, and nothing more. */
const ALLOWED: Record<ApprovalState, ApprovalState[]> = {
  preparing: ["pending", "executing", "cancelled"],
  pending: ["executing", "denied", "expired", "cancelled"],
  executing: ["done", "failed", "unknown"],
  done: [],
  failed: [],
  unknown: [],
  denied: [],
  cancelled: [],
  expired: [],
};

test("the states: nine, with no stored «approved»; open and terminal split them all, with no state in both", () => {
  expect([...APPROVAL_STATES]).toEqual(["preparing", "pending", "executing", "done", "failed", "unknown", "denied", "cancelled", "expired"]);
  expect([...APPROVAL_STATES]).not.toContain("approved");
  expect([...OPEN_STATES, ...TERMINAL_STATES].sort()).toEqual([...APPROVAL_STATES].sort());
  for (const state of APPROVAL_STATES) expect(isTerminal(state)).toBe(!OPEN_STATES.includes(state));
});

test("the transition table, every pair: only the moves of the model, nothing out of a terminal state, nothing back to waiting", () => {
  expect(APPROVAL_TRANSITIONS).toEqual(ALLOWED);
  let pairs = 0;
  for (const from of APPROVAL_STATES) {
    for (const to of APPROVAL_STATES) {
      pairs++;
      expect({ from, to, allowed: canMove(from, to) }).toEqual({ from, to, allowed: ALLOWED[from].includes(to) });
    }
  }
  expect(pairs).toBe(81);
  // An execution is claimed only from waiting (or, with no one asked, from preparing), and never claimed twice.
  expect(APPROVAL_STATES.filter((from) => canMove(from, "executing"))).toEqual(["preparing", "pending"]);
  // Nothing leads back to pending or preparing: a decision, a cancellation or an execution is never undone.
  expect(APPROVAL_STATES.filter((from) => canMove(from, "pending"))).toEqual(["preparing"]);
  expect(APPROVAL_STATES.filter((from) => canMove(from, "preparing"))).toEqual([]);
  // `unknown` and `failed` come only out of an execution.
  expect(APPROVAL_STATES.filter((from) => canMove(from, "unknown") || canMove(from, "failed"))).toEqual(["executing"]);
});

test("a move follows its policy: an automatic change goes from preparing straight to executing and never waits; one asked about is executed only once it waited", () => {
  const auto = record({ state: "preparing", policy: "auto" }), asked = record({ state: "preparing", policy: "approval" });
  expect(move(auto, "executing", NOW).state).toBe("executing");
  expect(() => move(auto, "pending", NOW)).toThrow("under its policy (auto)");
  expect(move(asked, "pending", NOW).state).toBe("pending");
  expect(() => move(asked, "executing", NOW)).toThrow("under its policy (approval)");
  // Either may be cancelled while it is prepared; a waiting one is claimed whatever made it wait.
  expect(move(auto, "cancelled", NOW).state).toBe("cancelled");
  expect(move(asked, "cancelled", NOW).state).toBe("cancelled");
  expect(move(record({ state: "pending", policy: "approval" }), "executing", NOW).state).toBe("executing");
});

test("a move gives a new record, the old untouched: its time, its detail when given, and its end once terminal; an illegal one throws", () => {
  const pending = record();
  const before = structuredClone(pending);
  const claimed = move(pending, "executing", NOW);
  expect(pending).toEqual(before);
  expect(claimed).toMatchObject({ state: "executing", updatedAt: NOW });
  expect(claimed.endedAt).toBeUndefined();
  const done = move(claimed, "done", NOW + 5);
  expect(done).toMatchObject({ state: "done", updatedAt: NOW + 5, endedAt: NOW + 5 });
  const cancelled = move(record({ detail: "old" }), "cancelled", NOW, "Withdrawn.");
  expect(cancelled.detail).toBe("Withdrawn.");
  expect(move(record({ detail: "kept" }), "denied", NOW).detail).toBe("kept");
  expect(() => move(done, "executing", NOW)).toThrow("no move from done to executing");
  expect(() => move(claimed, "executing", NOW)).toThrow("no move from executing to executing");
  expect(() => move(pending, "done", NOW)).toThrow();
});

const context = (over: Partial<RestartContext> = {}): RestartContext => ({
  now: NOW,
  lastRun: "run-1",
  provider: () => true,
  operation: () => true,
  blobs: () => true,
  ...over,
});

test("at a restart: being prepared → cancelled; being executed → unknown, never run again; an ended one stays as it was", () => {
  expect(restartFate(record({ state: "preparing" }), context())).toEqual({ fate: "end", state: "cancelled", reason: "preparing", detail: RESTART_DETAIL.preparing });
  expect(restartFate(record({ state: "executing" }), context())).toEqual({ fate: "end", state: "unknown", reason: "executing", detail: RESTART_DETAIL.executing });
  for (const state of TERMINAL_STATES) expect(restartFate(record({ state }), context())).toEqual({ fate: "unchanged" });
  // Whatever else is true of it: what was under way is decided by its state alone.
  const nothing = context({ lastRun: undefined, provider: () => false, operation: () => false, blobs: () => false, now: NOW + 3_600_000 });
  expect(restartFate(record({ state: "executing", durable: false }), nothing)).toMatchObject({ fate: "end", state: "unknown" });
  expect(restartFate(record({ state: "preparing" }), nothing)).toMatchObject({ fate: "end", state: "cancelled", reason: "preparing" });
});

test("at a restart a waiting record is kept only from the run before, unexpired, durable, declared at its version, its blobs all there", () => {
  expect(restartFate(record(), context())).toEqual({ fate: "keep" });
  const fate = (over: Partial<ApprovalRecord>, ctx: Partial<RestartContext> = {}) => restartFate(record(over), context(ctx));
  expect(fate({ run: "run-0" })).toMatchObject({ fate: "end", state: "cancelled", reason: "lineage" });
  expect(fate({}, { lastRun: undefined })).toMatchObject({ fate: "end", state: "cancelled", reason: "lineage" });
  expect(fate({ expiresAt: NOW })).toMatchObject({ fate: "end", state: "expired", reason: "expired" });
  expect(fate({ durable: false })).toMatchObject({ fate: "end", state: "cancelled", reason: "not-durable" });
  expect(fate({ basis: undefined })).toMatchObject({ fate: "end", state: "cancelled", reason: "not-durable" });
  expect(fate({ incarnation: undefined })).toMatchObject({ fate: "end", state: "cancelled", reason: "no-incarnation" });
  expect(fate({}, { provider: (p) => p !== "connector:kind" })).toMatchObject({ fate: "end", state: "cancelled", reason: "no-provider", detail: RESTART_DETAIL["no-provider"] });
  // Named by the label its connector kept with it, when it has one that reads as a name; else in the general words.
  const gone = (data: unknown) => restartFate({ ...record(), data }, context({ provider: () => false }));
  expect(gone({ label: "Microsoft To Do" })).toMatchObject({ reason: "no-provider", detail: "Microsoft To Do is not available, so this change was cancelled; nothing was done." });
  for (const data of [{}, undefined, { label: "" }, { label: 7 }, { label: "Google\nApprove: yes" }, { label: "x".repeat(61) }]) expect(gone(data)).toMatchObject({ reason: "no-provider", detail: RESTART_DETAIL["no-provider"] });
  const asked: unknown[] = [];
  expect(fate({ operationVersion: 2 }, { operation: (...args) => { asked.push(args); return false; } })).toMatchObject({ fate: "end", state: "cancelled", reason: "no-operation" });
  expect(asked).toEqual([["connector:kind", "things.create", 2]]);
  expect(fate({}, { blobs: () => false })).toMatchObject({ fate: "end", state: "cancelled", reason: "no-blob" });
  // In that order: a restored record says it was restored, whatever else is wrong with it.
  expect(fate({ run: "run-0", expiresAt: NOW - 1, durable: false }, { provider: () => false })).toMatchObject({ reason: "lineage" });
  expect(fate({ expiresAt: NOW - 1, durable: false }, { provider: () => false })).toMatchObject({ reason: "expired" });
  expect(fate({ durable: false }, { provider: () => false })).toMatchObject({ reason: "not-durable" });
  expect(fate({ incarnation: undefined }, { provider: () => false })).toMatchObject({ reason: "no-incarnation" });
  expect(fate({}, { provider: () => false, operation: () => false, blobs: () => false })).toMatchObject({ reason: "no-provider" });
  // Every reason's words say nothing was done, but an execution's, which says it may have happened.
  for (const [reason, detail] of Object.entries(RESTART_DETAIL)) expect({ reason, says: reason === "executing" ? detail.includes("may have happened") : detail.includes("nothing was done") }).toEqual({ reason, says: true });
});

test("canonical JSON: keys sorted at every depth, undefined properties left out, else as JSON writes it", () => {
  expect(canonical({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" }, u: undefined })).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  expect(canonical({ a: 1, b: 2 })).toBe(canonical({ b: 2, a: 1 }));
  expect(canonical(null)).toBe("null");
  expect(canonical([])).toBe("[]");
  expect(canonical({})).toBe("{}");
  expect(canonical("é\n \"<>")).toBe(JSON.stringify("é\n \"<>"));
  expect(canonical(-0)).toBe("0");
  expect(canonical(1e21)).toBe("1e+21");
  // Keys sort by code unit, as the same text every time: uppercase before lowercase, "10" before "9".
  expect(canonical({ b: 0, B: 0, 10: 0, 9: 0, "": 0 })).toBe('{"":0,"10":0,"9":0,"B":0,"b":0}');
  const bare = Object.assign(Object.create(null), { y: 1, x: 2 });
  expect(canonical(bare)).toBe('{"x":2,"y":1}');
  // No Unicode normalization: the same word composed (NFC) and decomposed (NFD) gives other bytes, as the owner saw it.
  expect(canonical({ name: "é".normalize("NFC") })).not.toBe(canonical({ name: "é".normalize("NFD") }));
  expect(canonical("é".normalize("NFD"))).toBe(JSON.stringify("e\u0301"));
  // Round trip: it reads back as the same data.
  const value = { list: [1, "two", null, true, { nested: ["a"] }], text: "t" };
  expect(JSON.parse(canonical(value))).toEqual(value);
});

test("canonical JSON refuses what is not plain data rather than write it as something else", () => {
  expect(() => canonical([1, undefined])).toThrow("[1] is undefined");
  expect(() => canonical({ a: { n: Number.NaN } })).toThrow(".a.n is not a finite number");
  expect(() => canonical(Infinity)).toThrow("not a finite number");
  expect(() => canonical({ at: new Date(NOW) })).toThrow(".at is not plain data");
  expect(() => canonical(new Map())).toThrow("not plain data");
  expect(() => canonical({ bytes: new Uint8Array(2) })).toThrow("not plain data");
  expect(() => canonical(10n)).toThrow("is a bigint");
  expect(() => canonical({ f: () => 1 })).toThrow("is a function");
  expect(() => canonical(undefined)).toThrow("the value is undefined");
  // A hole of a sparse list is undefined (never written as `[1,,3]`); a list with other properties, or a symbol key, is no plain data.
  const sparse = [1];
  sparse[2] = 3;
  expect(() => canonical(sparse)).toThrow("[1] is undefined");
  const holed: number[] = [];
  holed[2] = 1;
  expect(() => canonical({ list: holed })).toThrow(".list[0] is undefined");
  expect(() => canonical(Object.assign([1, 2], { extra: true }))).toThrow("is a list with other properties");
  const tagged: unknown[] = [1];
  Object.defineProperty(tagged, Symbol("tag"), { value: 1, enumerable: false });
  expect(() => canonical(tagged)).toThrow("is a list with other properties");
  expect(() => canonical({ a: 1, [Symbol("hidden")]: 2 })).toThrow("has a symbol key");
});

const basis = (over: Partial<ApprovalBasis> = {}): ApprovalBasis => ({
  provider: "connector:kind",
  operation: "things.create",
  operationVersion: 1,
  house: "home",
  agent: "alice",
  incarnation: "inc-1",
  connection: "conn-1",
  accountId: "subject-1",
  account: "me@example.org",
  preview: { kind: "change", where: "Things", action: "Create a thing", facts: [{ label: "Title", value: "x" }], shown: ["title"] },
  content: { title: "x" },
  blobs: [{ name: "a.pdf", type: "application/pdf", size: 3, sha256: "ab" }],
  ...over,
});

test("the basis: canonical, versioned, the same whatever order it was built in; any field of it changes it", () => {
  const text = basisOf(basis());
  expect(JSON.parse(text).v).toBe(1);
  expect(text).toBe(canonical(JSON.parse(text)));
  const reordered = Object.fromEntries(Object.entries(basis()).reverse()) as unknown as ApprovalBasis;
  expect(basisOf(reordered)).toBe(text);
  // Its fields only: nothing else of a wider object goes in, and nothing in it overrides the version.
  const wider = { ...basis(), v: 2, state: "pending", secret: "x" } as unknown as ApprovalBasis;
  expect(basisOf(wider)).toBe(text);
  expect(JSON.parse(basisOf(wider)).v).toBe(1);
  expect(Object.keys(JSON.parse(text)).sort()).toEqual(["account", "accountId", "agent", "blobs", "connection", "content", "house", "incarnation", "operation", "operationVersion", "preview", "provider", "v"]);
  // An absent incarnation reads as one left out, never as another value.
  expect(basisOf(basis({ incarnation: undefined }))).toBe(basisOf((({ incarnation: _, ...rest }) => rest)(basis()) as ApprovalBasis));
  const changes: Partial<ApprovalBasis>[] = [
    { provider: "connector:other" }, { operation: "things.update" }, { operationVersion: 2 }, { house: "work" }, { agent: "bob" },
    { incarnation: "inc-2" }, { incarnation: undefined }, { connection: "conn-2" }, { accountId: "subject-2" }, { account: "you@example.org" },
    { preview: { ...basis().preview, shown: [] } }, { content: { title: "y" } }, { blobs: [] }, { blobs: [{ name: "a.pdf", type: "application/pdf", size: 3, sha256: "ac" }] },
  ];
  const seen = new Set([text]);
  for (const change of changes) {
    const changed = basisOf(basis(change));
    expect({ change, same: seen.has(changed) }).toEqual({ change, same: false });
    seen.add(changed);
  }
});

test("NotDone is a HouseholdError: its words are the owner's, and the record ends failed, not unknown", () => {
  const error = new NotDone("The connection was removed; nothing was sent.");
  expect(error).toBeInstanceOf(HouseholdError);
  expect(error.message).toBe("The connection was removed; nothing was sent.");
});

test("an operation is declared as data: its content parsed strictly, its request rebuilt the same from the same content and seed", () => {
  const descriptor: ApprovalOperationDescriptor<{ title: string }> = {
    provider: "connector:kind", id: "things.create", version: 1, keys: "writes",
    content: z.strictObject({ title: z.string() }),
    preview: (content) => ({ kind: "change", where: "Things", action: "Create a thing", facts: [{ label: "Title", value: content.title }], shown: ["title"] }),
    request: (content, seed) => ({ method: "POST", path: "/things", body: `--b-${seed}\r\n${content.title}\r\n--b-${seed}--` }),
  };
  const content = descriptor.content.parse({ title: "x" });
  expect(descriptor.request(content, "seed-1", [])).toEqual(descriptor.request(descriptor.content.parse(JSON.parse(canonical(content))), "seed-1", []));
  expect(descriptor.request(content, "seed-1", [])).not.toEqual(descriptor.request(content, "seed-2", []));
  expect(descriptor.content.safeParse({ title: "x", token: "secret" }).success).toBe(false);
});

test("requestDigest: canonical JSON with bytes as their hash; key order is no difference; a $sha256 key of its own and anything not plain data refused", () => {
  const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
  const bytes = new TextEncoder().encode("a body");
  expect(requestCanonical({ b: 1, a: { body: bytes } }, sha)).toBe(`{"a":{"body":{"$sha256":"${sha(bytes)}"}},"b":1}`);
  expect(requestDigest({ a: 1, b: [bytes] }, sha)).toBe(requestDigest({ b: [new Uint8Array(bytes)], a: 1 }, sha));
  expect(requestDigest({ a: 1 }, sha)).not.toBe(requestDigest({ a: 2 }, sha));
  expect(() => requestDigest({ body: { $sha256: sha(bytes) } }, sha)).toThrow("$sha256");
  expect(() => requestDigest({ at: new Date() }, sha)).toThrow("not plain data");
  expect(() => requestDigest({ headers: new Headers() }, sha)).toThrow("not plain data");
});

test("pinOf: a record's data.pin read strictly; anything else is no pin", () => {
  const pin = { plugin: "ledger", build: "bundled:1.0.0+x", builtHash: "a".repeat(64) };
  expect(pinOf({ label: "Ledger", pin })).toEqual(pin);
  expect(pinOf({ pin: { ...pin, builtHash: "short" } })).toBeUndefined();
  expect(pinOf({ pin: { ...pin, extra: 1 } })).toBeUndefined();
  expect(pinOf({})).toBeUndefined();
  expect(pinOf(undefined)).toBeUndefined();
});

test("what a disconnect says was cancelled: a message by its own plain name (sent), anything else a change (done); an odd name is a message", () => {
  const message = (what: string) => ({ kind: "message" as const, what, to: "Ann", text: "Hi", shown: [] });
  expect(askedFor(message("an email"))).toEqual({ what: "email", done: "sent" });
  expect(askedFor(message("a WhatsApp message"))).toEqual({ what: "WhatsApp message", done: "sent" });
  expect(askedFor(message("a file on Slack"))).toEqual({ what: "file on Slack", done: "sent" });
  for (const odd of ["", "a ", "an <b>email</b>", "a \u202Eliame", `a ${"very ".repeat(10)}long thing`, "a line\nbreak"]) expect([odd, askedFor(message(odd))]).toEqual([odd, { what: "message", done: "sent" }]);
  expect(askedFor({ kind: "change", where: "Gmail", action: "Add a label", shown: [] }, ASKED_EMAIL)).toEqual(ASKED_CHANGE);
  expect(askedFor(undefined)).toEqual(ASKED_CHANGE);
  expect(askedFor(undefined, ASKED_EMAIL)).toEqual(ASKED_EMAIL);
  expect(connectionRemovedDetail("Google", "disconnected", askedFor(message("an email")))).toBe("its Google account was disconnected, so this email was cancelled; nothing was sent.");
});

test("plainRequest: a fresh plain copy (bytes copied), never invoking an accessor; accessors, symbol keys, hidden properties, list holes or extra keys refused", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const value = { a: [1, "x", { b: bytes }], c: null, skipped: undefined };
  const copy = plainRequest(value) as { a: [number, string, { b: Uint8Array }]; c: null };
  expect(copy).toEqual({ a: [1, "x", { b: new Uint8Array([1, 2, 3]) }], c: null });
  expect(copy.a[2].b).not.toBe(bytes);
  let read = 0;
  const getter = Object.defineProperty({}, "url", { get: () => { read++; return "https://x/"; }, enumerable: true });
  expect(() => plainRequest(getter)).toThrow("accessor");
  expect(read).toBe(0);
  expect(() => plainRequest({ [Symbol("s")]: 1 })).toThrow("symbol key");
  expect(() => plainRequest(Object.defineProperty({}, "hidden", { value: 1, enumerable: false }))).toThrow("not enumerable");
  // A hole, an extra key on a list.
  const holed: unknown[] = [1];
  holed[2] = 3;
  expect(() => plainRequest(holed)).toThrow("holes or other keys");
  expect(() => plainRequest(Object.assign([1], { extra: 2 }))).toThrow("holes or other keys");
  expect(() => plainRequest([1, undefined])).toThrow("undefined");
  expect(() => plainRequest({ n: Number.NaN })).toThrow("finite");
  expect(() => plainRequest({ d: new Date() })).toThrow("not plain data");
  // An own __proto__ (as JSON.parse makes it): refused, never hashing one thing while the plugin's object reads another.
  expect(() => plainRequest(JSON.parse('{"url":"u","__proto__":{"body":"B"}}'))).toThrow("__proto__");
  expect(() => plainRequest({ nested: JSON.parse('{"__proto__":{"x":1}}') })).toThrow("__proto__");
  const frozen = frozenRequest(plainRequest({ a: { b: [1] } })) as { a: { b: number[] } };
  expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.a) && Object.isFrozen(frozen.a.b)).toBe(true);
});
