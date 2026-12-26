import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { builtDigest, PINNED_WORDS } from "../../src/app/plugin-connectors";
import { RESTART_DETAIL, pinOf } from "../../src/core/approval-records";
import { VERSION } from "../../src/app/version";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { PluginPendingView } from "../../src/app/plugin-routes";
import { runPlugins } from "../../src/cli/plugins";
import { waitFor } from "../helpers";
import { LedgerService, ledgerBundled, type LedgerOptions } from "../plugins/fixture-connector";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The step-4 gate's pin and lifecycle rows (p4-design.md §3.7, §11), as P4.6 brings them, over the fixture connector
 * plugin (Ledger) in a daemon that stops and starts again on the same state: a waiting change is pinned to the build
 * the owner was asked under, carried over to a new build only by proof, checked again at its claim, and follows its
 * plugin's lifecycle (turned off, failed, off in the config). The restart variants of the executor's claim-time checks
 * (P4.5) are here too, now that what waits survives a restart.
 */

const WAIT = 5_000;
const at = `/api/houses/${FIXTURE.house}/connectors/ledger`;
const build = (files = "ledger-files-1") => `bundled:${VERSION}+${files}`;

interface Run { stop(): Promise<void>; redact(text: string): string }

/** Starts the daemon with Ledger (`options`, built from `files`); waits for it to be on unless `fails`. */
async function start(f: HouseholdFixture, service: LedgerService, options: LedgerOptions = {}, files = "ledger-files-1", fails = false): Promise<Run> {
  const seen = f.lines.length;
  const daemon = await f.start({ plugins: { bundled: [ledgerBundled(service, options, {}, files)] } });
  if (!fails) await waitFor(() => f.lines.slice(seen).some((line) => line.includes("plugin Ledger plugin (ledger 1.0.0) is on")), WAIT);
  return daemon;
}

/** A connection with Ask me first, the fixture's bot bound. */
async function connect(f: HouseholdFixture): Promise<string> {
  const made = (await f.api("POST", `${at}/flows`, { flow: "form", fields: { apiKey: "ledger-api-key-0123456789" }, pets: [FIXTURE.bot], writePolicy: "approval" }))!.body as { connection: string };
  await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), WAIT);
  return made.connection;
}

const ledgerRecords = (f: HouseholdFixture) => f.read((store) => store.approvals.list().filter((each) => each.provider === "connector:ledger"));

/** A change waiting for the owner (its bot's call left running: it ends with Household's stop). */
async function ask(f: HouseholdFixture, connection: string, text: string, id = `ask-${text.replace(/\W/g, "")}`, operation = "entries.add", params: Record<string, unknown> = { text }) {
  const call = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_ledger_request", arguments: { connection, operation, clientRequestId: id, params } } }).catch(() => undefined);
  await waitFor(() => ledgerRecords(f).some((each) => each.idempotencyKey !== "" && each.state === "pending" && JSON.stringify(each.params).includes(text)), WAIT);
  const record = ledgerRecords(f).find((each) => each.state === "pending" && JSON.stringify(each.params).includes(text))!;
  return { call, record };
}

const decide = (f: HouseholdFixture, id: string, fingerprint: string) => f.api("POST", `/api/approvals/${id}/decision`, { decision: "approve", fingerprint });
const recordOf = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id))!;
/** Rewrites a stored record's data (between runs: as an older Household or another build left it). */
const setData = (f: HouseholdFixture, id: string, data: Record<string, unknown>) => {
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try { db.run("UPDATE approvals SET data = ? WHERE id = ?", [JSON.stringify(data), id]); } finally { db.close(); }
};

test("Pins: a change is pinned to its build and request when asked; across a restart under the same build it waits, and once approved sends exactly that request", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  let daemon = await start(f, service);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "pinned");
    const request = { method: "POST", url: "https://api.ledger-fixture.com/entries", body: JSON.stringify({ text: "pinned", idempotency: record.id }) };
    expect(pinOf(record.data)).toEqual({ plugin: "ledger", build: build(), builtHash: builtDigest(request) });
    await daemon.stop();
    daemon = await start(f, service);
    expect(recordOf(f, record.id).state).toBe("pending");
    // Its pin survived the restart's moves (its data copied whole), and the same build keeps it.
    expect(pinOf(recordOf(f, record.id).data)).toEqual(pinOf(record.data));
    let answer = await decide(f, record.id, record.fingerprint);
    for (let tries = 0; answer!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); answer = await decide(f, record.id, record.fingerprint); }
    expect(answer!.status).toBe(200);
    await waitFor(() => recordOf(f, record.id).state === "done", WAIT);
    expect(service.sent).toEqual([request]);
  } finally { await daemon.stop(); }
}, 60_000);

