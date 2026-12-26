import { afterEach, expect, setSystemTime, test } from "bun:test";
import { z } from "zod";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { ConnectorWriteApproval } from "../../src/app/connector-writes";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { asSentence } from "../../src/core/approvals";
import { HouseholdError } from "../../src/core/errors";
import { pinOf } from "../../src/core/approval-records";
import { scanLine, scanPluginFolder } from "../../src/infra/plugin-sources";
import { microsoftClient, microsoftText } from "../../src/plugins/microsoft/client.ts";
import { microsoftPage } from "../../src/plugins/microsoft/operations.ts";
import { waitFor } from "../helpers";
import { expectOlderReadersBindNoBot, restartedBots, unmarked } from "../app/connector-list-fixtures";
import { DEVICE_URL, HOME, MICROSOFT, microsoftKit, TOKEN_URL, type MicrosoftKit, type MicrosoftKitOptions } from "./microsoft-kit";

/*
 * Microsoft To Do as a bundled plugin (P4.9): the suite of its connector from before it was a plugin, ported onto the
 * plugin in core's frame, with Microsoft faked under `ctx.net` (test/plugins/microsoft-kit.ts). What is Microsoft's own
 * is here: its device sign-in's provider steps (the code, the pace Microsoft sets, its scopes), its reads (Graph's pages
 * as checked page tokens), its changes and the outcomes Microsoft's answers mean, its tokens (refreshed once, rotated, kept
 * fail-closed in its list), and that nothing it keeps ever holds a token or a device code. The frame around it (bindings,
 * the pipeline, the cards, the pins, the device flow's frame) is core's, tested on its own
 * (test/app/plugin-connectors.test.ts); what is checked of it here is that Microsoft To Do, through it, does what it did.
 */

const caller = { house: "home", pet: "alice" };
const kits: MicrosoftKit[] = [];
afterEach(async () => { setSystemTime(); for (const kit of kits.splice(0)) await kit.stop(); await Bun.sleep(0); });
async function setup(approval?: ConnectorWriteApproval, gate?: CallerGate, options: MicrosoftKitOptions = {}) {
  const kit = await microsoftKit({ ...options, ...(approval ? { approval } : {}), ...(gate ? { gate } : {}) });
  kits.push(kit);
  return kit;
}
const accounts = (k: MicrosoftKit, who = caller) => k.tool(who, "accounts") as Promise<{ id: string; account: string; services: string[]; writable: string[]; access: string; needsReconnect?: true }[]>;
const pendingRecords = (k: MicrosoftKit) => k.store.approvals.list().filter((record) => record.state === "pending");
const posts = (k: MicrosoftKit, path = "/todo/lists") => k.microsoft.calls.filter((each) => each.url.endsWith(path) && each.method === "POST");
/** Time moved on by `ms` (the plugin's pace and Household's flows go by the clock). */
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

// ---- the device sign-in ----------------------------------------------------------------------------------------------

test("device sign-in asks for least privilege, with no secret or callback; the owner is shown the code and Microsoft's page, the device code and tokens stay on the host", async () => {
  const k = await setup();
  const view = await k.begin();
  expect([view.flow, view.userCode, view.verificationUri, view.interval]).toEqual(["device", "ABCD-EFGH", "https://login.microsoft.com/device", 5]);
  expect(JSON.stringify(view)).not.toContain("private-");
  const params = new URLSearchParams(k.microsoft.calls.find((call) => call.url === DEVICE_URL)!.text);
  expect([params.get("client_id"), params.get("scope")]).toEqual(["client-id", "offline_access User.Read Tasks.Read"]);
  expect(params.has("client_secret")).toBe(false);
  expect(params.has("redirect_uri")).toBe(false);
  expect((await k.settled(view.id)).status).toBe("connected");
  const exchange = new URLSearchParams(k.microsoft.tokens("urn:ietf:params:oauth:grant-type:device_code")[0]!.text);
  expect([exchange.get("device_code"), exchange.get("client_id")]).toEqual(["private-device", "client-id"]);
  // Nothing of it in what the admin, the CLI or a bot reads, nor in any line Household wrote.
  expect(await (await k.frame.routes(new Request("http://127.0.0.1:7777/api/houses/home/connectors/microsoft")))!.text()).not.toContain("private-");
  expect(JSON.stringify(await k.flow(view.id))).not.toContain("private-");
  expect(JSON.stringify(await accounts(k))).not.toContain("private-");
  expect(k.lines.join("\n")).not.toContain("private-");
  expect(k.host.redactMarked("device private-device, token private-access, refresh private-refresh")).not.toMatch(/private-/);
});

