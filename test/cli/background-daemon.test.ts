import { expect, test } from "bun:test";
import { ensureDaemon, pluginSetupPath } from "../../src/cli/background-daemon";

/*
 * `house onboard` with no Household running (M1): what it asks of one (a plugin's setup, a Claude sign-in's VM) brings
 * one up in the background, never in its own process, waits for it (bounded), and says in plain words when it does not
 * come. The daemon's answer and the starter are injected.
 */

const TELEGRAM = { id: "telegram", label: "Telegram", on: true, kinds: ["telegram-dm", "telegram-group"] };

/** A Household that answers once it was started and asked `after` times since; how often it was started and asked. */
function household(after: number) {
  const state = { started: 0, asked: 0 };
  return {
    state,
    up: async () => { state.asked++; return state.started > 0 && state.asked > after; },
    start: () => { state.started++; },
  };
}

test("no Household running: a plugin's setup path starts one in the background, waits until it answers, then goes on", async () => {
  const daemon = household(3);
  const said: string[] = [];
  const ensure = () => ensureDaemon({ up: daemon.up, start: daemon.start, log: "/state/daemon.log", say: (text) => void said.push(text), wait: async () => {} });
  const path = pluginSetupPath([TELEGRAM], ensure);
  expect(await path("telegram-dm", "bot-name")).toBe("/api/plugins/telegram/setup/bot-name");
  expect(daemon.state.started).toBe(1);
  expect(said).toEqual(["Starting Household in the background (its log: /state/daemon.log)…"]);
  // Running now: asked, never started again.
  expect(await path("telegram-group", "watch")).toBe("/api/plugins/telegram/setup/watch");
  expect(daemon.state.started).toBe(1);
});

test("a Household started in the background that never answers: a bounded wait, then plain words saying what to do", async () => {
  const daemon = household(Number.POSITIVE_INFINITY);
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const ensure = ensureDaemon({ up: daemon.up, start: daemon.start, log: "/state/daemon.log", say: () => {}, timeoutMs: 10_000, wait: async (ms) => { clock += ms; } });
    await expect(ensure).rejects.toThrow("Household did not answer within 10 s of starting in the background (its log: /state/daemon.log): run `house start` in another terminal, then run `house onboard` again; what is set up so far is kept");
  } finally { Date.now = realNow; }
  expect(daemon.state.started).toBe(1);
});

test("a plugin off, failed or unknown is said before anything is started", async () => {
  const daemon = household(0);
  const ensure = () => ensureDaemon({ up: daemon.up, start: daemon.start, log: "l", say: () => {}, wait: async () => {} });
  await expect(pluginSetupPath([{ ...TELEGRAM, on: false }], ensure)("telegram-dm", "watch")).rejects.toThrow("plugin Telegram is off: turn it on first (`house plugin enable telegram`)");
  await expect(pluginSetupPath([{ ...TELEGRAM, on: false, failed: true }], ensure)("telegram-dm", "watch")).rejects.toThrow("plugin Telegram is not working");
  await expect(pluginSetupPath([TELEGRAM], ensure)("matrix-room", "watch")).rejects.toThrow("no messenger sets up channels of kind matrix-room");
  expect(daemon.state.started).toBe(0);
});
