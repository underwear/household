import { waitFor } from "../helpers";
import { MICROSOFT_APPROVAL_OPERATIONS } from "../../src/infra/microsoft/operations";
import { NotDone, type ApprovalExecutor, type ApprovalOperationDescriptor } from "../../src/core/approval-records";
import { ConnectorWrites, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { expect, test } from "bun:test";
import { HouseholdError } from "../../src/core/errors";
import { MicrosoftConnectors } from "../../src/app/microsoft-connectors";
import { microsoftConnectorTools } from "../../src/app/microsoft-connector-tools";
import { microsoftConnectorRoutes } from "../../src/app/microsoft-connector-routes";
import { microsoftRequest, microsoftPage } from "../../src/infra/microsoft/operations";
import { microsoftClient, microsoftText, type MicrosoftFetch } from "../../src/infra/microsoft/client";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { House } from "../../src/core/household";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { expectOlderReadersBindNoBot, recordedBindings, restartedBots, unmarked } from "./connector-list-fixtures";

const caller = { house: "home", pet: "alice" };
test("Microsoft modes gate mutations and cancel a pending write when access changes", async () => {
  let answer!: (v: "approved") => void, cards = 0;
  const s = setup({ ask: async () => { cards++; return new Promise(r => { answer = r; }); } }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "create-1");
  expect(s.calls).toHaveLength(count); expect(cards).toBe(1);
  answer("approved"); await pending;
  expect(s.calls).toHaveLength(count + 1);
  const cancelled = s.service.request(caller, id, "todo.lists.create", { displayName: "Another" }, undefined, "create-2");
  s.service.setPets("home", id, ["alice"], "disabled");
  await expect(cancelled).rejects.toThrow("cancelled"); answer("approved");
  expect(s.calls).toHaveLength(count + 1);
  expect(s.service.catalog(caller).some(o => o.write)).toBe(false);
  await expect(s.service.request(caller, id, "todo.lists.create", { displayName: "Blocked" })).rejects.toThrow();
  s.service.setPets("home", id, ["alice"], "auto");
  await s.service.request(caller, id, "todo.lists.create", { displayName: "Automatic" });
  expect(cards).toBe(2);
  const readOnly = await s.connect(); s.service.setPets("home", readOnly, ["alice"], "auto");
  await expect(s.service.request(caller, readOnly, "todo.lists.create", { displayName: "No grant" })).rejects.toThrow();
});

test("a bot revoked while its approval is pending: the owner's approval executes nothing, and it reads nothing more until admitted again", async () => {
  let answer!: (v: "approved") => void;
  const revocations = new Revocations();
  const s = setup({ ask: async () => new Promise(r => { answer = r; }) }, revocations), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "create-1");
  await Bun.sleep(5);
  // Revoked live: no update of this connector's callers is needed (or made) for it to hold.
  revocations.revoke([caller]);
  answer("approved");
  await expect(pending).rejects.toThrow();
  expect(s.calls).toHaveLength(count);
  expect([s.service.available(caller), s.service.accounts(caller)]).toEqual([false, []]);
  revocations.lift([caller]);
  expect(s.service.available(caller)).toBe(true);
});

test("Microsoft approval enrollment requests Tasks.ReadWrite", async () => {
  const s = setup(), p = await s.service.begin("home", { pets: ["alice"], writePolicy: "approval" }, "session");
  expect((s.calls[0]!.init!.body as URLSearchParams).get("scope")).toContain("Tasks.ReadWrite");
  s.advance(); await s.service.poll("home", p.id, "session");
  expect(s.service.accounts(caller)[0]!.writePolicy).toBe("approval");
});