test("the code is the owner's alone: another session or workspace can't read or cancel the sign-in; once connected, it can't be used again", async () => {
  const k = await setup();
  k.microsoft.entered = () => Response.json({ error: "authorization_pending" }, { status: 400 });
  const view = await k.begin("home", ["alice"], "disabled", undefined, "dashboard-session");
  // The flow as another session asks for it (the CLI's, here), or another workspace: refused, the code never shown.
  for (const house of ["home", "other"]) {
    await expect(k.frame.routes(new Request(`http://127.0.0.1:7777/api/houses/${house}/connectors/microsoft/flows/${view.id}`))).rejects.toThrow("No such sign-in");
    await expect(k.cancel(view.id, house)).rejects.toThrow("No such sign-in");
  }
  k.microsoft.entered = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.Read" });
  later(6_000);
  await waitFor(() => k.frame.connectionsIn("microsoft", "home").length === 1);
  // The handle the plugin gave Household, forgotten once connected: polled again (as a replay would) it is refused, and
  // nothing is asked of Microsoft; its device code's redaction slot was let go.
  expect(k.recorded.handles).toHaveLength(1);
  const [handle] = k.recorded.handles;
  expect(k.recorded.released).toContain(`microsoft/device/${handle}`);
  const before = k.microsoft.calls.length;
  const contribution = k.kind().contribution!;
  await expect(contribution.flows.device!.poll!(handle!, new AbortController().signal)).rejects.toThrow("ended");
  await expect(contribution.flows.device!.poll!("no-such-handle", new AbortController().signal)).rejects.toThrow("ended");
  expect(k.microsoft.calls).toHaveLength(before);
});

test("a sign-in cancelled before the code is entered lets its device code go at once; its handle polls nothing", async () => {
  const k = await setup();
  k.microsoft.entered = () => Response.json({ error: "authorization_pending" }, { status: 400 });
  const view = await k.begin();
  await waitFor(() => k.microsoft.tokens("urn:ietf:params:oauth:grant-type:device_code").length === 1);
  const [handle] = k.recorded.handles;
  expect((await k.cancel(view.id))!.status).toBe(200);
  expect(k.recorded.released).toContain(`microsoft/device/${handle}`);
  const before = k.microsoft.calls.length;
  await expect(k.kind().contribution!.flows.device!.poll!(handle!, new AbortController().signal)).rejects.toThrow("ended");
  expect(k.microsoft.calls).toHaveLength(before);
});

test("a write operation never goes out as a read, whatever calls it: refused, nothing sent to Microsoft", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  const contribution = k.kind().contribution!;
  const subject = k.stored()[0]!.subject as string;
  const before = k.microsoft.calls.length;
  for (const operation of ["todo.lists.create", "todo.tasks.delete"]) {
    const params = operation === "todo.lists.create" ? { displayName: "Sneaky" } : { listId: "l", taskId: "t" };
    const call = { caller: { house: "home", bot: "alice", agent: "alice", role: "bot" as const }, connection: id, accountId: subject, signal: new AbortController().signal };
    await expect(contribution.read(call, operation, params)).rejects.toThrow(`${operation} is a change: it goes through its approval`);
  }
  expect(k.microsoft.calls).toHaveLength(before);
});

test("Microsoft's pace holds however often Household asks: pending answers wait the interval, slow_down slows it, Retry-After is honored", async () => {
  const k = await setup();
  let answer: () => Response = () => Response.json({ error: "authorization_pending", error_description: "private-device" }, { status: 400 });
  k.microsoft.entered = () => answer();
  const view = await k.begin();
  const exchanges = () => k.microsoft.tokens("urn:ietf:params:oauth:grant-type:device_code").length;
  await waitFor(() => exchanges() === 1);
  // Household polls every few milliseconds here: the plugin asks Microsoft again only after its interval (5 s).
  await Bun.sleep(60);
  expect(exchanges()).toBe(1);
  answer = () => Response.json({ error: "slow_down" }, { status: 400 });
  later(5_500);
  await waitFor(() => exchanges() === 2);
  // Slowed down to 10 s: 6 s later nothing is asked, 11 s later it is.
  later(6_000);
  await Bun.sleep(60);
  expect(exchanges()).toBe(2);
  answer = () => Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": "30" } });
  later(5_000);
  await waitFor(() => exchanges() === 3);
  later(11_000);
  await Bun.sleep(60);
  expect(exchanges()).toBe(3);
  answer = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.Read" });
  later(20_000);
  expect((await k.settled(view.id)).status).toBe("connected");
  expect(exchanges()).toBe(4);
});

test("a sign-in cancelled while its token request is under way keeps nothing, however late Microsoft answers", async () => {
  const k = await setup();
  let resolve!: (response: Response) => void;
  k.microsoft.entered = () => new Promise((r) => { resolve = r; });
  const view = await k.begin();
  await waitFor(() => resolve !== undefined);
  expect((await k.cancel(view.id))!.status).toBe(200);
  resolve(Response.json({ access_token: "private-late", refresh_token: "private-refresh", scope: "Tasks.Read" }));
  await Bun.sleep(30);
  expect(k.stored()).toEqual([]);
  expect(k.frame.connectionsIn("microsoft", "home")).toEqual([]);
  expect(k.microsoft.calls.some((call) => call.url.includes("/v1.0/me?"))).toBe(false);
});

