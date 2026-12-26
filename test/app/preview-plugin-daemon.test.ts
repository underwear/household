import { expect, spyOn, test } from "bun:test";
import { runScouts } from "../../src/cli/scouts";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { PreviewView } from "../../src/app/previews";
import type { FeatureView } from "../../src/app/web-views";
import { readFileSync } from "node:fs";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, fakeHarness, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * P5.10 (p5-design.md §4.5, §9's owner-request rows): HTTP previews as Household ships them, the bundled plugin
 * `preview` over core's preview kind, through the daemon. The tools keep their names and words; the card is core's; the
 * listener on the owner's address is core's; the plugin turned off closes what is open at once and cancels what waits,
 * with words; the switch stays the owner's to set while it is off; the owner's Previews view is core's.
 */

const PREVIEWS = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/previews`;
const OFF = "the HTTP previews plugin was turned off, so this was cancelled; nothing changed";

const call = async (f: HouseholdFixture, pet: string, name: string, args: Record<string, unknown> = {}) => {
  const answer = await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } });
  return { text: answer.result?.content?.[0]?.text as string | undefined, error: answer.result?.isError === true || answer.error !== undefined };
};
const toolNames = async (f: HouseholdFixture, pet: string) => ((await f.mcp(pet, { method: "tools/list" })).result.tools as { name: string }[]).map((tool) => tool.name);
/** Where core's card for port `port` is in the chat (its post's ref), once it is there. */
async function cardFor(f: HouseholdFixture, port: number): Promise<string> {
  const find = () => f.channel!.calls.findIndex((each) => each.includes("wants to show you") && each.includes(`Port: <code>${port}</code>`));
  await waitFor(() => find() >= 0, 5000);
  return `post-${find() + 1}`;
}
/**
 * The VM's side of a preview's dial (`msb exec … python3 -c CONNECT <port>`), faked: it says it connected, then answers
 * whatever it is sent with one HTTP response naming the port it was asked for. What it was asked is kept in `dialed`.
 */
function fakeDial(f: HouseholdFixture, dialed: string[]) {
  Object.assign(f.runtime, {
    spawnStream: (args: string[]) => {
      const child = new EventEmitter() as ChildProcessWithoutNullStreams;
      const stdout = new PassThrough(), stdin = new PassThrough();
      const port = args.at(-1)!;
      dialed.push(`${args[5]}:${port}`);
      Object.assign(child, { stdout, stdin, stderr: new PassThrough(), kill: () => { stdout.end(); child.emit("exit", 0); return true; } });
      stdin.once("data", () => { stdout.write(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${8 + port.length}\r\nconnection: close\r\n\r\napp on ${port}\n`); });
      setTimeout(() => stdout.write(Buffer.from([0])), 1);
      return child;
    },
  });
}
/** Waits (bounded) until `check` resolves true. */
async function until(check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(20);
  }
}
/** Whether something listens on `url`'s port now. */
async function listening(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  try {
    const socket = await Bun.connect({ hostname, port: Number(port), socket: { data() {} } });
    socket.end();
    return true;
  } catch { return false; }
}