test("Carry-over: a new build that builds the same request keeps the change (its pin moved, logged); one that would send something else, or no longer declares its operation, cancels it, saying so", async () => {
  const cases: [string, LedgerOptions, "kept" | string][] = [
    ["the same request", {}, "kept"],
    ["another request", { requestSalt: "v2" }, PINNED_WORDS.updated("Ledger")],
    ["its operation at another version", { addVersion: 2 }, RESTART_DETAIL["no-operation"]],
  ];
  for (const [name, options, outcome] of cases) {
    const service = new LedgerService();
    const f = await householdFixture();
    let daemon = await start(f, service);
    try {
      const connection = await connect(f);
      const { record } = await ask(f, connection, "carried");
      await waitFor(() => recordOf(f, record.id).cards.length === 1, WAIT);
      await daemon.stop();
      daemon = await start(f, service, options, "ledger-files-2");
      const after = recordOf(f, record.id);
      if (outcome === "kept") {
        expect([name, after.state, pinOf(after.data)]).toEqual([name, "pending", { plugin: "ledger", build: build("ledger-files-2"), builtHash: pinOf(record.data)!.builtHash }]);
        expect(f.lines.some((line) => line.includes(`approval ${record.id.slice(0, 8)}: carried over`))).toBe(true);
      } else {
        expect([name, after.state, after.detail]).toEqual([name, "cancelled", outcome]);
        expect(service.sent).toEqual([]);
        // Its card from the run before is closed through its messenger once that is open (its words: its record's detail).
        await waitFor(() => recordOf(f, record.id).cards.length > 0 && recordOf(f, record.id).cards.every((card) => card.closed), WAIT);
        // In the bot's web chat: its post now shows the line with why, and no buttons.
        const [card] = recordOf(f, record.id).cards;
        expect(card!.channel).toBe("web:admin");
        const shown = f.read((store) => store.recordByRef(FIXTURE.house, card!.ref, store.channelId(FIXTURE.house, card!.channel))?.look);
        expect(shown).toMatchObject({ choices: [], text: expect.stringContaining(outcome) });
      }
    } finally { await daemon.stop(); }
  }
}, 120_000);

test("Carry-over: a change from before its kind was a plugin (no pin) is pinned now under a bundled plugin", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  let daemon = await start(f, service);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "legacy");
    await daemon.stop();
    const { pin: _, ...rest } = recordOf(f, record.id).data;
    setData(f, record.id, rest);
    daemon = await start(f, service);
    expect(pinOf(recordOf(f, record.id).data)).toEqual(pinOf(record.data));
    expect(f.lines.some((line) => line.includes(`approval ${record.id.slice(0, 8)}: pinned to plugin Ledger plugin`))).toBe(true);
  } finally { await daemon.stop(); }
}, 60_000);

test("Pins at the claim: a change whose pin names another build, or another request, is not carried out; nothing is sent", async () => {
  for (const [name, change] of [["another build", { build: build("elsewhere") }], ["another request", { builtHash: "0".repeat(64) }]] as const) {
    const service = new LedgerService();
    const f = await householdFixture();
    let daemon = await start(f, service);
    try {
      const connection = await connect(f);
      const { record } = await ask(f, connection, "claimed");
      await daemon.stop();
      // Written as the owner was shown it, but pinned to something this build never made (as a stale or forged pin).
      setData(f, record.id, { ...recordOf(f, record.id).data, pin: { ...pinOf(record.data)!, ...change } });
      daemon = await start(f, service, {}, "ledger-files-1");
      // Another build: carry-over rebuilt the request, the same, and moved its pin (proof). The same build: kept as it
      // is, so the claim's rebuild finds another request and refuses it.
      const after = recordOf(f, record.id);
      if (name === "another build") expect([name, after.state, pinOf(after.data)?.build]).toEqual([name, "pending", build()]);
      else {
        expect([name, after.state]).toEqual([name, "pending"]);
        let answer = await decide(f, record.id, record.fingerprint);
        for (let tries = 0; answer!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); answer = await decide(f, record.id, record.fingerprint); }
        expect([name, recordOf(f, record.id).state, recordOf(f, record.id).detail]).toEqual([name, "cancelled", PINNED_WORDS.changed("Ledger")]);
        expect(service.sent).toEqual([]);
      }
    } finally { await daemon.stop(); }
  }
}, 120_000);