test("a code not entered in time ends the sign-in; denied consent and provider errors are told in Household's words, never Microsoft's", async () => {
  const k = await setup();
  k.microsoft.entered = () => Response.json({ error: "authorization_pending" }, { status: 400 });
  k.microsoft.device = () => Response.json({ device_code: "private-device", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 60, interval: 5 });
  const expiring = await k.begin();
  later(61_000);
  const expired = await k.settled(expiring.id);
  expect([expired.status, expired.error]).toEqual(["failed", "The code was not entered in time: start again for a new one"]);
  setSystemTime();
  k.microsoft.entered = () => Response.json({ error: "authorization_declined", error_description: "private-device private-access" }, { status: 400 });
  const declined = await k.settled((await k.begin()).id);
  expect(declined.status).toBe("failed");
  expect(declined.error).toContain("declined");
  expect(declined.error).not.toContain("private-");
  // A device start Microsoft answers oddly (a page elsewhere, no code): refused before the owner sees anything.
  for (const odd of [{ verification_uri: "https://evil.example/device" }, { user_code: "" }, { device_code: 7 }]) {
    k.microsoft.device = () => Response.json({ device_code: "private-device", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 900, interval: 5, ...odd });
    await expect(k.begin()).rejects.toThrow("Could not start Microsoft sign-in");
  }
});

test("asking for changes requests Tasks.ReadWrite, and the access chosen is the binding's; a grant of reading only leaves the account read only", async () => {
  const k = await setup();
  const id = await k.connect("approval");
  expect(new URLSearchParams(k.microsoft.calls.find((call) => call.url === DEVICE_URL)!.text).get("scope")).toBe("offline_access User.Read Tasks.ReadWrite");
  expect(await accounts(k)).toEqual([{ id, account: "account-1@example.com", services: ["tasks"], writable: ["tasks"], access: "approval" }]);
  k.microsoft.entered = () => Response.json({ access_token: "a", refresh_token: "r", scope: "Tasks.Read" });
  k.microsoft.identity = "account-2";
  const readOnly = await k.connect("auto");
  expect(k.frame.connectionsIn("microsoft", "home").find((each) => each.id === readOnly)!.writable).toEqual([]);
  await expect(k.request(caller, readOnly, "todo.tasks.create", { listId: "l", title: "Task" })).rejects.toThrow("tasks can't be changed");
  // No task permission at all: no connection.
  k.microsoft.entered = () => Response.json({ access_token: "a", refresh_token: "r", scope: "User.Read" });
  expect((await k.settled((await k.begin()).id)).status).toBe("failed");
});

test("a copy whose OAuth client is named empty can't begin a sign-in, and says why; Household's own client is used unless the environment names another", async () => {
  expect(microsoftClient({}).id).toBe("db38d3fa-318d-4940-910f-56e7cf1506be");
  expect(microsoftClient({ HOUSEHOLD_MICROSOFT_CLIENT_ID: "my-id" })).toEqual({ id: "my-id" });
  const k = await setup(undefined, undefined, { hostEnv: { HOUSEHOLD_MICROSOFT_CLIENT_ID: "" } });
  await expect(k.begin()).rejects.toThrow("Microsoft sign-in isn't set up");
  expect(k.microsoft.calls).toEqual([]);
});

// ---- bots, access and the account's changes --------------------------------------------------------------------------

test("modes gate changes and cancel a waiting change when access changes; read only refuses before anything is asked of Microsoft", async () => {
  let answer!: (v: "approved") => void, cards = 0;
  const k = await setup({ ask: async () => { cards++; return new Promise((r) => { answer = r; }); } });
  const id = await k.connect("auto");
  k.share(id, ["alice"], "approval");
  const count = k.microsoft.calls.length;
  const pending = k.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "create-1");
  await waitFor(() => cards === 1);
  expect(k.microsoft.calls).toHaveLength(count);
  answer("approved"); await pending;
  expect(k.microsoft.calls).toHaveLength(count + 1);
  const cancelled = k.request(caller, id, "todo.lists.create", { displayName: "Another" }, undefined, "create-2");
  await waitFor(() => cards === 2);
  k.share(id, ["alice"], "disabled");
  await expect(cancelled).rejects.toThrow("cancelled");
  answer("approved");
  expect(k.microsoft.calls).toHaveLength(count + 1);
  expect((await accounts(k))[0]!.writable).toEqual([]);
  await expect(k.request(caller, id, "todo.lists.create", { displayName: "Blocked" })).rejects.toThrow("read only");
  expect(k.microsoft.calls).toHaveLength(count + 1);
  k.share(id, ["alice"], "auto");
  await k.request(caller, id, "todo.lists.create", { displayName: "Automatic" });
  expect([cards, posts(k).length]).toEqual([2, 2]);
});

test("a bot revoked while its approval is pending: the owner's approval executes nothing, and it reads nothing more until admitted again", async () => {
  let answer!: (v: "approved") => void;
  const revocations = new Revocations();
  const k = await setup({ ask: async () => new Promise((r) => { answer = r; }) }, revocations);
  const id = await k.connect("approval");
  const count = k.microsoft.calls.length;
  const pending = k.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "create-1");
  await waitFor(() => answer !== undefined);
  revocations.revoke([caller]);
  answer("approved");
  await expect(pending).rejects.toThrow();
  expect(k.microsoft.calls).toHaveLength(count);
  await expect(k.request(caller, id, "todo.lists.list", {})).rejects.toThrow();
  revocations.lift([caller]);
  expect(await accounts(k)).toHaveLength(1);
});