test("Microsoft approval uses tokens refreshed by a read while the card was pending", async () => {
  let answer!: (v: "approved") => void;
  const s = setup({ ask: async () => new Promise(r => { answer = r; }) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval"); s.advance(3_600_000);
  const refreshed: string[] = [];
  s.token(async (_url, init) => {
    refreshed.push((init!.body as URLSearchParams).get("refresh_token")!);
    return refreshed.length === 1 ? Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" }) : Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  const pending = s.service.request(caller, id, "todo.lists.create", { displayName: "After approval" }, undefined, "rotate");
  await s.service.request(caller, id, "todo.lists.list", {});
  answer("approved"); await pending;
  expect(refreshed).toEqual(["private-refresh"]);
  expect(new Headers(s.calls.at(-1)!.init!.headers).get("authorization")).toBe("Bearer rotated-access");
  expect(s.service.list("home").connections[0]!.needsReconnect).toBe(false);
});
function setup(approval?: ConnectorWriteApproval, gate?: CallerGate) {
  let now = 1_000_000, refreshes = 0, identity = "account-1";
  const calls: { url: string; init?: RequestInit }[] = [];
  let api: MicrosoftFetch = async () => Response.json({ value: [] });
  let token: MicrosoftFetch = async (_url, init) => {
    if ((init!.body as URLSearchParams).get("grant_type") === "refresh_token") refreshes++;
    return Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
  };
  const fetcher: MicrosoftFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/devicecode")) return Response.json({ device_code: "private-device", user_code: "ABCD-EFGH", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 5 });
    if (String(url).endsWith("/token")) return token(url, init);
    if (String(url).includes("/me?$select=")) return Response.json({ id: identity, mail: `${identity}@example.com`, displayName: "Owner" });
    return api(url, init);
  };
  const house: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as any }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
  const store = new SqliteStore(":memory:");
  const writes = new ConnectorWrites(store, approval);
  /** Each bot's live incarnation, by name (none unless a test sets one). */
  const lives = new Map<string, string>();
  const service = new MicrosoftConnectors(store, { client: { id: "client-id" }, fetcher, now: () => now, writes, incarnation: (c) => lives.get(c.pet), gate, bindings: recordedBindings(store, (_house, pet) => lives.get(pet)) });
  service.setHouses([house, { ...house, name: "other" }]);
  const advance = (ms = 5000) => { now += ms; };
  const begin = (write = false) => service.begin("home", { pets: ["alice"], write }, "session");
  const connect = async (write = false) => { const p = await begin(write); advance(); await service.poll("home", p.id, "session"); return service.list("home").connections.at(-1)!.id; };
  return { lives, writes, service, store, house, calls, begin, connect, advance, refreshes: () => refreshes, api: (f: MicrosoftFetch) => { api = f; }, token: (f: MicrosoftFetch) => { token = f; }, identity: (s: string) => { identity = s; } };
}

test("device enrollment asks for least privilege, no secret or callback; device code and tokens stay on host", async () => {
  const s = setup(), p = await s.begin();
  expect(p.userCode).toBe("ABCD-EFGH");
  expect(p.verificationUri).toBe("https://login.microsoft.com/device");
  expect(JSON.stringify(p)).not.toContain("private-");
  const params = s.calls[0]!.init!.body as URLSearchParams;
  expect(params.get("scope")).toBe("offline_access User.Read Tasks.Read");
  expect(params.has("client_secret")).toBe(false);
  expect(params.has("redirect_uri")).toBe(false);
  s.advance(); await s.service.poll("home", p.id, "session");
  const exchange = s.calls.find(c => c.url.endsWith("/token"))!.init!.body as URLSearchParams;
  expect(exchange.get("device_code")).toBe("private-device");
  expect(exchange.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
  expect(JSON.stringify(s.service.list("home"))).not.toContain("private-");
});

test("enrollment is session/workspace bound, expires, and cannot be replayed", async () => {
  const s = setup(), p = await s.begin(); s.advance();
  await expect(s.service.poll("home", p.id, "wrong-session")).rejects.toThrow("does not match");
  await expect(s.service.poll("other", p.id, "session")).rejects.toThrow("does not match");
  expect(() => s.service.cancel("other", p.id, "session")).toThrow();
  await s.service.poll("home", p.id, "session");
  await expect(s.service.poll("home", p.id, "session")).rejects.toThrow();
  const expired = await s.begin(); s.advance(901_000);
  await expect(s.service.poll("home", expired.id, "session")).rejects.toThrow("expired");
});

test("server enforces polling interval and slow_down even if clients hammer poll", async () => {
  const s = setup(), p = await s.begin();
  expect(await s.service.poll("home", p.id, "session")).toEqual({ status: "pending", interval: 5 });
  expect(s.calls.filter(c => c.url.endsWith("/token"))).toHaveLength(0);
  s.token(async () => Response.json({ error: "slow_down", error_description: "private-device" }, { status: 400 }));
  s.advance(); expect(await s.service.poll("home", p.id, "session")).toEqual({ status: "pending", interval: 10 });
  s.advance(); await s.service.poll("home", p.id, "session");
  expect(s.calls.filter(c => c.url.endsWith("/token"))).toHaveLength(1);
});

test("single-flight polling, cancellation and reconciliation cannot save a late token", async () => {
  const s = setup(), p = await s.begin(); s.advance();
  let resolve!: (r: Response) => void;
  s.token(async () => new Promise(r => { resolve = r; }));
  const polling = s.service.poll("home", p.id, "session");
  expect((await s.service.poll("home", p.id, "session")).status).toBe("pending");
  expect(s.calls.filter(c => c.url.endsWith("/token"))).toHaveLength(1);
  s.service.cancel("home", p.id, "session");
  resolve(Response.json({ access_token: "private-late", refresh_token: "private-refresh", scope: "Tasks.Read" }));
  await expect(polling).rejects.toThrow();
  expect(s.service.list("home").connections).toEqual([]);
  const next = await s.begin(); s.service.setHouses([{ ...s.house, pets: [] }]);
  await expect(s.service.poll("home", next.id, "session")).rejects.toThrow();
});

test("denied consent and provider errors are sanitized", async () => {
  const s = setup(), p = await s.begin(); s.advance();
  s.token(async () => Response.json({ error: "authorization_declined", error_description: "private-device private-access" }, { status: 400 }));
  await expect(s.service.poll("home", p.id, "session")).rejects.toThrow("declined");
  await expect(s.service.poll("home", p.id, "session")).rejects.not.toThrow("private-");
});

test("a bot disabled, held back and enabled again keeps its binding through every reload; deleted, it loses it", async () => {
  const s = setup(), id = await s.connect();
  const off = (...names: string[]) => [{ ...s.house, pets: s.house.pets.map(p => names.includes(p.name) ? { ...p, enabled: false } : p) }, { ...s.house, name: "other" }];
  const heldBack = [{ ...s.house, pets: s.house.pets.filter(p => p.name !== "alice" && p.name !== "worker") }, { ...s.house, name: "other" }];
  const bound = () => s.service.list("home").connections.find(c => c.id === id)!.pets;
  s.service.setHouses(off("alice"));
  expect(s.service.accounts(caller)).toEqual([]);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toEqual([]);
  s.service.setHouses(off("alice"));
  expect(bound()).toEqual(["alice"]);
  // Held back by a reload (not placed): still bound, still no access.
  s.service.setHouses(heldBack);
  expect(bound()).toEqual(["alice"]);
  expect(s.service.accounts(caller)).toEqual([]);
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual(["alice"]);
  expect(s.service.accounts(caller)).toHaveLength(1);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toHaveLength(1);
  // The owner's edit while it is disabled keeps it, and adds another bot; a disabled bot is not newly bound.
  s.service.setHouses(off("alice"));
  expect(s.service.setPets("home", id, ["alice", "bob"]).pets).toEqual(["alice", "bob"]);
  s.service.setHouses(off("alice", "bob"));
  expect(() => s.service.setPets("home", id, ["alice", "bob", "carol"])).toThrow("Select enabled configured bots");
  s.service.setPets("home", id, ["alice"]);
  expect(() => s.service.setPets("home", id, ["alice", "bob"])).toThrow("Select enabled configured bots");
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual(["alice"]);
  // Deleted: its binding goes, and a reload does not bring it back.
  s.service.forgetBot("home", "alice");
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(bound()).toEqual([]);
  expect(s.service.accounts(caller)).toEqual([]);
});

test("isolates houses/bots, inherits parent grants and revokes disabled bots", async () => {
  const s = setup(), id = await s.connect();
  expect(s.service.accounts(caller)).toHaveLength(1);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toHaveLength(1);
  for (const denied of [{ ...caller, pet: "bob" }, { ...caller, pet: "scout" }, { ...caller, house: "other" }]) {
    expect(s.service.accounts(denied)).toEqual([]);
    await expect(s.service.request(denied, id, "todo.lists.list", {})).rejects.toThrow("unavailable");
  }
  expect(() => s.service.setPets("home", id, ["scout"])).toThrow();
  s.service.setHouses([{ ...s.house, pets: s.house.pets.map(p => p.name === "alice" ? { ...p, enabled: false } : p) }]);
  expect(s.service.accounts({ ...caller, pet: "worker" })).toEqual([]);
});

test("connecting the same Microsoft account again cancels what waits on the connection it replaces, saying so; nothing is changed", async () => {
  const s = setup({ ask: async () => new Promise(() => {}) }), id = await s.connect(true);
  s.service.setPets("home", id, ["alice"], "approval");
  const count = s.calls.length;
  const pending = s.service.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "again-1").catch((error: Error) => error);
  await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
  await s.connect(true);
  const AGAIN = "its Microsoft To Do account was connected again, so this change was cancelled; nothing was done. Ask again.";
  // To its bot, a sentence of its own after the change's id.
  expect(String(await pending)).toContain("). Its Microsoft To Do account was connected again, so this change was cancelled; nothing was done. Ask again. Do not retry");
  expect(s.store.approvals.list()[0]).toMatchObject({ state: "cancelled", detail: AGAIN, connection: id });
  expect(s.calls.slice(count).filter((call) => call.url.includes("/todo/lists") && call.init?.method === "POST")).toEqual([]);
});

test("Reconnect keeps a bound bot that is disabled or held back now; a new connection still can't bind one", async () => {
  const s = setup();
  await s.connect();
  const disabled = [{ ...s.house, pets: s.house.pets.map(p => p.name === "alice" ? { ...p, enabled: false } : p) }, { ...s.house, name: "other" }];
  const heldBack = [{ ...s.house, pets: s.house.pets.filter(p => p.name !== "alice" && p.name !== "worker") }, { ...s.house, name: "other" }];
  for (const houses of [disabled, heldBack]) {
    s.service.setHouses(houses);
    await expect(s.service.begin("home", { pets: ["alice"] }, "session")).rejects.toThrow("Select enabled configured bots");
    await expect(s.service.begin("home", { pets: ["alice"], connection: crypto.randomUUID() }, "session")).rejects.toThrow("Connection not found");
    const p = await s.service.begin("home", { pets: ["alice", "bob"], connection: s.service.list("home").connections[0]!.id }, "session");
    s.advance();
    // A reload meanwhile keeps the sign-in: the bot is still bound to the connection it reconnects.
    s.service.setHouses(houses);
    expect((await s.service.poll("home", p.id, "session")).status).toBe("connected");
    expect(s.service.list("home").connections.map(c => c.pets)).toEqual([["alice", "bob"]]);
    s.service.setPets("home", s.service.list("home").connections[0]!.id, ["alice"]);
  }
  s.service.setHouses([s.house, { ...s.house, name: "other" }]);
  expect(s.service.accounts(caller)).toHaveLength(1);
});

test("Reconnect signed in to another account is a new connection: nothing of the one reconnected carries over", async () => {
  const s = setup(), id = await s.connect();
  s.service.setHouses([{ ...s.house, pets: s.house.pets.map(p => p.name === "alice" ? { ...p, enabled: false } : p) }, { ...s.house, name: "other" }]);
  const before = s.service.list("home").connections;
  s.identity("account-2");
  const p = await s.service.begin("home", { pets: ["alice", "bob"], connection: id }, "session");
  s.advance();
  await expect(s.service.poll("home", p.id, "session")).rejects.toThrow("Select enabled configured bots");
  expect(s.service.list("home").connections).toEqual(before);
  const again = await s.service.begin("home", { pets: ["bob"], connection: id }, "session");
  s.advance();
  expect((await s.service.poll("home", again.id, "session")).status).toBe("connected");
  expect(s.service.list("home").connections.map(c => [c.account, c.pets])).toEqual([["account-1@example.com", ["alice"]], ["account-2@example.com", ["bob"]]]);
  expect(s.service.list("home").connections[0]).toEqual(before[0]!);
});

test("a sign-in under way binds no bot deleted meanwhile, nor one made again under its name", async () => {
  const s = setup();
  s.lives.set("alice", "alice-1"); s.lives.set("bob", "bob-1");
  const p = await s.service.begin("home", { pets: ["alice", "bob"] }, "session");
  s.service.forgetBot("home", "alice"); s.lives.set("alice", "alice-2");
  s.lives.set("bob", "bob-2");
  s.advance();
  expect((await s.service.poll("home", p.id, "session")).status).toBe("connected");
  expect(s.service.list("home").connections[0]!.pets).toEqual([]);
  expect(s.service.accounts(caller)).toEqual([]);
  expect(s.service.accounts({ ...caller, pet: "bob" })).toEqual([]);
});

test("write needs explicit opt-in AND granted scope, catalog respects per-account rights", async () => {
  const s = setup(), id = await s.connect();
  expect(s.service.list("home").connections[0]!.writable).toBe(false);
  await expect(s.service.request(caller, id, "todo.tasks.create", { listId: "l", title: "Task" })).rejects.toThrow("read only");
  expect(s.service.catalog(caller).map(o => o.name)).not.toContain("todo.tasks.create");
  s.token(async () => Response.json({ access_token: "a", refresh_token: "r", scope: "Tasks.Read" }));
  await s.connect(true);
  expect(s.service.list("home").connections[0]!.writable).toBe(false);
});

test("task lifecycle uses fixed Graph URLs and exact JSON fields, including optimistic concurrency", async () => {
  const s = setup(), id = await s.connect(true);
  s.api(async () => Response.json({ id: "t" }));
  await s.service.request(caller, id, "todo.tasks.create", { listId: "l=", title: "Task", dueDateTime: { dateTime: "2026-11-13T10:00:00", timeZone: "Europe/Madrid" } });
  const create = s.calls.at(-1)!;
  expect(create.url).toBe("https://graph.microsoft.com/v1.0/me/todo/lists/l%3D/tasks");
  expect(create.init!.method).toBe("POST");
  expect(JSON.parse(String(create.init!.body))).not.toHaveProperty("listId");
  s.api(async () => new Response(null, { status: 204 }));
  const result = await s.service.request(caller, id, "todo.tasks.update", { listId: "l", taskId: "t", changes: { status: "completed" }, ifMatch: 'W/"v1"' });
  expect(result).toEqual({ trust: "external", data: { done: true } });
  expect((s.calls.at(-1)!.init!.headers as Record<string, string>)["if-match"]).toBe('W/"v1"');
  expect(JSON.parse(String(s.calls.at(-1)!.init!.body))).toEqual({ status: "completed" });
});

test("closed registry and continuation tokens cannot forward credentials, traverse resources or grow pages", () => {
  for (const name of ["https://evil.test", "__proto__", "users.list", "todo.tasks.move"]) expect(() => microsoftRequest(name, {})).toThrow();
  for (const listId of ["..", "a/b", "\\x", "x\n"]) expect(() => microsoftRequest("todo.tasks.get", { listId, taskId: "t" })).toThrow();
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", headers: { authorization: "x" } })).toThrow();
  expect(() => microsoftRequest("todo.tasks.update", { listId: "l", taskId: "t", changes: {} })).toThrow();
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", top: 500 })).toThrow();
  const url = microsoftRequest("todo.tasks.list", { listId: "l" }).url;
  const next = "https://graph.microsoft.com/v1.0/me/todo/lists/l/tasks?$top=20&$skiptoken=abc%2Bdef";
  const data = microsoftPage({ value: [], "@odata.nextLink": next }, url) as { nextPageToken: string };
  expect(microsoftRequest("todo.tasks.list", { listId: "l", pageToken: data.nextPageToken }).url.toString()).toBe(next);
  for (const bad of ["https://evil.test/v1.0/me/todo/lists/l/tasks", "https://graph.microsoft.com/v1.0/users", next + "&access_token=secret", next.replace("$top=20", "$top=500"), next.replace("/lists/l/", "/lists/other/")]) {
    expect(() => microsoftRequest("todo.tasks.list", { listId: "l", pageToken: Buffer.from(bad).toString("base64url") })).toThrow();
  }
  // What a bot got wrong reaches it (HouseholdError), named; a token that is no URL at all is refused the same way.
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", pageToken: Buffer.from(next.replace("$top=20", "$top=500")).toString("base64url") })).toThrow(new HouseholdError("Invalid Microsoft page size"));
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", pageToken: "not-a-url" })).toThrow(new HouseholdError("Invalid Microsoft page token"));
  expect(() => microsoftRequest("todo.lists.nope", {})).toThrow(HouseholdError);
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", top: 500 })).toThrow(HouseholdError);
});

test("refresh is single-flight, persists rotated refresh token, revocation requests reconnect", async () => {
  const s = setup(), id = await s.connect(true); s.advance(3600_000);
  await Promise.all([s.service.request(caller, id, "todo.lists.list", {}), s.service.request(caller, id, "todo.tasks.list", { listId: "l" })]);
  expect(s.refreshes()).toBe(1);
  s.advance(3600_000);
  s.token(async () => Response.json({ error: "invalid_grant", error_description: "private-refresh" }, { status: 400 }));
  await expect(s.service.request(caller, id, "todo.lists.list", {})).rejects.toThrow("revoked");
  expect(s.service.list("home").connections[0]!.needsReconnect).toBe(true);
});

test("refresh cannot resurrect a disconnected account or silently retain write after scope downgrade", async () => {
  const s = setup(), id = await s.connect(true); s.advance(3600_000);
  s.token(async () => Response.json({ access_token: "a2", refresh_token: "r2", scope: "Tasks.Read" }));
  await expect(s.service.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" })).rejects.toThrow("read only");
  expect(s.store.get("house.connectors.microsoft.v1")).toContain("r2");
  s.advance(3600_000);
  let resolve!: (r: Response) => void;
  s.token(async () => new Promise(r => { resolve = r; }));
  const reading = s.service.request(caller, id, "todo.lists.list", {});
  s.service.disconnect("home", id);
  resolve(Response.json({ access_token: "late", refresh_token: "resurrected", scope: "Tasks.Read" }));
  await expect(reading).rejects.toThrow();
  expect(s.store.get("house.connectors.microsoft.v1")).toBe("[]");
});

test("grant removal cancels in-flight reads even when upstream ignores abort", async () => {
  const s = setup(), id = await s.connect();
  let resolve!: (r: Response) => void;
  s.api(async () => new Promise(r => { resolve = r; }));
  const reading = s.service.request(caller, id, "todo.lists.list", {});
  await new Promise(r => setTimeout(r, 0));
  s.service.setPets("home", id, ["bob"]);
  resolve(Response.json({ value: ["private task"] }));
  await expect(reading).rejects.toThrow();
});

test("uncertain writes are never retried; throttling and concurrency errors have actionable messages", async () => {
  const s = setup(), id = await s.connect(true);
  s.api(async () => { throw new Error("private-access"); });
  const before = s.calls.length;
  await expect(s.service.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" })).rejects.toThrow("may have happened");
  expect(s.calls.length - before).toBe(1);
  s.api(async () => Response.json({ error: { message: "private" } }, { status: 429, headers: { "retry-after": "12" } }));
  await expect(s.service.request(caller, id, "todo.lists.list", {})).rejects.toThrow("12 seconds");
  s.api(async () => new Response(null, { status: 412 }));
  await expect(s.service.request(caller, id, "todo.tasks.update", { listId: "l", taskId: "t", changes: { title: "T" } })).rejects.toThrow("changed");
  await expect(microsoftText(new Response("x".repeat(500)), 100)).rejects.toThrow("too large");
});

test("separate accounts coexist, reconnect replaces only that account, house removal deletes tokens", async () => {
  const s = setup(), first = await s.connect();
  s.identity("account-2"); const second = await s.connect(true);
  s.identity("account-1"); await s.connect(true);
  const accounts = s.service.list("home").connections;
  expect(accounts).toHaveLength(2);
  expect(accounts.some(c => c.id === first)).toBe(false);
  expect(accounts.some(c => c.id === second)).toBe(true);
  s.service.setHouses([]); s.service.setHouses([s.house]);
  expect(s.service.list("home").connections).toEqual([]);
});

test("owner API exposes only user code; tool namespace and schemas are discoverable without secrets", async () => {
  const s = setup(), route = microsoftConnectorRoutes(s.service), url = "http://127.0.0.1:7777/api/houses/home/connectors/microsoft";
  const start = await route(new Request(`${url}/authorize`, { method: "POST", body: JSON.stringify({ pets: ["alice"], write: true }) }));
  expect(start!.headers.get("cache-control")).toBe("no-store");
  const p = await start!.json(); s.advance();
  const result = await route(new Request(`${url}/poll`, { method: "POST", body: JSON.stringify({ id: p.id }) }));
  expect(await result!.json()).toEqual({ status: "connected" });
  expect(await (await route(new Request(url)))!.text()).not.toContain("private-");
  const tools = microsoftConnectorTools(s.service);
  expect(tools.map(t => t.name)).toEqual(["household_connectors_microsoft_accounts", "household_connectors_microsoft_operations", "household_connectors_microsoft_request"]);
  expect(tools.every(t => !t.available!({ ...caller, pet: "scout" }))).toBe(true);
  expect(await tools[1]!.call(caller, {})).toContain("todo.tasks.create");
  expect(await tools[0]!.call(caller, {})).not.toContain("private-");
});


test("Graph continuations accept equivalent escaped IDs but always keep bounded page size", () => {
  const token = Buffer.from("https://graph.microsoft.com/v1.0/me/todo/lists/AQ==/tasks?$skiptoken=next").toString("base64url");
  const request = microsoftRequest("todo.tasks.list", { listId: "AQ==", pageToken: token });
  expect(request.url.pathname).toBe("/v1.0/me/todo/lists/AQ%3D%3D/tasks");
  expect(request.url.searchParams.get("$top")).toBe("20");
});

test("plain-text task bodies become escaped HTML on create and update", () => {
  const create = microsoftRequest("todo.tasks.create", { listId: "l", title: "T", body: { content: "<script>&\nsecond" } });
  expect(JSON.parse(create.init.body!).body).toEqual({ contentType: "html", content: "<div>&lt;script&gt;&amp;<br>second</div>" });
  const update = microsoftRequest("todo.tasks.update", { listId: "l", taskId: "t", changes: { body: { content: "a < b", contentType: "text" } } });
  expect(JSON.parse(update.init.body!).body.content).toBe("<div>a &lt; b</div>");
});

test("the OAuth client is Household's own unless the environment names another (a source build's)", () => {
  expect(microsoftClient({}).id).toBe("db38d3fa-318d-4940-910f-56e7cf1506be");
  expect(microsoftClient({ HOUSEHOLD_MICROSOFT_CLIENT_ID: "my-id" })).toEqual({ id: "my-id" });
});

test("approved To Do changes end as they did: a refusal Microsoft guarantees had no effect (4xx) failed, stopped after the token and before any byte failed, another account signed in cancelled; nothing sent in the last two", async () => {
  for (const scene of ["refused", "stopped", "other account"] as const) {
    let answer!: (value: "approved") => void;
    const s = setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) }), id = await s.connect(true);
    s.service.setPets("home", id, ["alice"], "approval");
    const call = s.service.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, `c-${scene.length}`);
    void call.catch(() => {});
    await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
    const posts = () => s.calls.filter((each) => each.url.endsWith("/todo/lists") && each.init?.method === "POST").length;
    if (scene === "refused") s.api(async () => Response.json({ error: { code: "invalidRequest" } }, { status: 400 }));
    if (scene === "stopped") {
      // Its token fetched again, slowly; Household stops the connector meanwhile.
      s.advance(3600_000);
      s.token(async () => { s.service.stop(); return Response.json({ access_token: "new-access", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" }); });
    }
    if (scene === "other account") {
      const items = JSON.parse(s.store.get("house.connectors.microsoft.v1")!) as { subject: string }[];
      s.store.set("house.connectors.microsoft.v1", JSON.stringify(items.map((item) => ({ ...item, subject: "another-account" }))));
    }
    answer("approved");
    await expect(call).rejects.toThrow();
    const [record] = s.store.approvals.list();
    expect({ scene, state: record!.state }).toEqual({ scene, state: scene === "other account" ? "cancelled" : "failed" });
    if (scene !== "refused") expect(posts()).toBe(0);
    if (scene === "other account") expect(record!.detail).toContain("signed in to another account");
  }
});

test("an approved To Do change stopped after its token and before its request goes out is not done (failed), never may-have-happened", async () => {
  const s = setup(), id = await s.connect(true);
  const descriptor = MICROSOFT_APPROVAL_OPERATIONS.find((each) => each.id === "todo.lists.create")!;
  const executorOf = Reflect.get(s.service, "executorOf") as (descriptor: ApprovalOperationDescriptor) => ApprovalExecutor;
  const executor = executorOf.call(s.service, descriptor);
  const subject = (JSON.parse(s.store.get("house.connectors.microsoft.v1")!) as { subject: string }[])[0]!.subject;
  const context = { id: "r-1", house: "home", agent: "alice", connection: id, accountId: subject, account: "account-1@example.com" };
  const stopped = AbortSignal.abort();
  const posts = s.calls.length;
  const outcome = await executor.execute(context, { displayName: "New list" }, [], stopped).then(() => "done", (error: unknown) => error);
  expect(outcome).toBeInstanceOf(NotDone);
  expect(s.calls.slice(posts).some((each) => each.url.endsWith("/todo/lists"))).toBe(false);
});

test("N1, M6: every write (a new connection, an access edit, a reconnect, a refresh) leaves Microsoft's list as v0.21 and v0.20 read it, bound to no bot; a restart keeps every binding; a write of real names throws, nothing written", async () => {
  const s = setup();
  const placed = s.house.pets;
  const first = await s.connect(true);
  expectOlderReadersBindNoBot(s.store, "microsoft", placed);
  s.service.setPets("home", first, ["alice", "bob"], "approval");
  expectOlderReadersBindNoBot(s.store, "microsoft", placed);
  const again = await s.service.begin("home", { pets: ["alice", "bob"], write: true, writePolicy: "approval", connection: first }, "session");
  s.advance();
  await s.service.poll("home", again.id, "session");
  const second = s.service.list("home").connections.at(-1)!.id;
  expect(second).not.toBe(first);
  expectOlderReadersBindNoBot(s.store, "microsoft", placed);
  s.advance(4 * 3600_000);
  await s.service.request(caller, second, "todo.lists.list", {});
  expect(s.refreshes()).toBe(1);
  expectOlderReadersBindNoBot(s.store, "microsoft", placed);
  expect(restartedBots(s.store, [s.house], "microsoft", (_house, pet) => s.lives.get(pet))).toEqual({ adopted: 0, bots: { [second]: ["alice", "bob"] } });
  const raw = unmarked(s.store, "microsoft", ["alice"]);
  expect(() => s.service.setHouses([s.house])).toThrow("Household was about to store the bots or access of a microsoft connection in its list (an entry names bots); nothing was written");
  expect(s.store.get("house.connectors.microsoft.v1")).toBe(raw);
});