test("Restart variants of the claim's checks: approved after a restart, a change whose account switched, whose service is no longer writable, set to read only, or whose bot was taken off, is not made", async () => {
  type Cases = [string, (f: HouseholdFixture, connection: string) => void, string][];
  const cases: Cases = [
    ["signed in to another account", (f, id) => f.read((store) => store.set("p.ledger.connections", JSON.stringify((JSON.parse(store.get("p.ledger.connections")!) as { id: string }[]).map((each) => (each.id === id ? { ...each, accountId: "acct-1" } : each))))), "signed in to another account"],
    ["its service no longer writable", (f, id) => f.read((store) => store.set("p.ledger.connections", JSON.stringify((JSON.parse(store.get("p.ledger.connections")!) as { id: string }[]).map((each) => (each.id === id ? { ...each, books: ["archive"] } : each))))), "can't be changed"],
    ["set to read only", (f, id) => { const db = new Database(join(f.paths.stateDir, "household.db")); try { db.run("UPDATE connector_bindings SET write_policy = 'disabled' WHERE connection = ?", [id]); } finally { db.close(); } }, "read only"],
    ["its bot taken off", (f, id) => { const db = new Database(join(f.paths.stateDir, "household.db")); try { db.run("UPDATE connector_bindings SET pets = '[]' WHERE connection = ?", [id]); } finally { db.close(); } }, "no longer has this Ledger account"],
  ];
  for (const [name, change, words] of cases) {
    const service = new LedgerService();
    const f = await householdFixture();
    let daemon = await start(f, service);
    try {
      const connection = await connect(f);
      const { record } = await ask(f, connection, "restarted");
      await daemon.stop();
      change(f, connection);
      daemon = await start(f, service);
      await waitFor(() => recordOf(f, record.id).state === "pending", WAIT);
      let answer = await decide(f, record.id, record.fingerprint);
      for (let tries = 0; answer!.status === 409 && JSON.stringify(answer!.body).includes("still starting") && tries < 50; tries++) { await Bun.sleep(100); answer = await decide(f, record.id, record.fingerprint); }
      const after = recordOf(f, record.id);
      // Cancelled at the start's check (its bot taken off: the connection is no longer its), or by the claim's.
      expect([name, after.state, after.detail ?? ""]).toEqual([name, "cancelled", expect.stringContaining(words)]);
      expect([name, service.sent]).toEqual([name, []]);
    } finally { await daemon.stop(); }
  }
}, 120_000);

test("Lifecycle: the owner turns the plugin off: a waiting change is cancelled with the off words; one being decided is cancelled by its decision's own check with them, its execute never called", async () => {
  const service = new LedgerService();
  const options: LedgerOptions = {};
  const f = await householdFixture();
  const daemon = await start(f, service, options);
  try {
    const connection = await connect(f);
    const waiting = await ask(f, connection, "waiting");
    const held = await ask(f, connection, "deciding");
    let release: () => void = () => {};
    options.recheckHold = new Promise<void>((resolve) => { release = resolve; });
    const deciding = decide(f, held.record.id, held.record.fingerprint);
    await Bun.sleep(200);
    const off = f.api("POST", "/api/plugins/ledger/disable");
    await waitFor(() => recordOf(f, waiting.record.id).state === "cancelled", WAIT);
    release();
    await off;
    const answer = await deciding;
    const words = PINNED_WORDS.off("Ledger");
    expect(recordOf(f, waiting.record.id).detail).toBe(words);
    expect(recordOf(f, held.record.id)).toMatchObject({ state: "cancelled", detail: words });
    expect(JSON.stringify(answer!.body)).toContain(words);
    // The bot's call that waited is told how it ended, each sentence closed.
    for (const call of [waiting.call, held.call]) expect(JSON.stringify(await call)).toContain("The Ledger plugin was turned off, so this change was cancelled; nothing was done. Do not retry with a new clientRequestId");
    expect(service.sent).toEqual([]);
  } finally { await daemon.stop(); }
}, 60_000);