test("isolates workspaces and bots; a sideworker uses its parent's current access, a scout never any", async () => {
  const k = await setup();
  const id = await k.connect();
  expect(await accounts(k)).toHaveLength(1);
  expect(await accounts(k, { ...caller, pet: "worker" })).toHaveLength(1);
  for (const denied of [{ ...caller, pet: "bob" }, { ...caller, house: "other" }]) {
    expect(await accounts(k, denied)).toEqual([]);
    await expect(k.request(denied, id, "todo.lists.list", {})).rejects.toThrow("unavailable");
  }
  await expect(k.request({ ...caller, pet: "scout" }, id, "todo.lists.list", {})).rejects.toThrow("Connectors aren't available to you");
  expect(() => k.share(id, ["scout"])).toThrow("configured bots");
  k.place([{ ...HOME, pets: HOME.pets.map((p) => (p.name === "alice" ? { ...p, enabled: false } : p)) }, { ...HOME, name: "other" }]);
  expect(await accounts(k, { ...caller, pet: "worker" })).toEqual([]);
});

test("an approval uses tokens refreshed by a read while its card waited", async () => {
  let answer!: (v: "approved") => void;
  const k = await setup({ ask: async () => new Promise((r) => { answer = r; }) });
  const id = await k.connect("approval");
  const refreshed: string[] = [];
  const pending = k.request(caller, id, "todo.lists.create", { displayName: "After approval" }, undefined, "rotate");
  await waitFor(() => answer !== undefined);
  k.expire();
  k.microsoft.refresh = (request) => {
    refreshed.push(new URLSearchParams(request.text).get("refresh_token")!);
    return refreshed.length === 1 ? Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" }) : Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  await k.request(caller, id, "todo.lists.list", {});
  answer("approved"); await pending;
  expect(refreshed).toEqual(["private-refresh"]);
  expect(k.microsoft.calls.at(-1)!.headers.authorization).toBe("Bearer rotated-access");
  expect(k.stored()[0]).toMatchObject({ accessToken: "rotated-access", refreshToken: "rotated-refresh", needsReconnect: false });
});

test("task lifecycle uses fixed Graph URLs and exact JSON fields, including optimistic concurrency", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.microsoft.api = () => Response.json({ id: "t" });
  await k.request(caller, id, "todo.tasks.create", { listId: "l=", title: "Task", dueDateTime: { dateTime: "2026-11-13T10:00:00", timeZone: "Europe/Madrid" } });
  const create = k.microsoft.calls.at(-1)!;
  expect([create.method, create.url]).toEqual(["POST", "https://graph.microsoft.com/v1.0/me/todo/lists/l%3D/tasks"]);
  expect(JSON.parse(create.text)).not.toHaveProperty("listId");
  k.microsoft.api = () => new Response(null, { status: 204 });
  const result = await k.request(caller, id, "todo.tasks.update", { listId: "l", taskId: "t", changes: { status: "completed" }, ifMatch: 'W/"v1"' });
  expect(result).toEqual({ trust: "external", data: { done: true } });
  expect(k.microsoft.calls.at(-1)!.headers["if-match"]).toBe('W/"v1"');
  expect(JSON.parse(k.microsoft.calls.at(-1)!.text)).toEqual({ status: "completed" });
});

test("reads follow Graph's pages through checked page tokens on the same collection, never a URL of a bot's", async () => {
  const k = await setup();
  const id = await k.connect();
  const next = "https://graph.microsoft.com/v1.0/me/todo/lists/l/tasks?$top=20&$skiptoken=abc%2Bdef";
  k.microsoft.api = () => Response.json({ value: [{ id: "t1" }], "@odata.nextLink": next });
  const first = await k.request(caller, id, "todo.tasks.list", { listId: "l" });
  expect(first.trust).toBe("external");
  const token = first.data.nextPageToken as string;
  expect(first.data).toEqual({ value: [{ id: "t1" }], nextPageToken: token });
  k.microsoft.api = () => Response.json({ value: [] });
  await k.request(caller, id, "todo.tasks.list", { listId: "l", pageToken: token });
  expect(k.microsoft.calls.at(-1)!.url).toBe(next);
  await expect(k.request(caller, id, "todo.tasks.list", { listId: "other", pageToken: token })).rejects.toThrow("Invalid Microsoft page token");
});

test("closed registry and continuation tokens cannot forward credentials, traverse resources or grow pages", () => {
  const { microsoftRequest } = MICROSOFT;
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
  // What a bot got wrong reaches it (Household's words), named; a token that is no URL at all is refused the same way.
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", pageToken: Buffer.from(next.replace("$top=20", "$top=500")).toString("base64url") })).toThrow(new HouseholdError("Invalid Microsoft page size"));
  expect(() => microsoftRequest("todo.tasks.list", { listId: "l", pageToken: "not-a-url" })).toThrow(new HouseholdError("Invalid Microsoft page token"));
  expect(() => microsoftRequest("todo.lists.nope", {})).toThrow(HouseholdError);
  // Graph's continuations accept equivalent escaped ids, and keep a bounded page size.
  const escaped = microsoftRequest("todo.tasks.list", { listId: "AQ==", pageToken: Buffer.from("https://graph.microsoft.com/v1.0/me/todo/lists/AQ==/tasks?$skiptoken=next").toString("base64url") });
  expect([escaped.url.pathname, escaped.url.searchParams.get("$top")]).toEqual(["/v1.0/me/todo/lists/AQ%3D%3D/tasks", "20"]);
  // Plain-text task bodies become escaped HTML on create and update.
  expect(JSON.parse(microsoftRequest("todo.tasks.create", { listId: "l", title: "T", body: { content: "<script>&\nsecond" } }).init.body!).body).toEqual({ contentType: "html", content: "<div>&lt;script&gt;&amp;<br>second</div>" });
  expect(JSON.parse(microsoftRequest("todo.tasks.update", { listId: "l", taskId: "t", changes: { body: { content: "a < b", contentType: "text" } } }).init.body!).body.content).toBe("<div>a &lt; b</div>");
});

