// What a bot owns, and what becomes of it when what it depends on goes: the fixture's daemon (household-fixture.ts) with
// one of each. The expectations that hold today are tests; the ones later steps make true are `test.todo`.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { StatusReport } from "../../src/app/daemon";
import { petDockerDisk } from "../../src/core/names";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { FIXTURE, FIXTURE_CHANNEL, FIXTURE_CONNECTION, householdFixture, type HouseholdFixture } from "./household-fixture";

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const LAST_PLACE = `chat.last-place.${FIXTURE.house}/${FIXTURE.bot}`;

/** The bot's queue as the database holds it: its messages not answered or failed yet, with their status. */
const queue = (f: HouseholdFixture) => f.read((store) => store.unfinished(FIXTURE.house, FIXTURE.bot).map(({ text, status }) => ({ text, status })));

/** What the fixture's bot owns, as the daemon and its store show it now. */
async function owned(f: HouseholdFixture) {
  const google = await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/google`);
  return {
    vm: f.runtime.containers.get(VM)?.state,
    disk: f.runtime.disks.has(petDockerDisk(FIXTURE.house, FIXTURE.bot)),
    bindings: (google!.body as { connections: { id: string; pets: string[] }[] }).connections.map(({ id, pets }) => ({ id, pets })),
    lastPlace: f.read((store) => store.get(LAST_PLACE)),
    crons: f.read((store) => store.crons.view(FIXTURE.house, FIXTURE.bot).jobs.map(({ name, state }) => ({ name, state }))),
  };
}

test("the fixture's daemon starts with what its bot owns, and keeps it across a restart", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  expect(queue(f)).toEqual([{ text: "queued before the start", status: "received" }]);
  let daemon = await f.start();
  try {
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(status!.state).toBe("running");
    expect(status!.pets.map((pet) => pet.pet).sort()).toEqual([FIXTURE.bot, FIXTURE.worker]);
    expect(f.channel).toBeDefined();
    // The message queued while the daemon was down goes to the bot once its VM is up, and waits for its answer.
    await waitFor(() => queue(f).some(({ status }) => status === "delivered"), 5000);
    expect(queue(f)).toEqual([{ text: "queued before the start", status: "delivered" }]);
    expect(f.runtime.execs.some((exec) => exec.startsWith(`${VM}: fake-send `) && exec.endsWith("\nqueued before the start"))).toBe(true);
    const before = await owned(f);
    expect(before).toEqual({
      vm: "running",
      disk: true,
      bindings: [{ id: FIXTURE_CONNECTION, pets: [FIXTURE.bot] }],
      lastPlace: `pet:${FIXTURE.bot}@${FIXTURE_CHANNEL}`,
      crons: [{ name: "Morning notes", state: "scheduled" }],
    });
    // The bot acts on the connection it is bound to; its sideworker on its parent's.
    const accounts = async (pet: string) => JSON.parse((await f.mcp(pet, { method: "tools/call", params: { name: "household_connectors_google_accounts", arguments: {} } })).result.content[0].text);
    expect(await accounts(FIXTURE.bot)).toMatchObject([{ id: FIXTURE_CONNECTION }]);
    expect(await accounts(FIXTURE.worker)).toMatchObject([{ id: FIXTURE_CONNECTION }]);

    await daemon.stop();
    daemon = await f.start();
    expect(await owned(f)).toEqual(before);
    // Delivered and unanswered when the daemon stopped: interrupted, so failed, and no longer queued.
    expect(queue(f)).toEqual([]);
    expect(f.runtime.calls.filter((call) => call === `run ${VM}`)).toHaveLength(1); // the same VM, adopted
  } finally {
    await daemon.stop();
  }
}, 20_000);

// With its harness gone (`f.agents.delete(FAKE_HARNESS)`), and back.
test.todo("without its harness, the daemon starts and the bot is unavailable: needs its harness");
test.todo("without its harness, the bot's VM is stopped, not removed, and its Docker disk and session are kept");
test.todo("without its harness, the bot's connector binding is kept");
test.todo("without its harness, the bot's last place is kept and nothing is sent elsewhere");
test.todo("without its harness, the bot's queued message and cron job are kept and wait for it");
test.todo("without its harness, the bot's sideworker is unavailable too, and its record is kept");
test.todo("with its harness back, the bot runs again with all of the above");
test.todo("`house bot attach` opens a sideworker's session: today it reads the config, which has no sideworkers, and says unknown bot");
// Other ways to lose a dependency.
test.todo("a disabled bot keeps its connector bindings of every connector across a reload");
test.todo("a bot removed from household.yaml by hand keeps its VM and Docker disk until its owner deletes it");
test.todo("a channel of an unknown kind keeps the bot's last place across a restart");

test("an MCP caller the daemon has not placed gets no tools, even through the relay with a valid token", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const calls = (ask: (body: object) => Promise<{ result: any; error?: { code: number } }>): Promise<unknown[]> => Promise.all([
      ask({ method: "tools/list" }).then((answer) => answer.result.tools),
      ...["reply", "history", "memory_get"].map((name) => ask({ method: "tools/call", params: { name, arguments: { text: "hi" } } }).then((answer) => answer.error?.code)),
    ]);
    const none: unknown[] = [[], -32602, -32602, -32602];
    // A name in no workspace's list, as the relay would name it.
    expect(await calls((body) => f.mcp("ghost", body))).toEqual(none);
    // A gateway that holds a token for it, though Household never placed it: the relay lets it through as itself,
    // and the directory of placed agents, not the gateway's tokens, says what it may do.
    const policy = f.gateway.policy;
    const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
    await f.gateway.reconcile(policy.rules.map((rule) => ({ ...rule, intercept: rule.intercept ?? [] })), { pets: [...policy.keys ?? [], { house: FIXTURE.house, pet: "ghost", credentials: [] }], secrets: {} }, { url: policy.agentApi!, secret });
    const ghost = f.tokens.tokenFor({ house: FIXTURE.house, pet: "ghost" });
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === "ghost")).toBe(true);
    expect(await calls((body) => f.relay(ghost, body))).toEqual(none);
    // The bot's own token still gets the bot's tools through the same relay.
    expect((await f.relay(f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot }), { method: "tools/list" })).result.tools.length).toBeGreaterThan(0);
  } finally {
    await daemon.stop();
  }
}, 20_000);
