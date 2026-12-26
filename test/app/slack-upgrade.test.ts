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
import { SlackFake, type Received } from "../plugins/slack-connector-kit";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The upgrade to the Slack connector as a plugin (P4.8), from what main left: its database and its approvals' files, as
 * main's own code (the Slack connector in core, v0.22's records, P4.6's pins) wrote them, in a daemon of this version
 * with the connector's bundled plugin and Slack faked. Nothing breaks: the connections and their tokens stay as they
 * were, the bindings too, and each change waiting for the owner is carried over under the plugin (pinned now: the
 * descriptors are the same code), is decided as before, and sends exactly the request main would have sent; a rotating
 * token that expires meanwhile is refreshed with the refresh token main kept, and the rotated pair is kept fail-closed.
 *
 * test/fixtures/slack-upgrade was made by main at 307856a4 (v0.22 + P4.6), with the fixture's daemon
 * (household-fixture.ts) and core's SlackConnectors over a fake Slack:
 *   - a user token pasted in the admin (`connect`), Ask me first;
 *   - a second Slack user signed in through Household's Slack app (`authorize`, then its address pasted back to
 *     `complete`), Full access, then Ask me first: a rotating token, its refresh token and the app it came from kept;
 *   - the bot asked, each through its tool with a clientRequestId: a message in a thread (`chat.postMessage`) and a file
 *     shared (`files.upload`: a blob) on the first, a reaction (`reactions.add`) and a group DM opened
 *     (`conversations.open`) on the second, each left waiting with its card; then the daemon stopped, the files
 *     checkpointed and vacuumed.
 * expected.json holds what main's own descriptors built for each (`descriptor.request(content, id, blobs)`), and
 * approvals.run the run that last owned the records (the state folder's lineage file: the same install upgraded). The
 * generator is kept with the slice's notes, not in the repository (it runs only against main's code).
 */

const DIR = join(import.meta.dir, "..", "fixtures", "slack-upgrade");
const FROM_MAIN = join(DIR, "household.db");
const BLOBS = join(DIR, "approval-blobs.db");
interface Wire { method: string; url: string; headers: Record<string, string>; body: string }
interface Expected { id: string; operation: string; idempotencyKey: string; lockKey: string | null; request: Wire | { start: Wire; complete: Record<string, unknown> } }
const EXPECTED = (JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8")) as (Omit<Expected, "idempotencyKey"> & { clientRequestId: string })[]).map(({ clientRequestId, ...rest }) => ({ ...rest, idempotencyKey: clientRequestId }));
const WAIT = 10_000;
const FIRST = "d1566faa-9dc9-4845-bec2-094185646e0d";
const SECOND = "1ff3cc6a-6635-4073-9c1d-4fa207a3809f";
const SIGNED = "https://files.slack.com/upload/v1/upgrade-signed";
/** The file main's bot asked to share: what its approval's blob holds. */
const CLIP = [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff, 0x0a];
const MARK = "(bots are chosen in Household 0.22 or later)";

/** What a database holds of the Slack connector: its list (tokens and all) and its bindings, read raw. */
function slack(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      list: (db.query("SELECT value FROM state WHERE key = 'house.connectors.slack.v1'").get() as { value: string }).value,
      bindings: db.query("SELECT provider, house, connection, account, account_id, pets, write_policy FROM connector_bindings WHERE provider = 'slack' ORDER BY connection").all(),
    };
  } finally { db.close(); }
}

/** Slack faked as the upgrade's changes need it; everything sent through `ctx.net` recorded in `received`. */
function fakeSlack(received: Received[]) {
  const fake = new SlackFake();
  fake.api = (request) => {
    received.push(request);
    if (request.url === "https://slack.com/api/files.getUploadURLExternal") return Response.json({ ok: true, file_id: "F555", upload_url: SIGNED });
    if (request.url === SIGNED) return new Response("OK");
    return Response.json({ ok: true, ts: "1700000000.000900", channel: { id: "G777" } });
  };
  return fake;
}

const recordOf = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id))!;