test("refresh is single-flight and keeps the rotated refresh token; revoked, the account needs reconnecting, without Microsoft's words", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.expire();
  k.microsoft.refresh = () => Response.json({ access_token: "a2", refresh_token: "rotated-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
  await Promise.all([k.request(caller, id, "todo.lists.list", {}), k.request(caller, id, "todo.tasks.list", { listId: "l" })]);
  expect(k.microsoft.refreshes).toBe(1);
  expect(k.stored()[0]).toMatchObject({ accessToken: "a2", refreshToken: "rotated-refresh" });
  k.expire();
  k.microsoft.refresh = () => Response.json({ error: "invalid_grant", error_description: "private-refresh" }, { status: 400 });
  const error = await k.request(caller, id, "todo.lists.list", {}).catch((e: Error) => e);
  expect(String(error)).toContain("revoked");
  expect(String(error)).not.toContain("private-");
  expect(k.frame.connectionsIn("microsoft", "home")[0]!.needsReconnect).toBe(true);
  await expect(k.request(caller, id, "todo.lists.list", {})).rejects.toThrow("Reconnect this Microsoft To Do account");
});

test("a refresh can't keep changes Microsoft no longer grants, nor bring back a disconnected account's tokens", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.expire();
  k.microsoft.refresh = () => Response.json({ access_token: "a2", refresh_token: "r2", scope: "Tasks.Read" });
  const before = posts(k, "/tasks").length;
  await expect(k.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" })).rejects.toThrow("Microsoft no longer grants changes to this account");
  expect(posts(k, "/tasks")).toHaveLength(before);
  await expect(k.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" })).rejects.toThrow("tasks can't be changed");
  await k.request(caller, id, "todo.lists.list", {});
  expect(k.stored()[0]).toMatchObject({ refreshToken: "r2", writable: false });
  k.expire();
  let resolve!: (response: Response) => void;
  k.microsoft.refresh = () => new Promise((r) => { resolve = r; });
  const reading = k.request(caller, id, "todo.lists.list", {});
  await waitFor(() => resolve !== undefined);
  expect((await k.disconnect(id))!.status).toBe(200);
  resolve(Response.json({ access_token: "late", refresh_token: "resurrected", scope: "Tasks.Read" }));
  await expect(reading).rejects.toThrow();
  expect(k.store.get("house.connectors.microsoft.v1")).toBe("[]");
});

test("taking a bot off cuts its read under way off, though Microsoft ignores the abort", async () => {
  const k = await setup();
  const id = await k.connect();
  let resolve!: (response: Response) => void;
  k.microsoft.api = () => new Promise((r) => { resolve = r; });
  const reading = k.request(caller, id, "todo.lists.list", {});
  await waitFor(() => resolve !== undefined);
  k.share(id, ["bob"]);
  resolve(Response.json({ value: ["private task"] }));
  await expect(reading).rejects.toThrow();
});

test("uncertain changes are never retried; throttling and concurrency errors have actionable words; large answers are cut off", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  k.microsoft.api = () => { throw new Error("private-access"); };
  const before = k.microsoft.calls.length;
  const error = await k.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" }).catch((e: Error) => e);
  expect(String(error)).toContain("may have happened");
  expect(String(error)).not.toContain("private-");
  expect(k.microsoft.calls.length - before).toBe(1);
  k.microsoft.api = () => Response.json({ error: { message: "private" } }, { status: 429, headers: { "retry-after": "12" } });
  await expect(k.request(caller, id, "todo.lists.list", {})).rejects.toThrow("12 seconds");
  k.microsoft.api = () => new Response(null, { status: 412 });
  await expect(k.request(caller, id, "todo.tasks.update", { listId: "l", taskId: "t", changes: { title: "T" } })).rejects.toThrow("changed");
  await expect(microsoftText(new Response("x".repeat(500)), 100)).rejects.toThrow("too large");
  k.microsoft.api = () => new Response("x".repeat(300 * 1024));
  await expect(k.request(caller, id, "todo.lists.list", {})).rejects.toThrow("Microsoft response too large");
  k.microsoft.api = () => Response.json({ error: "private-access" }, { status: 403 });
  const refused = await k.request(caller, id, "todo.lists.list", {}).catch((e: Error) => e);
  expect([String(refused).includes("Microsoft returned 403"), String(refused).includes("private-")]).toEqual([true, false]);
});

test("separate accounts coexist; connecting one again replaces only it; a removed workspace's accounts are forgotten, tokens and all", async () => {
  const k = await setup();
  const first = await k.connect();
  k.microsoft.identity = "account-2";
  const second = await k.connect("auto");
  k.share(second, ["bob"]);
  k.microsoft.identity = "account-1";
  const again = await k.connect("auto");
  expect(k.frame.connectionsIn("microsoft", "home").map((c) => [c.id, c.account, c.bots])).toEqual([[second, "account-2@example.com", ["bob"]], [again, "account-1@example.com", ["alice"]]]);
  expect(again).not.toBe(first);
  k.place([{ ...HOME, name: "other" }]);
  await waitFor(() => k.stored().length === 0);
  await expect(k.request(caller, again, "todo.lists.list", {})).rejects.toThrow();
});

test("Reconnect keeps a bound bot that is held back now; a new connection still can't bind one", async () => {
  const k = await setup();
  const id = await k.connect();
  k.place([{ ...HOME, pets: HOME.pets.filter((p) => p.name !== "alice" && p.name !== "worker") }, { ...HOME, name: "other" }]);
  await expect(k.begin("home", ["alice"])).rejects.toThrow("Select configured bots");
  await expect(k.begin("home", ["alice"], "disabled", "no-such-connection")).rejects.toThrow("Connection not found");
  const view = await k.begin("home", ["alice", "bob"], "disabled", id);
  expect((await k.settled(view.id)).status).toBe("connected");
  expect(k.frame.connectionsIn("microsoft", "home").map((c) => c.bots)).toEqual([["alice", "bob"]]);
});

test("Reconnect signed in to another account is a new connection: nothing of the one reconnected carries over", async () => {
  const k = await setup();
  const id = await k.connect();
  k.place([{ ...HOME, pets: HOME.pets.filter((p) => p.name !== "alice" && p.name !== "worker") }, { ...HOME, name: "other" }]);
  const before = k.frame.connectionsIn("microsoft", "home");
  k.microsoft.identity = "account-2";
  const done = await k.settled((await k.begin("home", ["alice", "bob"], "disabled", id)).id);
  expect(done.status).toBe("connected");
  const after = k.frame.connectionsIn("microsoft", "home");
  expect(after.map((c) => [c.account, c.bots])).toEqual([["account-1@example.com", ["alice"]], ["account-2@example.com", ["bob"]]]);
  expect(after[0]).toEqual(before[0]!);
});

test("a sign-in under way binds no bot deleted meanwhile, nor one made again under its name", async () => {
  const k = await setup();
  k.lives.set("alice", "alice-1"); k.lives.set("bob", "bob-1");
  k.microsoft.entered = () => Response.json({ error: "authorization_pending" }, { status: 400 });
  const view = await k.begin("home", ["alice", "bob"]);
  k.lives.set("alice", "alice-2"); k.lives.set("bob", "bob-2");
  k.microsoft.entered = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.Read" });
  later(6_000);
  expect((await k.settled(view.id)).status).toBe("connected");
  expect(k.frame.connectionsIn("microsoft", "home")[0]!.bots).toEqual([]);
  expect(await accounts(k)).toEqual([]);
});

test("its tools: Household's three, in Household's words with To Do's notes; operations say which ones change the account", async () => {
  const k = await setup();
  await k.connect();
  const tools = k.frame.tools("microsoft");
  expect(tools.map((t) => t.name)).toEqual(["household_connectors_microsoft_accounts", "household_connectors_microsoft_operations", "household_connectors_microsoft_request"]);
  expect(tools.every((t) => t.available!({ ...caller, pet: "scout" }) === false)).toBe(true);
  for (const tool of tools) expect(tool.description).toContain("About Microsoft To Do: Lists, tasks and checklists in Microsoft To Do");
  const catalog = await k.tool(caller, "operations") as { id: string; write?: true; service?: string }[];
  expect(catalog.map((each) => each.id)).toEqual(Object.keys(MICROSOFT.MICROSOFT_OPERATIONS));
  expect(catalog.find((each) => each.id === "todo.tasks.create")).toMatchObject({ write: true, service: "tasks" });
  expect(catalog.find((each) => each.id === "todo.tasks.list")!.write).toBeUndefined();
  expect(JSON.stringify(await k.tool(caller, "accounts"))).not.toContain("private-");
});

// ---- approved changes ------------------------------------------------------------------------------------------------

test("connecting the same Microsoft account again cancels what waits on the connection it replaces, saying so; nothing is changed", async () => {
  const k = await setup({ ask: async () => new Promise(() => {}) });
  const id = await k.connect("approval");
  const count = posts(k).length;
  const pending = k.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, "again-1").catch((error: Error) => error);
  await waitFor(() => pendingRecords(k).length === 1);
  await k.connect("approval");
  const AGAIN = "its Microsoft To Do account was connected again, so this change was cancelled; nothing was done. Ask again.";
  expect(String(await pending)).toContain(asSentence(AGAIN));
  expect(k.store.approvals.list()[0]).toMatchObject({ state: "cancelled", detail: AGAIN, connection: id });
  expect(posts(k)).toHaveLength(count);
});