test("the bot's preview_open raises core's card naming it; approved, core listens on the owner's address; the plugin off closes it within a second and cancels what waits; on again, an old card opens nothing", async () => {
  const f = await householdFixture();
  await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  f.runtime.output = () => "READY";
  const dialed: string[] = [];
  fakeDial(f, dialed);
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    expect(await toolNames(f, FIXTURE.bot)).toEqual(expect.arrayContaining(["preview_open", "preview_list", "preview_close"]));
    const asked = JSON.parse((await call(f, FIXTURE.bot, "preview_open", { port: 3000, title: "App", reason: "Review the page" })).text!) as PreviewView;
    expect(asked).toMatchObject({ house: FIXTURE.house, pet: FIXTURE.bot, port: 3000, title: "App", status: "pending" });
    const first = await cardFor(f, 3000);
    const shown = f.channel!.calls[Number(first.slice(5)) - 1]!;
    expect(shown).toContain("Link on: <code>127.0.0.1</code> (this computer only)");
    expect(shown).toContain("{Open for 15 minutes}{Cancel}");
    // The owner's press on core's card: core opens the listener.
    expect(dialed).toEqual([]); // nothing dialed before the owner's press
    await f.channel!.press(first, 0, "Open for 15 minutes");
    await until(async () => ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).some((view) => view.status === "active"));
    const open = ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).find((view) => view.status === "active")!;
    expect(open.url).toStartWith("http://127.0.0.1:");
    expect(await listening(open.url!)).toBe(true);
    // The link works: core dials the bot's own VM, at the port the card showed.
    expect(await (await fetch(open.url!)).text()).toBe("app on 3000\n");
    expect(dialed.every((each) => each === `household.${FIXTURE.house}.${FIXTURE.bot}:3000`)).toBe(true);
    expect(JSON.parse((await call(f, FIXTURE.bot, "preview_list")).text!)).toMatchObject([{ id: asked.id, status: "active", url: open.url }]);
    // A second one waits for the owner.
    await call(f, FIXTURE.bot, "preview_open", { port: 3001, title: "Docs", reason: "Read the docs" });
    const second = await cardFor(f, 3001);

    // The plugin turned off: the link stops at once, the card waiting is closed with words, the tools are gone.
    const began = Date.now();
    expect((await f.api("POST", "/api/plugins/preview/disable", {}))!.status).toBe(200);
    expect(Date.now() - began).toBeLessThan(1000);
    expect(await listening(open.url!)).toBe(false);
    expect((await f.api("GET", PREVIEWS))!.body).toEqual([]);
    await waitFor(() => f.channel!.replaced.some((each) => each.ref === second && each.text.includes(OFF)), 5000);
    expect(await toolNames(f, FIXTURE.bot)).not.toContain("preview_open");
    // The switch is still the owner's: listed, said to be its plugin's and off, and saved.
    const listed = (await f.api("GET", "/api/features"))!.body as FeatureView[];
    expect(listed.find((feature) => feature.name === "preview")).toMatchObject({ plugin: "preview", off: "plugin HTTP previews is off" });
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { preview: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }))!.status).toBe(200);
    expect((await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.features).toMatchObject({ preview: false });
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }))!.status).toBe(200);

    // On again: the tools are back; a press on the card from before opens nothing.
    expect((await f.api("POST", "/api/plugins/preview/enable", {}))!.status).toBe(200);
    await until(async () => (await toolNames(f, FIXTURE.bot)).includes("preview_open"));
    await f.channel!.press(second, 0, "Open for 15 minutes");
    await Bun.sleep(50);
    expect((await f.api("GET", PREVIEWS))!.body).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a sideworker asks as before (no switch gates the tools); the switch off refuses at core's admission, before any card", async () => {
  const f = await householdFixture();
  await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: true, sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.worker), 5000);
    const asked = JSON.parse((await call(f, FIXTURE.worker, "preview_open", { port: 4000, title: "Worker app", reason: "Its branch" })).text!) as PreviewView;
    expect(asked).toMatchObject({ pet: FIXTURE.worker, status: "pending" });
    await waitFor(() => f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.worker}: preview requested ${asked.id} port 4000`)), 5000);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { preview: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }))!.status).toBe(200);
    // Its tools stay offered (as before): the request is refused by core, with today's words.
    expect(await toolNames(f, FIXTURE.bot)).toContain("preview_open");
    const refused = await call(f, FIXTURE.bot, "preview_open", { port: 3000, title: "App", reason: "Review" });
    expect(refused).toMatchObject({ error: true });
    expect(refused.text).toContain("HTTP previews are disabled for this workspace or bot");
    expect(f.lines.filter((line) => line.includes(": preview requested "))).toHaveLength(1);
  } finally {
    await daemon.stop();
  }
}, 30_000);

/** The bot's instructions as its harness was last launched with them (the fake harness carries them in its environment). */
const instructionsOf = (f: HouseholdFixture) => f.runtime.containers.get(`household.${FIXTURE.house}.${FIXTURE.bot}`)?.env?.HOUSEHOLD_INSTRUCTIONS ?? "";
/** Each turn typed to the bot so far, taken and finished as its hooks would say: it is idle, so a relaunch may come. */
async function finishTurns(f: HouseholdFixture): Promise<void> {
  const vm = `household.${FIXTURE.house}.${FIXTURE.bot}`;
  const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
  const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === FIXTURE.bot);
  if (!token) return;
  const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": FIXTURE.bot, "x-household-placement": token.placement ?? "", "x-household-generation": token.sha256, "content-type": "application/json" };
  for (const exec of f.runtime.execs.filter((each) => each.startsWith(`${vm}: fake-send `))) {
    await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify([{ kind: "prompt-accepted", text: exec.slice(`${vm}: fake-send `.length) }, { kind: "turn-finished", text: "" }]) });
  }
}

test("with the plugin off, the bot is told nothing of previews (not that they are off); on again, \"Off in this workspace\" names them as before", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), env: ({ model, instructions }) => ({ MODEL: model, HOUSEHOLD_INSTRUCTIONS: instructions }), isIdle: async (exec) => (await exec(["screen"])).output.includes("READY"), translate: (payload) => (Array.isArray(payload) ? payload : []) });
  // The fixture has previews on: switched off here, so only "Off in this workspace" would name them.
  await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const told = async (previews: boolean) => {
    const deadline = Date.now() + 10_000;
    while (instructionsOf(f).includes("HTTP previews") !== previews) {
      if (Date.now() > deadline) throw new Error(`the bot's instructions did not ${previews ? "gain" : "lose"} HTTP previews`);
      await finishTurns(f);
      await Bun.sleep(100);
    }
  };
  try {
    // Its switch off, its plugin on: named among what is off, as before.
    await told(true);
    expect(instructionsOf(f)).toMatch(/Off in this workspace\n- [^\n]*HTTP previews[^\n]*: your human can turn them on/);
    expect((await f.api("POST", "/api/plugins/preview/disable", {}))!.status).toBe(200);
    await told(false);
    expect((await f.api("POST", "/api/plugins/preview/enable", {}))!.status).toBe(200);
    await told(true);
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("`house features` with a preview open says only what became of it, as the daemon reports it once applied", async () => {
  const f = await householdFixture();
  await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  f.runtime.output = () => "READY";
  fakeDial(f, []);
  const daemon = await f.start();
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  const openOne = async (port: number) => {
    await call(f, FIXTURE.bot, "preview_open", { port, title: "App", reason: "Review the page" });
    await f.channel!.press(await cardFor(f, port), 0, "Open for 15 minutes");
    await until(async () => ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).some((view) => view.port === port && view.status === "active"));
    return ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).find((view) => view.port === port)!.url!;
  };
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    // The reviewer's case: household.yaml says another link host than the running one (an edit not applied yet); the CLI
    // restores the running one. Nothing changes for the open link, and nothing is said to have closed.
    const url = await openOne(3000);
    await f.config.setHouseFeatures(FIXTURE.house, { features: {}, preview: { bindAddress: "127.0.0.1", publicHost: "localhost" } });
    await runScouts(f.paths, "features", [FIXTURE.house], { "preview-host": "127.0.0.1" });
    expect(said.at(-1)).toBe(`workspace '${FIXTURE.house}': preview links listen on 127.0.0.1, links use 127.0.0.1`);
    expect(await listening(url)).toBe(true);
    // Previews turned off with the address unchanged: the link closes, and that is what is said.
    await runScouts(f.paths, "features", [FIXTURE.house, "preview=off"], { "preview-host": "127.0.0.1" });
    expect(said).toContain("1 preview closed");
    expect(said.some((line) => line.includes("stay open"))).toBe(false);
    expect(await listening(url)).toBe(false);
    // On again, another link host: the open link closes, reported.
    await runScouts(f.paths, "features", [FIXTURE.house, "preview=on"], {});
    const next = await openOne(3001);
    await runScouts(f.paths, "features", [FIXTURE.house], { "preview-host": "localhost" });
    expect(said.at(-1)).toBe("1 preview closed");
    expect(said.filter((line) => line === "1 preview closed")).toHaveLength(2);
    expect(await listening(next)).toBe(false);
  } finally {
    log.mockRestore();
    await daemon.stop();
  }
}, 30_000);

