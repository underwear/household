import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, readFileSync } from "node:fs";
import { approvalRunFile } from "../../src/infra/approval-store";
import { join } from "node:path";
import { builtDigest } from "../../src/app/plugin-connectors";
import { bundledFiles, bundledPlugins } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import { pinOf } from "../../src/core/approval-records";
import { waitFor } from "../helpers";
import { MicrosoftFake, TOKEN_URL, type Received } from "../plugins/microsoft-kit";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The upgrade to Microsoft To Do as a plugin (P4.9), from what main left: its database and its approvals' files, as
 * main's own code (Microsoft To Do in core, v0.22's records, P4.6's pins) wrote them, in a daemon of this version with
 * the bundled plugin and Microsoft faked. Nothing breaks: the connections and their tokens stay as they were, the
 * bindings too, and each change waiting for the owner is carried over under the plugin (pinned now: the descriptors are
 * the same code), is decided as before, and sends exactly the request main would have sent; a token that expired
 * meanwhile is refreshed with the refresh token main kept, and the rotated pair is kept fail-closed.
 *
 * test/fixtures/microsoft-upgrade was made by main at 7f7b288b (v0.22 + P4.6, P4.7), with the fixture's daemon
 * (household-fixture.ts) and core's MicrosoftConnectors over a fake Microsoft:
 *   - an older Household's entry (0.21: its bot and Ask me first in the list, writable), taken in at the start;
 *   - a second account signed in with a device code through the admin's routes (`authorize`, then `poll`), Full access,
 *     then Ask me first; its access token good for an hour;
 *   - the bot asked, each through its tool with a clientRequestId: a task created (its notes, due date and recurrence)
 *     and a list renamed only if unchanged (`ifMatch`) on the first, a checklist item checked and a task deleted on the
 *     second, each left waiting with its card; then the daemon stopped, the files checkpointed and vacuumed.
 * expected.json holds what main's own descriptors built for each (`descriptor.request(content, id, blobs)`), and
 * approvals.run the run that last owned the records (the state folder's lineage file: the same install upgraded). The
 * generator is kept with the slice's notes, not in the repository (it runs only against main's code).
 */

const DIR = join(import.meta.dir, "..", "fixtures", "microsoft-upgrade");
const FROM_MAIN = join(DIR, "household.db");
const BLOBS = join(DIR, "approval-blobs.db");
interface Wire { method: string; url: string; headers: Record<string, string>; body?: string }
interface Expected { id: string; operation: string; connection: string; idempotencyKey: string; lockKey: string | null; request: Wire }
const EXPECTED = (JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8")) as (Omit<Expected, "idempotencyKey"> & { clientRequestId: string })[]).map(({ clientRequestId, ...rest }) => ({ ...rest, idempotencyKey: clientRequestId }));
const WAIT = 10_000;
const FIRST = "0d3b1c2a-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SECOND = "46027b9e-203f-42ea-8ba8-dc7cd51adb1f";
const MARK = "(bots are chosen in Household 0.22 or later)";

/** What a database holds of Microsoft To Do: its list (tokens and all) and its bindings, read raw. */
function microsoft(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      list: (db.query("SELECT value FROM state WHERE key = 'house.connectors.microsoft.v1'").get() as { value: string }).value,
      bindings: db.query("SELECT provider, house, connection, account, account_id, pets, write_policy FROM connector_bindings WHERE provider = 'microsoft' ORDER BY connection").all(),
    };
  } finally { db.close(); }
}

/** Microsoft faked as the upgrade's changes need it; everything sent through `ctx.net` recorded in `received`. */
function fakeMicrosoft(received: Received[]) {
  const fake = new MicrosoftFake();
  fake.refresh = (request) => {
    received.push(request);
    return Response.json({ access_token: "rotated-second-access", refresh_token: "rotated-second-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
  };
  fake.api = (request) => {
    received.push(request);
    return request.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ id: `done-${received.length}` });
  };
  return fake;
}

const recordOf = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id))!;