test("approved To Do changes end as they did: a refusal Microsoft guarantees had no effect (4xx) failed; stopped after the token and before any byte failed; another account signed in cancelled; nothing sent in the last two", async () => {
  for (const scene of ["refused", "other account at the token", "other account"] as const) {
    let answer!: (value: "approved") => void;
    const k = await setup({ ask: async () => new Promise((resolve) => { answer = resolve; }) });
    const id = await k.connect("approval");
    const call = k.request(caller, id, "todo.lists.create", { displayName: "New list" }, undefined, `c-${scene.length}`);
    void call.catch(() => {});
    await waitFor(() => pendingRecords(k).length === 1 && answer !== undefined);
    if (scene === "refused") k.microsoft.api = () => Response.json({ error: { code: "invalidRequest" } }, { status: 400 });
    if (scene === "other account at the token") {
      // Its token fetched again; the connection signed in to another account meanwhile: nothing goes.
      k.expire();
      k.microsoft.refresh = () => {
        k.store.set("house.connectors.microsoft.v1", JSON.stringify(k.stored().map((item) => ({ ...item, subject: "another-account" }))));
        return Response.json({ access_token: "new-access", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
      };
    }
    if (scene === "other account") k.store.set("house.connectors.microsoft.v1", JSON.stringify(k.stored().map((item) => ({ ...item, subject: "another-account" }))));
    answer("approved");
    await expect(call).rejects.toThrow();
    const [record] = k.store.approvals.list();
    expect({ scene, state: record!.state }).toEqual({ scene, state: scene === "other account" ? "cancelled" : "failed" });
    if (scene !== "refused") {
      expect(posts(k)).toHaveLength(0);
      expect(record!.detail).toContain("signed in to another account");
    }
  }
});

test("an approved change stopped after its token and before its request goes out is not done (failed), never may-have-happened", async () => {
  const k = await setup();
  const id = await k.connect("auto");
  const subject = k.stored()[0]!.subject as string;
  const context = { id: "r-1", house: "home", agent: "alice", connection: id, accountId: subject, account: "account-1@example.com" };
  const descriptor = k.kind().described!.approvals.find((each) => each.id === "todo.lists.create")!;
  const built = descriptor.request({ displayName: "New list" }, "r-1", []);
  const outcome = await k.kind().contribution!.write.execute(context, { displayName: "New list" }, [], built, AbortSignal.abort()).then(() => "done", (error: unknown) => error);
  expect(outcome).toBeInstanceOf(k.contexts.at(-1)!.lib.NotDone);
  expect(posts(k)).toHaveLength(0);
});

test("a change waiting since before is pinned to the plugin's build, and sent, approved, exactly as built from its record", async () => {
  const k = await setup({ ask: async () => "approved" });
  const id = await k.connect("approval");
  k.microsoft.api = () => Response.json({ id: "l2" });
  await k.request(caller, id, "todo.tasks.create", { listId: "l", title: "Позвонить", body: { content: "a < b" }, dueDateTime: { dateTime: "2026-03-01T10:00:00", timeZone: "Europe/Madrid" } }, undefined, "pin-1");
  const [record] = k.store.approvals.list();
  expect(record!.state).toBe("done");
  const pin = pinOf(record!.data)!;
  expect([pin.plugin, pin.build]).toEqual(["microsoft", k.kind().build]);
  const descriptor = k.kind().described!.approvals.find((each) => each.id === "todo.tasks.create")!;
  const built = descriptor.request(descriptor.content.parse((JSON.parse(record!.basis!) as { content: unknown }).content), record!.id, []) as { method: string; url: string; headers: Record<string, string>; body: string };
  const sent = k.microsoft.calls.at(-1)!;
  const { authorization, ...headers } = sent.headers;
  expect({ method: sent.method, url: sent.url, headers, body: sent.text }).toEqual({ method: built.method, url: built.url, headers: built.headers, body: built.body });
  expect(authorization).toBe("Bearer private-access");
});

test("the secret scan: no token or device code is kept in any record of a change, waiting or ended", async () => {
  const k = await setup({ ask: async () => new Promise(() => {}) }, undefined, { onDisk: true });
  const id = await k.connect("approval");
  const calls = [
    k.request(caller, id, "todo.tasks.create", { listId: "l", title: "T" }, undefined, "s1"),
    k.request(caller, id, "todo.lists.update", { listId: "l", displayName: "N", ifMatch: 'W/"1"' }, undefined, "s2"),
    k.request(caller, id, "todo.checklistItems.delete", { listId: "l", taskId: "t", checklistItemId: "c" }, undefined, "s3"),
  ];
  for (const each of calls) void each.catch(() => {});
  await waitFor(() => pendingRecords(k).length === 3);
  const secrets = ["private-access", "private-refresh", "private-device"];
  const raw = () => {
    const main = new Database(k.database, { readonly: true });
    try { return JSON.stringify([...main.query("SELECT * FROM approvals").all(), ...main.query("SELECT * FROM approval_keys").all()]); } finally { main.close(); }
  };
  for (const secret of secrets) expect(raw()).not.toContain(secret);
  for (const record of k.store.approvals.list()) k.writes.cancel(caller, record.id, () => true);
  await Promise.allSettled(calls);
  for (const secret of secrets) expect(raw()).not.toContain(secret);
  for (const secret of secrets) expect(k.lines.join("\n")).not.toContain(secret);
});

test("N1, M6: every write (a new connection, an access edit, a reconnect, a refresh) leaves the list as v0.21 and v0.20 read it, bound to no bot; a restart keeps every binding; a write over an entry naming bots is refused, nothing written", async () => {
  const k = await setup();
  const placed = HOME.pets;
  const first = await k.connect("auto");
  expectOlderReadersBindNoBot(k.store, "microsoft", placed);
  k.share(first, ["alice", "bob"], "approval");
  expectOlderReadersBindNoBot(k.store, "microsoft", placed);
  const second = await k.connect("auto", "home", ["alice", "bob"], first);
  expect(second).not.toBe(first);
  expectOlderReadersBindNoBot(k.store, "microsoft", placed);
  k.expire();
  await k.request(caller, second, "todo.lists.list", {});
  expect(k.microsoft.refreshes).toBe(1);
  expectOlderReadersBindNoBot(k.store, "microsoft", placed);
  expect(restartedBots(k.store, [HOME], "microsoft")).toEqual({ adopted: 0, bots: { [second]: ["alice", "bob"] } });
  k.expire();
  const raw = unmarked(k.store, "microsoft", ["alice"]);
  await expect(k.request(caller, second, "todo.lists.list", {})).rejects.toThrow("tried to store a connection's bots or access");
  expect(k.store.get("house.connectors.microsoft.v1")).toBe(raw);
});

// ---- what moved: the write set and its descriptors -------------------------------------------------------------------

/** To Do's changes before it was a plugin (`write: true` in core's registry, v0.22): the set that must not shrink or grow. */
const WRITES_BEFORE = ["todo.lists.create", "todo.lists.update", "todo.lists.delete", "todo.tasks.create", "todo.tasks.update", "todo.tasks.delete", "todo.checklistItems.create", "todo.checklistItems.update", "todo.checklistItems.delete"];

test("write-set equality: the operations the plugin declares as changes are exactly To Do's changes before it was a plugin, each with its one descriptor at its version (the requests pinned in test/infra/fixtures)", async () => {
  const k = await setup();
  const described = k.kind().described!;
  expect(described.operations.filter((each) => each.access !== "read").map((each) => each.id).sort()).toEqual([...WRITES_BEFORE].sort());
  expect(described.operations.filter((each) => each.access === "read").map((each) => each.id).sort()).toEqual(Object.keys(MICROSOFT.MICROSOFT_OPERATIONS).filter((id) => !WRITES_BEFORE.includes(id)).sort());
  expect(described.approvals.map(({ provider, id, version, keys }) => `${provider}/${id}@${version}:${keys}`).sort()).toEqual(WRITES_BEFORE.map((id) => `connector:microsoft/${id}@1:writes`).sort());
  for (const operation of described.operations) {
    const before = MICROSOFT.MICROSOFT_OPERATIONS[operation.id as keyof typeof MICROSOFT.MICROSOFT_OPERATIONS];
    expect({ id: operation.id, service: operation.service, description: operation.description }).toEqual({ id: operation.id, service: "tasks", description: before.description });
    const json = (schema: unknown) => JSON.parse(JSON.stringify(z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }))) as unknown;
    expect({ id: operation.id, params: k.kind().schemas!.get(operation.id) }).toEqual({ id: operation.id, params: json(before.schema) });
  }
});