test("upgrade from main's own data: the Slack connector's connections, tokens and bindings stay as they were; each waiting change is carried over under the bundled plugin, decided as before, and sends exactly what main would have; an expired rotating token is refreshed with main's refresh token and kept fail-closed", async () => {
  const before = slack(FROM_MAIN);
  expect(EXPECTED.map((each) => each.operation)).toEqual(["chat.postMessage", "files.upload", "reactions.add", "conversations.open"]);
  expect(before.bindings.map((row) => (row as { connection: string }).connection)).toEqual([SECOND, FIRST]);
  const f = await householdFixture({ database: FROM_MAIN, blobs: BLOBS });
  // The same install (its state folder): the run that last owned the records, as main left it beside them.
  copyFileSync(join(DIR, "approvals.run"), approvalRunFile(f.paths.stateDir));
  // Upgraded right after main stopped: its changes' ten minutes have not run out (the files are fixed; time moves on).
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try { db.run("UPDATE approvals SET expires_at = ? WHERE state = 'pending'", [Date.now() + 600_000]); } finally { db.close(); }
  f.runtime.output = () => "READY";
  const received: Received[] = [];
  const fake = fakeSlack(received);
  const daemon = await f.start({ plugins: { bundled: bundledPlugins() }, outbound: { ...fake.outbound(), origins: telegramOrigins("http://127.0.0.1:1") } });
  try {
    await waitFor(() => f.lines.some((line) => line.includes("plugin Slack connector (slack-connector 1.0.0) is on")), WAIT);
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
    // The connections: the list as main left it, byte for byte (tokens untouched, every entry fail-closed already), and
    // the bindings as main's records had them.
    const after = slack(join(f.paths.stateDir, "household.db"));
    expect(after.list).toBe(before.list);
    expect(after.bindings).toEqual(before.bindings);
    // The admin lists both under the plugin's kind, with their bots and access.
    const listed = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/slack`))!.body as { plugin: string; connect: string; flows: { kind: string }[]; connections: { id: string; account: string; bots: string[]; access: string; needsReconnect: boolean }[] };
    expect({ plugin: listed.plugin, connect: listed.connect, flows: listed.flows.map((each) => each.kind) }).toEqual({ plugin: "slack-connector", connect: "flows", flows: ["paste", "form"] });
    expect(listed.connections.map(({ id, account, bots, access, needsReconnect }) => ({ id, account, bots, access, needsReconnect }))).toEqual([
      { id: FIRST, account: "Family · igor", bots: [FIXTURE.bot], access: "approval", needsReconnect: false },
      { id: SECOND, account: "Work · owner", bots: [FIXTURE.bot], access: "approval", needsReconnect: false },
    ]);
    // The waiting changes: still waiting, each pinned now to the bundled plugin's build (the CI pins its proof), with the
    // digest of exactly what main built.
    const build = `bundled:${VERSION}+${bundledFiles("slack-connector")}`;
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      expect({ op: each.operation, state: record.state, idempotencyKey: record.idempotencyKey, lockKey: record.lockKey ?? null, pin: pinOf(record.data) }).toEqual({ op: each.operation, state: "pending", idempotencyKey: each.idempotencyKey, lockKey: each.lockKey, pin: { plugin: "slack-connector", build, builtHash: builtDigest(each.request) } });
      expect(f.lines.some((line) => line.includes(`approval ${each.id.slice(0, 8)}: pinned to plugin Slack connector (${build}), from before it was a plugin`))).toBe(true);
    }
    // The second user's rotating token has expired meanwhile: its next use refreshes it with what main kept.
    f.read((store) => store.set("house.connectors.slack.v1", JSON.stringify((JSON.parse(store.get("house.connectors.slack.v1")!) as Record<string, unknown>[]).map((c) => (c.id === SECOND ? { ...c, expiresAt: 1 } : c)))));
    // Decided in the admin, each in turn: done, and its first request on the wire is what main built, byte for byte.
    for (const each of EXPECTED) {
      const record = recordOf(f, each.id);
      const sent = received.length, refreshes = fake.method("oauth.v2.access").length;
      let answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint });
      for (let tries = 0; answer!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); answer = await f.api("POST", `/api/approvals/${each.id}/decision`, { decision: "approve", fingerprint: record.fingerprint }); }
      expect([each.operation, answer!.status]).toEqual([each.operation, 200]);
      await waitFor(() => recordOf(f, each.id).state === "done", WAIT);
      const calls = received.slice(sent);
      const main = "start" in each.request ? each.request.start : each.request;
      const { authorization, ...headers } = calls[0]!.headers;
      expect({ op: each.operation, method: calls[0]!.method, url: calls[0]!.url, headers, body: calls[0]!.text }).toEqual({ op: each.operation, method: main.method, url: main.url, headers: main.headers, body: main.body });
      // The first user's pasted token as main kept it; the second's refreshed once, at its first change, with main's refresh token.
      const second = each.operation === "reactions.add" || each.operation === "conversations.open";
      expect([each.operation, authorization]).toEqual([each.operation, second ? "Bearer xoxp-rotated-access" : "Bearer xoxp-fixture-token"]);
      if (each.operation === "reactions.add") {
        const [refresh] = fake.method("oauth.v2.access").slice(refreshes);
        expect(Object.fromEntries(new URLSearchParams(refresh!.text))).toEqual({ client_id: "123.456", grant_type: "refresh_token", refresh_token: "xoxe-second-refresh" });
      }
      if ("start" in each.request) {
        const { title, ...share } = each.request.complete;
        expect(calls.slice(1).map((call) => [call.method, call.url, call.headers.authorization ?? null, call.url === SIGNED ? [...call.body] : JSON.parse(call.text)])).toEqual([
          ["POST", SIGNED, null, CLIP],
          ["POST", "https://slack.com/api/files.completeUploadExternal", "Bearer xoxp-fixture-token", { files: [{ id: "F555", title }], ...share }],
        ]);
      } else expect(calls).toHaveLength(1);
    }
    expect(fake.method("oauth.v2.access")).toHaveLength(1);
    // What the plugin wrote meanwhile (the second user's rotated pair) left its list fail-closed, as every writer must:
    // re-adoption takes nothing from it; the first entry is byte for byte main's.
    const list = JSON.parse(slack(join(f.paths.stateDir, "household.db")).list) as Record<string, unknown>[];
    expect(list.map(({ id, pets, writePolicy, allowWrite }) => ({ id, pets, writePolicy, allowWrite }))).toEqual([FIRST, SECOND].map((id) => ({ id, pets: [MARK], writePolicy: "disabled", allowWrite: false })));
    expect(list[1]).toMatchObject({ token: "xoxp-rotated-access", refreshToken: "xoxe-rotated-refresh", clientId: "123.456" });
    expect(JSON.stringify(list[0])).toBe(JSON.stringify((JSON.parse(before.list) as Record<string, unknown>[])[0]));
    expect(slack(join(f.paths.stateDir, "household.db")).bindings).toEqual(before.bindings);
  } finally { await daemon.stop(); }
}, 60_000);