test("Lifecycle: the plugin fails to start after a restart: its change can't be decided (409, its words), no fresh card; once it is on again, it is carried over and decided", async () => {
  const service = new LedgerService();
  const options: LedgerOptions = {};
  const f = await householdFixture();
  let daemon = await start(f, service, options);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "undecidable");
    // Its card is up in the bot's chat.
    await waitFor(() => recordOf(f, record.id).cards.length === 1, WAIT);
    await daemon.stop();
    options.failActivate = true;
    daemon = await start(f, service, options, "ledger-files-1", true);
    await waitFor(() => f.lines.some((line) => line.includes("the ledger can't start") || line.includes("Ledger plugin")), WAIT);
    let answer = await decide(f, record.id, record.fingerprint);
    for (let tries = 0; JSON.stringify(answer!.body).includes("still starting") && tries < 50; tries++) { await Bun.sleep(100); answer = await decide(f, record.id, record.fingerprint); }
    expect(answer!.status).toBe(409);
    expect(JSON.stringify(answer!.body)).toContain(PINNED_WORDS.notWorking("Ledger"));
    expect(recordOf(f, record.id)).toMatchObject({ state: "pending" });
    // No fresh card for it while it can't be decided.
    await Bun.sleep(300);
    expect(recordOf(f, record.id).cards.filter((card) => card.run !== record.run)).toEqual([]);
    // On again: carried over, checked, decidable.
    options.failActivate = false;
    await f.api("POST", "/api/plugins/ledger/enable");
    await waitFor(() => f.lines.some((line) => line.includes("plugin Ledger plugin (ledger 1.0.0) is on")), WAIT);
    // A fresh card where its last one was, now that it can be decided.
    await waitFor(() => recordOf(f, record.id).cards.some((card) => card.run !== record.run), WAIT);
    let decided = await decide(f, record.id, record.fingerprint);
    for (let tries = 0; decided!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); decided = await decide(f, record.id, record.fingerprint); }
    expect(decided!.status).toBe(200);
    await waitFor(() => recordOf(f, record.id).state === "done", WAIT);
    expect(service.sent).toHaveLength(1);
  } finally { await daemon.stop(); }
}, 60_000);

test("Lifecycle: the breaker keeps the plugin failed across starts: its change can't be decided at either (409, its words), no fresh card, never cancelled; turned on again, it is carried over and decided", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  let daemon = await start(f, service);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "kept off");
    await waitFor(() => recordOf(f, record.id).cards.length === 1, WAIT);
    await daemon.stop();
    // Household stopped twice soon after starting, each time in the plugin's code: the breaker keeps it off.
    const marker = new StartMarker(markerPath(f.paths.stateDir));
    marker.died("ledger");
    marker.died("ledger");
    for (const round of [1, 2]) {
      const seen = f.lines.length;
      daemon = await start(f, service, {}, "ledger-files-1", true);
      await waitFor(() => f.lines.slice(seen).some((line) => line.includes("ready, control socket")), WAIT);
      const plugins = (await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; breaker?: true }[] };
      expect([round, plugins.plugins.find((each) => each.id === "ledger")]).toEqual([round, expect.objectContaining({ state: "failed", breaker: true })]);
      const answer = await decide(f, record.id, record.fingerprint);
      expect([round, answer!.status, JSON.stringify(answer!.body).includes(PINNED_WORDS.notWorking("Ledger"))]).toEqual([round, 409, true]);
      expect([round, recordOf(f, record.id).state]).toEqual([round, "pending"]);
      expect(recordOf(f, record.id).cards.filter((card) => card.run !== record.run)).toEqual([]);
      await daemon.stop();
    }
    // Turned on again by the owner: carried over, a fresh card, decided, sent once.
    daemon = await start(f, service, {}, "ledger-files-1", true);
    await f.api("POST", "/api/plugins/ledger/enable");
    await waitFor(() => f.lines.some((line) => line.includes("plugin Ledger plugin (ledger 1.0.0) is on")), WAIT);
    let decided = await decide(f, record.id, record.fingerprint);
    for (let tries = 0; decided!.status === 409 && tries < 50; tries++) { await Bun.sleep(100); decided = await decide(f, record.id, record.fingerprint); }
    expect(decided!.status).toBe(200);
    await waitFor(() => recordOf(f, record.id).state === "done", WAIT);
    expect(service.sent).toHaveLength(1);
  } finally { await daemon.stop(); }
}, 60_000);