test("the plugin's folder passes the checks a local copy of it would be loaded under: its own files, types from the plugin API and node:crypto alone", () => {
  expect(scanPluginFolder(join(import.meta.dir, "../../src/plugins/microsoft")).map(scanLine)).toEqual([]);
});

test("its legacy grant is exactly its list and its OAuth client's variable; its ctx.kv reaches no other kind's list; its requests go to its two hosts only", async () => {
  expect(LEGACY_GRANTS.microsoft).toEqual({ kv: { keys: ["house.connectors.microsoft.v1"] }, env: ["HOUSEHOLD_MICROSOFT_CLIENT_ID"] });
  const k = await setup();
  k.store.set("house.connectors.google.v1", JSON.stringify([{ id: "g1", accessToken: "not-microsofts" }]));
  const ctx = k.contexts.at(-1)!;
  expect(() => ctx.kv!.get("house.connectors.google.v1")).toThrow();
  expect(() => ctx.kv!.set("house.connectors.google.v1", "[]")).toThrow();
  expect(() => ctx.kv!.list("house.connectors.")).toThrow();
  expect(ctx.hostEnv).toEqual({ HOUSEHOLD_MICROSOFT_CLIENT_ID: "client-id" });
  await expect(ctx.net!.fetch!("https://graph.microsoft.com.evil.example/v1.0/me")).rejects.toThrow();
  await expect(ctx.net!.fetch!("https://login.microsoft.com/device")).rejects.toThrow();
  const id = await k.connect("auto");
  await k.request(caller, id, "todo.lists.list", {});
  expect([...new Set(k.microsoft.calls.map((call) => new URL(call.url).host))].sort()).toEqual(["graph.microsoft.com", "login.microsoftonline.com"]);
  expect(k.microsoft.calls.some((call) => call.url === TOKEN_URL)).toBe(true);
});

test("a disconnected account's tokens and a finished sign-in's device code are let go (redacted an hour more), the others' kept", async () => {
  const k = await setup();
  const first = await k.connect();
  expect(k.host.redactMarked("private-device private-access")).toBe("[redacted] [redacted]");
  expect((await k.disconnect(first))!.status).toBe(200);
  expect(k.host.redactMarked("private-refresh")).toBe("[redacted]");
});