test("upgrade from main's own data: Microsoft To Do's connections, tokens and bindings stay as they were; each waiting change is carried over under the bundled plugin, decided as before, and sends exactly what main would have; an expired token is refreshed with main's refresh token and kept fail-closed", async () => {
  const before = microsoft(FROM_MAIN);
  expect(EXPECTED.map((each) => each.operation)).toEqual(["todo.tasks.create", "todo.lists.update", "todo.checklistItems.update", "todo.tasks.delete"]);
  expect(EXPECTED.map((each) => each.connection)).toEqual([FIRST, FIRST, SECOND, SECOND]);
  expect(before.bindings.map((row) => (row as { connection: string }).connection)).toEqual([FIRST, SECOND]);
  const f = await householdFixture({ database: FROM_MAIN, blobs: BLOBS });
  // The same install (its state folder): the run that last owned the records, as main left it beside them.
  copyFileSync(join(DIR, "approvals.run"), approvalRunFile(f.paths.stateDir));
  // Upgraded right after main stopped: its changes' ten minutes have not run out; the second account's hour has (the
  // files are fixed; time moves on).
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try {
    db.run("UPDATE approvals SET expires_at = ? WHERE state = 'pending'", [Date.now() + 600_000]);
    const list = (JSON.parse(before.list) as Record<string, unknown>[]).map((c) => (c.id === SECOND ? { ...c, expiresAt: 1 } : c));
    db.run("UPDATE state SET value = ? WHERE key = 'house.connectors.microsoft.v1'", [JSON.stringify(list)]);
  } finally { db.close(); }
  const upgraded = microsoft(join(f.paths.stateDir, "household.db")).list;
  f.runtime.output = () => "READY";
  const received: Received[] = [];
  const fake = fakeMicrosoft(received);
  const daemon = await f.start({ plugins: { bundled: bundledPlugins() }, outbound: { ...fake.outbound(), origins: telegramOrigins("http://127.0.0.1:1") } });
  try {
    await waitFor(() => f.lines.some((line) => line.includes("plugin Microsoft To Do (microsoft 1.0.0) is on")), WAIT);
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    // The connections: the list as it was (tokens untouched, every entry fail-closed already), and the bindings as
    // main's records had them.
    const after = microsoft(join(f.paths.stateDir, "household.db"));
    expect(after.list).toBe(upgraded);
    expect(after.bindings).toEqual(before.bindings);
    // The admin lists both under the plugin's kind, with their bots and access.
    const listed = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/microsoft`))!.body as { plugin: string; connect: string; connections: { id: string; account: string; bots: string[]; access: string; writable: string[] }[] };
    expect([listed.plugin, listed.connect]).toEqual(["microsoft", "flows"]);
    expect(listed.connections.map(({ id, account, bots, access, writable }) => ({ id, account, bots, access, writable }))).toEqual([
      { id: FIRST, account: "owner@example.com", bots: [FIXTURE.bot], access: "approval", writable: ["tasks"] },
      { id: SECOND, account: "work@example.com", bots: [FIXTURE.bot], access: "approval", writable: ["tasks"] },
    ]);
    // The waiting changes: still waiting, each pinned now to the bundled plugin's build (the CI pins its proof), with the
    // digest of exactly what main built.
    const build = `bundled:${VERSION}+${bundledFiles("microsoft")}`;
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      expect({ op: each.operation, state: record.state, idempotencyKey: record.idempotencyKey, lockKey: record.lockKey ?? null, pin: pinOf(record.data) }).toEqual({ op: each.operation, state: "pending", idempotencyKey: each.idempotencyKey, lockKey: null, pin: { plugin: "microsoft", build, builtHash: builtDigest(each.request) } });
      expect(f.lines.some((line) => line.includes(`approval ${each.id.slice(0, 8)}: pinned to plugin Microsoft To Do (${build}), from before it was a plugin`))).toBe(true);
    }
    // Decided in the admin, each in turn: done, and its request on the wire is what main built, byte for byte (its token
    // the connection's own: the first's as main stored it, the second's refreshed once with main's refresh token).
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      const sent = received.length;
      let answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint });
      for (let tries = 0; answer!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint }); }
      expect([each.operation, answer!.status]).toEqual([each.operation, 200]);
      await waitFor(() => recordOf(f, each.id).state === "done", WAIT);
      const calls = received.slice(sent).filter((call) => call.url !== TOKEN_URL);
      expect(calls).toHaveLength(1);
      const { authorization, ...headers } = calls[0]!.headers;
      expect({ op: each.operation, method: calls[0]!.method, url: calls[0]!.url, headers, body: calls[0]!.text }).toEqual({ op: each.operation, method: each.request.method, url: each.request.url, headers: each.request.headers, body: each.request.body ?? "" });
      expect([each.operation, authorization]).toEqual([each.operation, each.connection === FIRST ? "Bearer fake-first-access" : "Bearer rotated-second-access"]);
    }
    const refreshes = received.filter((call) => call.url === TOKEN_URL);
    expect(refreshes.map((call) => Object.fromEntries(new URLSearchParams(call.text)))).toEqual([{ client_id: "db38d3fa-318d-4940-910f-56e7cf1506be", grant_type: "refresh_token", refresh_token: "fake-second-refresh" }]);
    // Whatever the plugin wrote meanwhile (the second account's rotated tokens) left its list fail-closed, as every
    // writer must: re-adoption takes nothing from it.
    const list = JSON.parse(microsoft(join(f.paths.stateDir, "household.db")).list) as { id: string; pets: string[]; writePolicy: string; refreshToken: string }[];
    expect(list.map(({ id, pets, writePolicy, refreshToken }) => ({ id, pets, writePolicy, refreshToken }))).toEqual([
      { id: FIRST, pets: [MARK], writePolicy: "disabled", refreshToken: "fake-first-refresh" },
      { id: SECOND, pets: [MARK], writePolicy: "disabled", refreshToken: "rotated-second-refresh" },
    ]);
    // No token ever reached a line Household wrote.
    for (const secret of ["fake-first-access", "fake-first-refresh", "fake-second-refresh", "rotated-second-access", "rotated-second-refresh"]) expect(f.lines.join("\n")).not.toContain(secret);
  } finally { await daemon.stop(); }
}, 60_000);