/** Holds the reload's placement (the network's publication) until the returned release, from the next reload on. */
function holdPlacement(f: HouseholdFixture): { release(): void; reached: Promise<void> } {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const gateway = f.gateway as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> };
  const original = gateway.reconcile.bind(gateway);
  gateway.reconcile = async (...args: unknown[]) => { reached.resolve(); await gate.promise; gateway.reconcile = original; return original(...args); };
  return { release: () => gate.resolve(), reached: reached.promise };
}

test("a preview approved while a reload is placing, on the settings in force then, is closed once that reload publishes: turned off, or its link host changed; the save reports it", async () => {
  for (const change of ["off", "host"] as const) {
    const f = await householdFixture();
    await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
    f.runtime.output = () => "READY";
    fakeDial(f, []);
    const daemon = await f.start();
    try {
      await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
      const held = holdPlacement(f);
      const saving = f.api("PUT", `/api/houses/${FIXTURE.house}/features`, change === "off"
        ? { features: { preview: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }
        : { features: {}, preview: { bindAddress: "127.0.0.1", publicHost: "localhost" } });
      await held.reached; // its cancellation pass is over; the new config is not published yet
      await call(f, FIXTURE.bot, "preview_open", { port: 3000, title: "App", reason: "Review the page" });
      await f.channel!.press(await cardFor(f, 3000), 0, "Open for 15 minutes");
      await until(async () => ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).some((view) => view.status === "active"));
      const url = ((await f.api("GET", PREVIEWS))!.body as PreviewView[])[0]!.url!;
      expect(url).toStartWith("http://127.0.0.1:"); // on the settings in force while it was approved
      expect(await listening(url)).toBe(true);
      held.release();
      const answer = (await saving)!;
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ previews: { closed: 1 } });
      expect(await listening(url)).toBe(false);
      expect((await f.api("GET", PREVIEWS))!.body).toEqual([]);
    } finally {
      await daemon.stop();
    }
  }
}, 60_000);

test("two saves racing over one open link: it is closed once, and counted once between them", async () => {
  const f = await householdFixture();
  await f.config.setHouseFeatures(FIXTURE.house, { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  f.runtime.output = () => "READY";
  fakeDial(f, []);
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    await call(f, FIXTURE.bot, "preview_open", { port: 3000, title: "App", reason: "Review the page" });
    await f.channel!.press(await cardFor(f, 3000), 0, "Open for 15 minutes");
    await until(async () => ((await f.api("GET", PREVIEWS))!.body as PreviewView[]).some((view) => view.status === "active"));
    const body = { features: {}, preview: { bindAddress: "127.0.0.1", publicHost: "localhost" } };
    const answers = await Promise.all([f.api("PUT", `/api/houses/${FIXTURE.house}/features`, body), f.api("PUT", `/api/houses/${FIXTURE.house}/features`, body)]);
    const closed = answers.map((answer) => (answer!.body as { previews?: { closed: number } }).previews?.closed);
    expect(closed.sort()).toEqual([0, 1]);
  } finally {
    await daemon.stop();
  }
}, 30_000);