test("Lifecycle: the plugin off in the config at a restart: its waiting change is cancelled as Household starts, naming the plugin", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  let daemon = await start(f, service);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "offline");
    await daemon.stop();
    await f.config.setPlugin("ledger", { enabled: false });
    daemon = await start(f, service, {}, "ledger-files-1", true);
    const after = recordOf(f, record.id);
    expect(after).toMatchObject({ state: "cancelled", endReason: "no-provider" });
    expect(after.detail).toContain("needs plugin Ledger plugin, which is off");
    expect(service.sent).toEqual([]);
  } finally { await daemon.stop(); }
}, 60_000);

test("A removed workspace's connections still to forget: house plugin pending and the admin read them from one route, while the plugin is off", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  const daemon = await start(f, service);
  try {
    const connection = await connect(f);
    await f.api("POST", "/api/plugins/ledger/disable");
    const removed = await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`);
    expect(removed!.status).toBe(200);
    for (let tries = 0; tries < 50 && ((await f.api("GET", "/api/plugins/ledger/pending"))!.body as PluginPendingView).connectors.length === 0; tries++) await Bun.sleep(100);
    const view = (await f.api("GET", "/api/plugins/ledger/pending"))!.body as PluginPendingView;
    expect(view.connectors).toMatchObject([{ kind: "ledger", house: FIXTURE.house, connection }]);
    const said: string[] = [];
    const log = console.log;
    console.log = (line: string) => { said.push(line); };
    try {
      await runPlugins(f.paths, f.config, "plugin", ["pending", "ledger"], {}, async () => false, async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) => (await f.api(method, path, body))!.body as T);
    } finally { console.log = log; }
    expect(said[0]).toBe("plugin Ledger plugin still has to forget a connection of removed workspaces: forgotten when it is next on");
    expect(said[1]).toContain(`${FIXTURE.house}: ledger connection ${connection} (workspace removed `);
    // Finishing without the archive has nothing to delete here: said so, the plugin named as what forgets them.
    said.length = 0;
    console.log = (line: string) => { said.push(line); };
    try {
      await runPlugins(f.paths, f.config, "plugin", ["pending", "ledger"], { "finish-without-archive": true }, async () => true, async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) => (await f.api(method, path, body))!.body as T);
    } finally { console.log = log; }
    expect(said.at(-1)).toBe("nothing done: no deleted bot's data waits; the connections above are forgotten through plugin Ledger plugin itself once it runs (house plugin enable ledger)");
  } finally { await daemon.stop(); }
}, 60_000);

test("m2: a broken plugins.ledger section at a restart is a failure, not the plugin off: its waiting change is kept, undecidable, never cancelled", async () => {
  const service = new LedgerService();
  const f = await householdFixture();
  let daemon = await start(f, service);
  try {
    const connection = await connect(f);
    const { record } = await ask(f, connection, "typo");
    await daemon.stop();
    appendFileSync(f.paths.configFile, "plugins:\n  ledger:\n    enabled: yes-please\n");
    daemon = await start(f, service, {}, "ledger-files-1", true);
    expect(recordOf(f, record.id).state).toBe("pending");
    let answer = await decide(f, record.id, record.fingerprint);
    for (let tries = 0; JSON.stringify(answer!.body).includes("still starting") && tries < 50; tries++) { await Bun.sleep(100); answer = await decide(f, record.id, record.fingerprint); }
    expect(answer!.status).toBe(409);
    expect(JSON.stringify(answer!.body)).toContain(PINNED_WORDS.notWorking("Ledger"));
    expect(recordOf(f, record.id).state).toBe("pending");
  } finally { await daemon.stop(); }
}, 60_000);
