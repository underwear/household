import type { LoginServiceOffer } from "../../src/cli/service";
import { createPlaceholderJwt } from "../../src/plugins/codex/daemon";
import { expect, test } from "bun:test";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { HouseholdError } from "../../src/core/errors";
import { knownAgents, setupCatalogOf } from "../../src/app/agents";
import { configCheck } from "../../src/app/kinds";
import { describedHarnesses, readBundled } from "../../src/app/bundled-kinds";
import { bundledPlugins } from "../../src/app/plugins";
import { offHarnessWords } from "../../src/core/onboarding";
import { withBundledKinds, withBundledPlatforms } from "../plugins/http-channel-kit";
import { onboard, onboardingStart, runnableNow, setupRefusesBot, setupThroughDaemon, type OnboardDeps, type SetupPlan } from "../../src/cli/onboard";
import { z } from "zod";
import { petCpuSchema, petMemorySchema } from "../../src/core/resources";
import { fieldErrors } from "../../src/app/web-routes";
import type { Terminal } from "../../src/cli/terminal";
import { houseFeatures } from "../../src/core/house-features";
import { ConfigStore, type WriteGate } from "../../src/infra/config-store";
import { editOrRoute, type EditPlan } from "../../src/app/config-writes";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { restoreMarkerFile } from "../../src/infra/restore-marker";
import { existsSync, writeFileSync } from "node:fs";
import { changeStore, pluginFacts, readerWith, type Facts } from "../../src/cli/stores";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { signInThroughDaemon } from "../../src/cli/signin";
import { daemonWithRoutes, DEVICE_CODE, DEVICE_URL } from "./daemon-with-routes";

const TOKEN = "4242:good-token-of-the-house-bot-0001";
const OTHER = "4343:good-token-of-another-bot-00001";
const BOTS: Record<string, string> = { [TOKEN]: "@house_bot", [OTHER]: "@other_bot" };

/** A terminal that answers from a script, in order, and keeps what was said. */
function scripted(script: string[]) {
  const answers = [...script];
  const said: string[] = [];
  const asked: string[] = [];
  const next = async (question: string) => {
    asked.push(question);
    if (answers.length === 0) throw new Error(`no answer scripted for: ${question}\n--- said:\n${said.join("\n")}`);
    return answers.shift()!;
  };
  const answered = async (question: string) => { const answer = await next(question); said.push("<answer>"); return answer; };
  // A question that can be taken back (a wait): taken back before it is answered when the wait ends at once;
  // "<wait>" leaves it unanswered until then.
  const ask = async (question: string, signal?: AbortSignal) => {
    if (!signal) return answered(question);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (signal.aborted) return "";
    if (answers[0] === "<wait>") {
      answers.shift();
      await new Promise((resolve) => signal.aborted ? resolve(undefined) : signal.addEventListener("abort", resolve, { once: true }));
      return "";
    }
    return answered(question);
  };
  const terminal: Terminal = { say: (text = "") => { said.push(text); }, ask, secret: answered };
  return { terminal, said: () => said.filter((text) => text !== "<answer>").join("\n"), saidLines: () => [...said], asked, left: () => answers.length };
}

function setup(overrides: Partial<OnboardDeps> = {}) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const config = new ConfigStore(paths.configFile, withBundledKinds, [], configCheck(knownAgents(), undefined, withBundledPlatforms, withBundledKinds));
  const calls: string[] = [];
  const deps: Omit<OnboardDeps, "terminal"> = {
    config, capacity: { cpus: 8, memoryMiB: 16384 },
    async checkBot(token) {
      if (!BOTS[token]) throw new Error("Telegram does not know this bot token");
      return { own: { token }, also: [], bot: BOTS[token] };
    },
    async checkSlack(tokens, member) {
      if (!/^U[A-Z0-9]+$/.test(member)) throw new Error("Copy your member ID from your Slack profile");
      return { own: tokens, also: [], chat: "T0123456789:D0123456789", owner: `T0123456789:${member}` };
    },
    async watch(_token, { group, onContact, onGroup }) {
      onContact({ id: "777", name: "Igor", username: "igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
      return "done";
    },
    checkGroup: async (_token, chat) => ({ id: chat, title: "Home", problems: [] }),
    botName: async (token) => BOTS[token],
    // What setup offers, as the registry's harnesses and sources declare it; a sign-in through the daemon, faked.
    setup: setupCatalogOf(withClaudeCode()),
    agents: withClaudeCode(),
    signin: async (source, name) => {
      calls.push(`${source} ${name}`);
      await config.addKey(name, source === "codex-chatgpt" ? { provider: "openai", value: "sk-codex-test" } : { provider: "anthropic", value: "claude-signin:org-1" });
    },
    missing: async () => [],
    daemonUp: async () => false,
    ensureDaemon: async () => { calls.push("ensure"); },
    notifyDaemon: async () => { calls.push("notify"); },
    startDaemon: async () => { calls.push("start"); },
    // With a daemon up, what it is handed is applied by it (here: the same store), its answer saying so.
    commit: async (_plan, offline) => ({ ...(await offline(config)), ...((await (overrides.daemonUp ?? deps.daemonUp)()) ? { via: "daemon" as const } : {}) }),
    ...overrides,
  };
  /** Runs onboarding with these answers; fails if any is left over. */
  const run = async (answers: string[], more: Partial<OnboardDeps> = {}, wrap: (terminal: Terminal) => Terminal = (terminal) => terminal) => {
    const io = scripted(answers);
    await onboard({ ...deps, ...more, terminal: wrap(io.terminal) });
    expect(io.left()).toBe(0);
    return io;
  };
  const house = async (name = "home") => (await config.load()).houses.find((each) => each.name === name)!;
  return { config, calls, run, house, paths };
}

/** The group the bot is found in. */
const GROUP = "-1001234567890";
/**
 * The first run with Enter nearly everywhere, not starting the daemon: Claude by subscription, workspace home with its
 * suggested budget, a Telegram group with topics found by watching the bot; then the bot, on its harness's defaults.
 */
const FIRST = [
  "", "2", "sk-ant-oat01-onboard-test", // Claude, its subscription token, the token
  "", "", "",                          // home, 4 vCPU, 8 GiB (half of the 8 / 16 GiB machine)
  "3", TOKEN, "",                      // a group with topics: the bot; Igor wrote, "that's me"; the group was found
  "", "",                              // its bot: the harness's default model and effort
  "n",
];

test("Enter all the way: a Claude key, a workspace with a budget, a group found by itself with its owner, and the workspace's bot", async () => {
  const { config, calls, run, house } = setup();
  const io = await run([...FIRST.slice(0, -1), ""]);
  expect((await config.load()).keys).toMatchObject([{ name: "claude", provider: "anthropic", value: "sk-ant-oat01-onboard-test", note: "Claude subscription token" }]);
  const home = await house();
  expect(home.resources).toEqual({ cpus: 4, memoryMiB: 8192 });
  expect(home.people.owners).toMatchObject([{ platform: "telegram", id: "777" }]);
  expect(home.channels).toMatchObject([{ kind: "telegram-group", chat: GROUP, token: TOKEN, pets: ["assistant"] }]);
  expect(home.pets).toMatchObject([{ name: "assistant", title: "Assistant", agent: "claude-code-tmux", key: "claude", cpus: 2, memoryMiB: 1024 }]);
  // Setup turns no helper on, and asks about none: a new workspace's features as `createHouse` makes them, no General scout.
  expect(houseFeatures(home)).toMatchObject({ scouts: false, sideworkers: false });
  expect(home.legacyScouts).toBeUndefined();
  expect(calls).toEqual(["start"]);
  const said = io.said();
  expect(said).toContain("1/4  Account");
  expect(said).not.toContain("5/");
  expect(said).not.toContain("Saved keys"); // none yet
  // The messengers, in this order, with no marks: Enter takes the first.
  expect(said).toContain([
    "Where will you talk to your bots?",
    "  1) Telegram, Bot DM Basic — Your private chat with a bot of yours. Every bot answers there: call one by name, or reply to it.",
    "  2) Telegram, Bot DM Threaded — Your private chat with a bot of yours, a thread per bot. Needs Threaded Mode on in BotFather.",
    "  3) Telegram, Groups with topics — A group of yours with Topics on, a topic per bot. People you add can talk to the bots as guests.",
    "  4) Slack DM — A direct message with a Slack app of yours. Bots answer in threads.",
    "  5) Skip for now — add a channel later in the admin",
  ].join("\n"));
  expect(said).not.toContain("[beta]");
  expect(said).not.toMatch(/scout|sideworker/i); // not set up here, nor asked about
  expect(said).toContain("1. In Telegram, open @BotFather (https://t.me/BotFather), send /newbot");
  expect(said).toContain("Household finds the group by itself: Add @house_bot to your group as an admin"); // read, it is found
  expect(said).toContain("✓ message from Igor (@igor)");
  expect(said).toContain("✓ group Home");
  // Each step ends on one ✓ line, a blank line before it and one before what comes next.
  for (const done of ["✓ Got your Claude subscription token", "✓ Workspace home: 4 vCPU, 8 GiB", "✓ @house_bot is ready in group Home"]) {
    const at = io.saidLines().indexOf(done);
    expect([io.saidLines()[at - 1], io.saidLines()[at + 1]]).toEqual(["", ""]);
  }
  expect(said.indexOf("✓ Got everything. Setting it up, please wait…")).toBeGreaterThan(said.indexOf("✓ @house_bot is ready in group Home"));
  // Never two blank lines in a row.
  expect(io.saidLines().filter((text, index, all) => text === "" && all[index - 1] === "")).toEqual([]);
  // The end, Household stopped: one ✓ block, then starting it offered; accepted, what to do next, then it starts.
  const lines = io.saidLines().join("\n");
  const end = lines.slice(lines.indexOf("✓ Got everything."));
  expect(end).toStartWith([
    "✓ Got everything. Setting it up, please wait…",
    "",
    "✓ Done: workspace home, bot assistant in @house_bot",
    "",
    "<answer>", // Start Household now?
    "",
    "Then:",
    "  Write in your Telegram group: each bot has its own topic there. Its first answer can take a minute or two, while the bot's image downloads.",
    "  house dashboard   open the web admin",
    "  house status      see when it is ready",
    "",
    "Tip: the household plugin lets your coding assistant run Household for you:",
  ].join("\n"));
  expect(end).not.toContain("Added:");
  expect(end).not.toContain("house start");
  // Every answer is followed by a blank line: no wall of text.
  expect(io.saidLines().filter((text, index, all) => all[index - 1] === "<answer>" && text !== "")).toEqual([]);
});

test("the bot step: its harness's models, then the chosen model's efforts, defaults marked; Enter keeps them and writes none", async () => {
  const { run, house } = setup();
  const io = await run([...FIRST.slice(0, -1), ""]);
  const said = io.said();
  expect(said).toContain([
    "4/4  Bot",
    "Which model will Assistant run on?",
    "  1) opus [default]",
    "  2) sonnet",
    "  3) haiku",
    "  4) fable",
  ].join("\n"));
  expect(said).toContain([
    "How hard should it think (reasoning effort)?",
    "  1) low",
    "  2) medium [default]",
    "  3) high",
    "  4) xhigh",
    "  5) max",
  ].join("\n"));
  expect(io.asked).toContain("[2] "); // Enter takes the marked effort, not the first
  expect(said).toContain("✓ Bot Assistant: Claude Code · opus · effort medium");
  const [pet] = (await house()).pets;
  expect([pet!.model, pet!.reasoningEffort]).toEqual([undefined, undefined]); // it follows the harness's defaults
});

test("the bot step: a default that is none of the harness's models, or no effort of the model's own: Enter follows the harness and writes nothing", async () => {
  const base = withClaudeCode();
  const claude = base.get("claude-code-tmux")!;
  // A harness that picks its own model ("auto"), its models declaring efforts but none as their own.
  const auto = { ...claude, defaultModel: "auto", acceptsModel: (id: string) => id === "auto" || claude.models.includes(id), modelOptions: (model: string) => { const { defaultReasoningEffort: _, ...rest } = claude.modelOptions!(model); return rest; } };
  const map = new Map(base);
  map.set("claude-code-tmux", auto as never);
  const agents = Object.assign(map, { installed: base.installed }) as unknown as typeof base;
  const enter = setup({ agents });
  const io = await enter.run([...FIRST.slice(0, -3), "", "n"]); // Enter: the harness's own model; no effort asked of it
  expect(io.said()).toContain("  1) Harness default (auto) [default]");
  expect(io.said()).not.toContain("reasoning effort");
  expect((await enter.house()).pets[0]).not.toHaveProperty("model");
  const opus = setup({ agents });
  const chose = await opus.run([...FIRST.slice(0, -3), "2", "", "n"]); // opus; Enter: the harness's own effort
  expect(chose.said()).toContain("  1) Harness default [default]");
  expect((await opus.house()).pets[0]).toMatchObject({ model: "opus" });
  expect((await opus.house()).pets[0]).not.toHaveProperty("reasoningEffort");
});

test("the bot step: an effort of its own goes with the model shown, so a default changed before setup writes is not the one made", async () => {
  const base = withClaudeCode();
  const claude = base.get("claude-code-tmux")!;
  // What the change's own store reads as setup writes: the harness's default has become sonnet meanwhile.
  const map = new Map(base);
  map.set("claude-code-tmux", { ...claude, defaultModel: "sonnet" } as never);
  const later = Object.assign(map, { installed: base.installed }) as unknown as typeof base;
  const sent: unknown[] = [];
  const run = setup({ harnessesIn: () => later });
  await run.run([...FIRST.slice(0, -3), "", "3", "n"], { commit: async (plan, offline) => { sent.push(plan.bot); return offline(run.config); } }); // Enter: opus, as shown; effort high
  expect(sent).toEqual([{ model: "opus", reasoningEffort: "high" }]);
  expect((await run.house()).pets[0]).toMatchObject({ model: "opus", reasoningEffort: "high" });
});

test("the bot step: another model and effort chosen are written with the bot, here and through the running Household", async () => {
  const chose = [...FIRST.slice(0, -3), "2", "3", "n"]; // sonnet, high
  const here = setup();
  await here.run(chose);
  expect((await here.house()).pets).toMatchObject([{ name: "assistant", model: "sonnet", reasoningEffort: "high" }]);
  const sent: unknown[] = [];
  const running = setup({ daemonUp: async () => true, async watch(_token, { group, onContact, onGroup, onListen }) {
    onListen?.("listen-1");
    onContact({ id: "777", name: "Igor" });
    if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
    return "done";
  } });
  await running.run(chose.slice(0, -1), { commit: async (plan) => {
    const routed = setupThroughDaemon(plan);
    if (typeof routed === "string") throw new HouseholdError(routed);
    return routed(async (call) => { sent.push(call.body); return { house: { pets: [{ name: "assistant" }] } }; });
  } });
  expect(sent).toMatchObject([{ bot: { model: "sonnet", reasoningEffort: "high" } }]);
});

const WEBHOOK = { id: "webhook-0123456789abcdef", says: "This bot sends its updates to a webhook (hooks.example.com). Household needs it removed to receive messages.", ask: "Remove it? Messages waiting for that webhook are discarded.", declined: "The webhook stays, so Household can't see messages to the bot: you type your ids instead." };

/** A messenger whose new bot has a webhook, scripted: what was fixed and how the bot was waited for. */
function webhookDeps(over: Partial<OnboardDeps> = {}) {
  const fixed: string[] = [];
  const watched: (boolean | undefined)[] = [];
  const deps: Partial<OnboardDeps> = {
    botProblem: async () => (fixed.length ? undefined : WEBHOOK),
    fixBotProblem: async (_token, house, kind, id) => { fixed.push(`${house} ${kind} ${id}`); },
    async watch(_token, { group, onContact, onGroup, read }) {
      watched.push(read);
      if (read === false) return "timeout";
      onContact({ id: "777", name: "Igor", username: "igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
      return "done";
    },
    ...over,
  };
  return { deps, fixed, watched };
}

test("a new bot its messenger can't read (a webhook): asked first, by the messenger's words; a yes fixes it and the wait goes on", async () => {
  const { deps, fixed, watched } = webhookDeps();
  const yes = setup(deps);
  const io = await yes.run([...FIRST.slice(0, 8), "y", ...FIRST.slice(8)]);
  expect(io.said()).toContain(WEBHOOK.says);
  expect(io.asked).toContain("Remove it? Messages waiting for that webhook are discarded. [y/N] ");
  expect([fixed, watched]).toEqual([["home telegram-group webhook-0123456789abcdef"], [undefined]]);
  expect((await yes.house()).people.owners).toMatchObject([{ id: "777" }]);
});

test("a no: said why, the bot not read (the wait kept), the ids typed, no message prompt, and the end says the bot may not hear you, not to write to it", async () => {
  const { deps, fixed, watched } = webhookDeps({ botProblem: async () => WEBHOOK });
  const no = setup(deps);
  const io = await no.run([...FIRST.slice(0, 8), "", "999", GROUP, ...FIRST.slice(9)]);
  expect(io.said()).toContain(WEBHOOK.declined);
  expect(io.said()).not.toContain("send the bot any message");
  // Its group: what it needs, its id typed; nothing said to be found by itself.
  expect(io.said()).toContain("Add @house_bot to your group as an admin (Manage topics, Delete messages), and type the group's id below.");
  // Nothing is read, so nothing is found by itself: not before the token either.
  expect(io.said()).not.toContain("finds the group by itself");
  expect([fixed, watched]).toEqual([[], [false]]);
  expect((await no.house()).people.owners).toMatchObject([{ id: "999" }]);
  const end = io.said().slice(io.said().indexOf("✓ Done:"));
  expect(end).toContain(`! @house_bot may not hear you yet. ${WEBHOOK.declined}`);
  expect(end).not.toContain("Write in your Telegram group");
  expect(end).not.toContain("first answer can take");
});

test("a yes the fix refuses (the webhook changed meanwhile): said, checked again and asked again; a second yes fixes it", async () => {
  const moved = { ...WEBHOOK, id: "webhook-fedcba9876543210", says: "This bot sends its updates to a webhook (elsewhere.example.net)." };
  let fixes = 0;
  const { deps, watched } = webhookDeps({
    botProblem: async () => (fixes === 0 ? WEBHOOK : fixes === 1 ? moved : undefined),
    fixBotProblem: async (_token, _house, _kind, id) => {
      fixes++;
      if (id === WEBHOOK.id) throw new HouseholdError("this bot's webhook changed since you were asked (it goes to elsewhere.example.net now): check the bot again");
    },
  });
  const run = setup(deps);
  const io = await run.run([...FIRST.slice(0, 8), "y", "y", ...FIRST.slice(8)]);
  expect(io.said()).toContain("changed since you were asked");
  expect(io.said()).toContain(moved.says);
  expect([fixes, watched]).toEqual([2, [undefined]]);
});

test("a check that fails is said and can be tried again; given up, the bot is taken as one kept (ids typed, the end says why)", async () => {
  let checks = 0;
  const { deps, watched } = webhookDeps({ botProblem: async () => { checks++; throw new HouseholdError("Telegram getWebhookInfo failed: no answer in time"); } });
  const run = setup(deps);
  const io = await run.run([...FIRST.slice(0, 8), "", "n", "999", GROUP, ...FIRST.slice(9)]); // check again: yes, then no
  expect(checks).toBe(2);
  expect(io.said()).toContain("Household could not check the bot (Telegram getWebhookInfo failed: no answer in time).");
  expect(watched).toEqual([false]);
  expect(io.said()).toContain("may not hear you yet. Household could not check whether a webhook keeps it from being read: if it does not answer, remove the bot's webhook (deleteWebhook for this bot), and the channel resumes by itself.");
  expect(io.said()).not.toContain("run this setup again");
});

test("a running Household of an older release, which can't check: said once, and the bot waited for as ever", async () => {
  const { deps, watched } = webhookDeps({ botProblem: async () => "older" });
  const run = setup(deps);
  const io = await run.run([...FIRST.slice(0, -3), "n"]); // no model or effort asked of it
  expect(io.said()).toContain("The running Household is older: restart it to use this setup.");
  expect(watched).toEqual([undefined]);
  expect((await run.house()).people.owners).toMatchObject([{ id: "777" }]);
});

/** v0.27.0's setup body, as strict as it was (`src/app/web-routes.ts` at that tag): no `bot`. */
const SETUP_BODY_V0270 = z.strictObject({
  key: z.union([z.string(), z.strictObject({ name: z.string(), saw: z.strictObject({ provider: z.string(), kind: z.string().nullable() }) }), z.strictObject({ name: z.string(), provider: z.string(), value: z.string(), note: z.string().nullish() })]),
  workspace: z.strictObject({ name: z.string(), cpus: petCpuSchema, memoryMiB: petMemorySchema }),
  channel: z.union([
    z.strictObject({ telegram: z.strictObject({ listen: z.string(), owner: z.string(), chat: z.string().nullish() }) }),
    z.strictObject({ slack: z.strictObject({ token: z.string(), appToken: z.string(), member: z.string() }) }),
  ]).nullish(),
});

test("a running Household of an older release: no model or effort offered, said once; the defaults' setup is one its strict body takes", async () => {
  // As main.ts asks it: a body of `bot` alone, which v0.27.0 refuses naming `bot`, today's for what is missing.
  const old = SETUP_BODY_V0270.safeParse({ bot: {} });
  expect(setupRefusesBot(400, { error: fieldErrors(old.error!, SETUP_BODY_V0270) })).toBe(true);
  expect(setupRefusesBot(400, { error: "key: Invalid input" })).toBe(false);
  for (const older of [{ setupTakesBot: async () => false }, { botProblem: async () => "older" as const }]) {
    const sent: unknown[] = [];
    const run = setup({ daemonUp: async () => true, ...older, async watch(_token, { group, onContact, onGroup, onListen }) {
      onListen?.("listen-1");
      onContact({ id: "777", name: "Igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
      return "done";
    } });
    const io = await run.run(FIRST.slice(0, -3), { commit: async (plan) => {
      const routed = setupThroughDaemon(plan);
      if (typeof routed === "string") throw new HouseholdError(routed);
      return routed(async (call) => { sent.push(call.body); return { house: { pets: [{ name: "assistant" }] } }; });
    } });
    expect(io.said()).toContain("The running Household is older: restart it to choose a model here; continuing with the defaults.");
    expect(io.said()).not.toContain("Which model will");
    expect(sent).toHaveLength(1);
    expect(SETUP_BODY_V0270.safeParse(sent[0]).success).toBe(true);
  }
});

test("the ChatGPT step signs in through the daemon's real routes: its link and code shown, the key it saves used for the bot", async () => {
  const { config, paths, run, house } = setup({ daemonUp: async () => true });
  // The real routes behind the control socket (the sign-in's Codex faked): what onboarding reads is what they answer.
  const daemon = await daemonWithRoutes(paths, config, { deviceDoneAt: 2 });
  try {
    const io = await run(["2", "", "lab", "1", "0.5", "1", TOKEN, "n", "555", "", ""], {
      signin: (source, name, terminal) => signInThroughDaemon(paths, terminal, source, name, { pollMs: 5, brief: true }),
    });
    // The step says only what to do, then a blank line, its ✓, and a blank line before the next step: no steps first,
    // nothing on starting Household or on what the sign-in is.
    const lines = io.saidLines();
    const open = lines.indexOf(`Open ${DEVICE_URL} on any device, sign in, and enter the code ${DEVICE_CODE}.`);
    expect(lines.slice(open - 2, open + 5)).toEqual(["<answer>", "", lines[open]!, "", "✓ Signed in to ChatGPT", "", "2/4  Workspace"]);
    for (const padding of ["Start the sign-in", "Starting", "Signing key", "Household's own", "stays with Household", "Setup goes on by itself", "device codes", "Sign in to ChatGPT\n"]) expect(io.said()).not.toContain(padding);
    expect((await config.load()).keys).toMatchObject([{ name: "chatgpt", provider: "openai", value: "codex-chatgpt:own-account" }]);
    expect((await house("lab")).pets).toMatchObject([{ name: "assistant", agent: "codex-app-server", key: "chatgpt" }]);
    expect(daemon.said()).toContain("POST /api/sources/codex-chatgpt/signin");
  } finally { await daemon.stop(); }
}, 20_000);

test("the Claude step signs in through the daemon's real routes: its link, the code asked for, then one ✓ line", async () => {
  const { config, paths, run } = setup({ daemonUp: async () => true });
  const daemon = await daemonWithRoutes(paths, config);
  try {
    const io = await run(["1", "1", "code-from-page", "lab", "1", "0.5", "5", "", ""], {
      signin: (source, name, terminal) => signInThroughDaemon(paths, terminal, source, name, { pollMs: 5, brief: true }),
    });
    const lines = io.saidLines();
    const open = lines.indexOf("Open this on any device and sign in to the account your bots should use:");
    expect(lines.slice(open - 2, open + 7)).toEqual(["<answer>", "", lines[open]!, "  https://claude.example/oauth?state=abc", "<answer>", "", "✓ Signed in to Claude", "", "2/4  Workspace"]);
    expect(io.asked).toContain("Paste the code Claude shows: ");
    for (const padding of ["Signing key", "Starting", "Household renews it", "this account's connectors.", "Sign in to Claude\n"]) expect(io.said()).not.toContain(padding);
    expect((await config.load()).keys.map(({ name }) => name)).toEqual(["claude"]);
  } finally { await daemon.stop(); }
}, 20_000);

test("wrong answers are said and asked again; Codex signs in; a plain chat; a running daemon is told, not started", async () => {
  const { calls, run, house } = setup({ daemonUp: async () => true });
  const io = await run([
    "2", "",                     // ChatGPT / OpenAI, with ChatGPT
    "Bad Name", "lab",           // workspace
    "0", "1", "0.3", "0.5",      // its budget: outside, then inside the bounds
    "", "123:nope", TOKEN,       // Enter: Bot DM Basic, the first; the token refused, then good
    "n", "abc", "555",           // not me; a typed id, wrong then right
    "", "",                      // its bot: the defaults
  ]);
  const lab = await house("lab");
  expect(lab.resources).toEqual({ cpus: 1, memoryMiB: 512 });
  expect(lab.channels).toMatchObject([{ kind: "telegram-dm", chat: "555", pets: ["assistant"] }]);
  expect(lab.pets).toMatchObject([{ name: "assistant", agent: "codex-app-server", key: "chatgpt", cpus: 1, memoryMiB: 512 }]); // as much as the budget allows
  expect(lab.people.owners).toMatchObject([{ id: "555" }]);
  // A ChatGPT sign-in is the daemon's too; written through the running Household, which applies it: no reload after.
  expect(calls).toEqual(["ensure", "codex-chatgpt chatgpt"]);
  expect(io.said()).toContain("Telegram does not know this bot token");
  expect(io.said()).toContain("a whole number from 1 to 8");
  expect(io.said()).toContain("Write to @house_bot in Telegram.");
});

test("run again with Enter: saved keys apart from new ones; what there is is picked and kept; nothing is added", async () => {
  const { config, run } = setup();
  await run(FIRST);
  const before = await config.load();
  const io = await run(["", "", "n"]); // the saved claude key, workspace home (its channel kept), no start
  const said = io.said();
  expect(said).toContain("You have Household set up already");
  expect(said).toContain("workspace home: @house_bot, assistant");
  expect(said.indexOf("Saved keys")).toBeGreaterThan(-1);
  expect(said.indexOf("Saved keys")).toBeLessThan(said.indexOf("Add a new key"));
  expect(said).toContain("Kept as it was: key claude, workspace home, @house_bot, bots assistant");
  expect(said).not.toContain("Added:");
  expect(await config.load()).toEqual(before);
});

test("GPT M5: a saved Claude sign-in key whose note an older release generated (its email, its org) is offered with the fixed note", async () => {
  const { config, run } = setup();
  await run(FIRST);
  await config.addKey("old", { provider: "anthropic", value: "claude-signin:org-1", note: "Claude sign-in: someone@example.org · Example Org" });
  const said = (await run(["", "", "n"])).said();
  expect(said).toContain("old ");
  expect(said).toContain("Claude sign-in");
  expect(said).not.toContain("someone@example.org");
});

test("run again with a new key: an Anthropic API key, with its guide; the bot stays as it is", async () => {
  const { config, run, house } = setup();
  await run(FIRST);
  const io = await run(["2", "3", "sk-ant-api03-second", "", "n"]); // add Claude, by an API key; home (its channel kept)
  expect(io.said()).toContain("API keys in the Claude Console (https://platform.claude.com/settings/keys)");
  expect((await config.load()).keys.map((key) => key.name)).toEqual(["claude", "anthropic"]);
  expect((await house()).pets.map((pet) => [pet.name, pet.key])).toEqual([["assistant", "claude"]]);
  expect(io.said()).toContain("✓ Got your Anthropic API key");
});

test("a workspace there is keeps its channel: a new bot or another channel is the admin's, said so (its check goes through Household, whose setup makes new workspaces only)", async () => {
  const { run, house } = setup();
  await run(FIRST);
  const io = await run(["", "", "n"]);
  expect(io.said()).toContain("To change its channel or add another, use the admin (house dashboard).\n\n✓ home talks through @house_bot\n");
  expect((await house()).channels).toMatchObject([{ chat: GROUP, token: TOKEN }]);
});
test("a new workspace next to one there is: its own name, budget, channel and bot", async () => {
  const { config, run } = setup();
  await run(FIRST);
  await run(["", "2", "home", "", "", "", "3", OTHER, "", "", "", "n"]); // home is taken: the offered name
  const houses = (await config.load()).houses;
  expect(houses.map((house) => house.name)).toEqual(["home", "home-2"]);
  expect(houses[1]).toMatchObject({ resources: { cpus: 4, memoryMiB: 8192 }, channels: [{ token: OTHER, chat: GROUP }], pets: [{ name: "assistant", key: "claude" }] });
});

test("nothing found by watching, or the watch fails: the ids are asked for, and the group is checked until it is ready", async () => {
  for (const watch of [async () => "timeout" as const, async () => { throw new Error("getUpdates: 409 Conflict"); }]) {
    let checks = 0;
    const checkGroup = async (_token: string, chat: string) => ({ id: chat, title: "Home", problems: checks++ === 0 ? ["turn on Topics in the group's settings"] : [] });
    const { run, house } = setup({ watch, checkGroup });
    const io = await run([...FIRST.slice(0, 8), "999", "12345", GROUP, "", "", "", "n"]); // the owner's id; the group's, wrong then right; Enter to check again
    expect((await house()).people.owners).toMatchObject([{ id: "999" }]);
    expect((await house()).channels).toMatchObject([{ chat: GROUP }]);
    expect(io.said()).toContain("a negative number starting with -100");
    expect(io.said()).toContain("! group Home still needs: turn on Topics in the group's settings");
    expect(io.said()).toContain("✓ @house_bot is ready in group Home");
    expect(checks).toBe(2);
  }
});

test("a group found with something missing: said as it is found, and checked again until it is ready", async () => {
  let fixed = false;
  const { run, house } = setup({
    async watch(_token, { onContact, onGroup }) {
      onGroup({ id: GROUP, title: "Home", problems: ["make the bot an administrator of the group, with Manage topics and Delete messages"] });
      onContact({ id: "777", name: "Igor" });
      return "timeout";
    },
    checkGroup: async (_token, chat) => { const problems = fixed ? [] : ["give the bot the Delete messages right"]; fixed = true; return { id: chat, title: "Home", problems }; },
  });
  const io = await run([...FIRST.slice(0, 9), "", "", "", "", "n"]); // that's me; Enter to check again, twice
  expect((await house()).channels).toMatchObject([{ kind: "telegram-group", chat: GROUP }]);
  expect(io.said()).toContain("! group Home still needs: make the bot an administrator");
  expect(io.said()).toContain("! group Home still needs: give the bot the Delete messages right");
});

test("Slack: the app's two tokens, then the member ID finds the DM; the member becomes the owner", async () => {
  const { run, house } = setup();
  const io = await run([...FIRST.slice(0, 6), "4", "xoxb-not-it", `xoxb-${"1".repeat(24)}`, `xapp-${"2".repeat(24)}`, "me", "U0123456789", "", "", ""]); // and start: where to write is said
  const home = await house();
  expect(home.channels).toMatchObject([{ kind: "slack-private", chat: "T0123456789:D0123456789", pets: ["assistant"] }]);
  expect(home.people.owners).toMatchObject([{ platform: "slack", id: "T0123456789:U0123456789" }]);
  expect(io.said()).toContain("paste the Bot User OAuth Token");
  expect(io.said()).toContain("Copy your member ID from your Slack profile");
  expect(io.said()).toContain("Write to it in your DM with the Slack app.");
});

test("the channel can wait: the bot joins none, and the summary says so", async () => {
  const { run, house } = setup();
  const io = await run([...FIRST.slice(0, 6), "5", "", "", "n"]);
  const home = await house();
  expect(home.channels).toEqual([]);
  expect(home.pets).toMatchObject([{ name: "assistant" }]);
  expect(io.said()).toContain("bot assistant, no channel yet");
});

test("Enter at the sign-in question: the Claude sign-in, through the daemon (brought up in the background first, never in this process), saved as key claude", async () => {
  const { calls, config, run } = setup();
  await run(["", "", ...FIRST.slice(3)]);
  expect(calls.slice(0, 2)).toEqual(["ensure", "claude-signin claude"]);
  expect(calls).not.toContain("start");
  expect((await config.load()).keys).toMatchObject([{ name: "claude", value: "claude-signin:org-1" }]);
});

test("a Household that does not come up for the Claude sign-in: said in plain words, onboarding stops there, nothing half made", async () => {
  const { config, run } = setup({ ensureDaemon: async () => { throw new HouseholdError("Household did not answer within 60 s of starting in the background (its log: daemon.log): run `house start` in another terminal, then run `house onboard` again; what is set up so far is kept"); } });
  await expect(run(["", "", ...FIRST.slice(3)])).rejects.toThrow("run `house start` in another terminal, then run `house onboard` again");
  expect((await config.load()).keys).toEqual([]);
});

test("the model step, as the harnesses and sources declare it: providers, then each one's ways, then what to run (nothing is run here)", async () => {
  const { calls, run } = setup();
  const said = (await run(FIRST)).said();
  for (const line of [
    "How will Claude Code sign in?",
    "Sign in to Claude [recommended] — Pro, Max or Team. Your bots also get this account's claude.ai connectors. Sign in again about once a month.",
    "Claude subscription token — One token for a year, nothing to renew. No claude.ai connectors.",
    "Anthropic API key — Pay per use, billed by Anthropic.",
    "Claude subscription token",
    "  1. Install Claude Code on any computer (how (https://code.claude.com/docs/en/setup)).",
    "  2. Run claude setup-token and sign in with your Claude account in the browser.",
    "  3. Copy the token it prints (sk-ant-oat01-…, valid for a year) and paste it here.",
  ]) expect(said).toContain(line);
  expect(said).not.toContain("here now?");
  expect(calls).toEqual([]); // no command run for the token, no daemon asked
});

test("a pasted value only Household writes (a bot's placeholder, in a token's shape) is refused, and asked for again", async () => {
  const { config, run } = setup();
  const io = await run(["", "2", `sk-ant-oat01-household-placeholder-${"x".repeat(71)}AA`, "sk-ant-oat01-onboard-test", ...FIRST.slice(3)]);
  expect(io.said()).toContain("that value is the placeholder Household gives bots in place of a key, not a key: give the key itself");
  expect((await config.load()).keys).toMatchObject([{ name: "claude", value: "sk-ant-oat01-onboard-test" }]);
});

test("onboarding offers only harnesses that run bots now: an off one's saved key and provider left out; with none, how to turn one on", async () => {
  // Claude Code on, Codex off: its saved OpenAI key is not offered; Claude's key is.
  const claudeOnly = withClaudeCode(knownAgents() as never);
  const { config, run } = setup({ setup: setupCatalogOf(claudeOnly), agents: claudeOnly });
  await config.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-saved-0123456789" });
  const io = await run(["", ...FIRST.slice(3)]);
  expect(io.said()).not.toContain("ChatGPT");
  expect(io.said()).toContain("Saved keys");
  expect((await config.load()).houses[0]!.pets).toMatchObject([{ agent: "claude-code-tmux", key: "claude" }]);
  // Checked again as the bot is made: a harness gone off since setup read the catalog makes no bot.
  const stale = setup({ setup: setupCatalogOf(withClaudeCode()), agents: claudeOnly });
  await stale.config.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  await expect(stale.run(["", ...FIRST.slice(3)])).rejects.toThrow("Codex does not run bots now: turn it on in Settings → Plugins (`house plugin enable codex`), then set up the bot.");
  expect((await stale.config.load()).houses.flatMap((house) => house.pets)).toEqual([]);
  // Neither runs: setup stops before anything, saying how to turn one on.
  const off = setup({ setup: setupCatalogOf(knownAgents()), agents: knownAgents() });
  await expect(off.run([])).rejects.toThrow("No harness runs bots now: turn Claude Code or Codex on in Settings → Plugins (`house plugin enable claude-code` or `house plugin enable codex`) first.");
  expect((await off.config.load()).houses).toEqual([]);
});

test("Codex turned off in household.yaml while onboarding asks for the workspace: asked afresh before the workspace is made, nothing made; with the daemon up, its registry is asked", async () => {
  const both = withClaudeCode();
  const { config, run, paths } = setup({ setup: setupCatalogOf(both), agents: both });
  await config.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  const runnable = runnableNow({ daemonUp: async () => false, liveHarnesses: async () => [], sections: async () => (await new ConfigStore(paths.configFile, withBundledKinds, []).load()).plugins });
  expect(await runnable("codex-app-server")).toBe(true);
  // At the workspace's name, Codex is turned off (another terminal's `house plugin disable codex`, Household stopped).
  const wrap = (terminal: Terminal): Terminal => ({ ...terminal, ask: async (question, signal) => {
    if (question.includes("Name")) await config.setPlugin("codex", { enabled: false });
    return terminal.ask(question, signal);
  } });
  await expect(run(["", ...FIRST.slice(3)], { runnable }, wrap)).rejects.toThrow("Codex does not run bots now: turn it on in Settings → Plugins (`house plugin enable codex`), then set up the bot.");
  expect((await config.load()).houses).toEqual([]);
  // Turned off once the workspace is made (at the channel's question): asked afresh again before the bot, no bot.
  await config.setPlugin("codex", { enabled: true });
  let asked = 0;
  const later = (terminal: Terminal): Terminal => ({ ...terminal, ask: async (question, signal) => {
    if (++asked === 5) await config.setPlugin("codex", { enabled: false });
    return terminal.ask(question, signal);
  } });
  // Turned off by an edit of the config while it asks: refused either way (the edit moved the config's revision).
  await expect(run(["", ...FIRST.slice(3)], { runnable }, later)).rejects.toThrow(/Codex does not run bots now|the config changed while you were answering/);
  // Nothing of setup is written before its end: asked afresh as it is written, nothing made at all.
  expect((await config.load()).houses).toEqual([]);
  await config.createHouse("home");
  // Setup writes as one edit, under the config's lock: no other editor's change lands between its pieces (the bot is
  // written with the harness asked under that lock, from the config it is written into: `addPet`'s precondition).
  // With the daemon up: what its registry runs now, not the config.
  const live = runnableNow({ daemonUp: async () => true, liveHarnesses: async () => ["claude-code-tmux"], sections: async () => ({}) });
  expect([await live("codex-app-server"), await live("claude-code-tmux")]).toEqual([false, true]);
});

test("a pasted Codex placeholder (an API key's, or a ChatGPT sign-in's made for its account) is refused, and asked for again", async () => {
  const { config, run } = setup();
  const signin = createPlaceholderJwt("acct-onboard");
  const io = await run(["2", "2", signin, "sk-household-codex-placeholder-not-a-real-key", "sk-proj-onboard-test-0123", ...FIRST.slice(3)]);
  // The sign-in's placeholder fails onboarding's first look at an OpenAI key (sk-…); the API key's, the typed-key check.
  expect(io.said()).toContain("That does not look like an OpenAI API key (sk-…).");
  expect(io.said()).toContain("that value is the placeholder Household gives bots in place of a key, not a key: give the key itself");
  expect((await config.load()).keys).toMatchObject([{ name: "openai", provider: "openai", value: "sk-proj-onboard-test-0123" }]);
});

test("while it waits, Enter says again what it is waiting for; once the wait ends, the ids missing are asked for", async () => {
  const { run, house } = setup({
    watch: (_token, { onContact }) => {
      onContact({ id: "777", name: "Igor" });
      return new Promise((resolve) => setTimeout(() => resolve("timeout"), 30));
    },
  });
  const io = await run([...FIRST.slice(0, 8), "", "<wait>", "", GROUP, "", "", "n"]); // Enter while it waits; then it ends: that's me; the group's id
  expect(io.said()).toContain("Waiting for the group: Add @house_bot to your group as an admin (Manage topics, Delete messages); if it is in the group already, send /start@house_bot there.");
  expect(io.said()).not.toContain("Waiting for your private message"); // Igor wrote already
  expect((await house()).channels).toMatchObject([{ kind: "telegram-group", chat: GROUP }]);
});

test("a group stuck on something: another group's id can be typed at the check, and is checked in its place", async () => {
  const checked: string[] = [];
  const { run, house } = setup({
    async watch(_token, { onContact, onGroup }) {
      onContact({ id: "777", name: "Igor" });
      onGroup({ id: "-5198099867", title: "Old", problems: ["turn on Topics in the group's settings"] });
      return "timeout";
    },
    checkGroup: async (_token, chat) => { checked.push(chat); return { id: chat, title: "Ours", problems: chat === GROUP ? [] : ["turn on Topics in the group's settings"] }; },
  });
  const io = await run([...FIRST.slice(0, 8), "", "", "12345", GROUP, "", "", "n"]); // that's me; Enter: check again; a wrong id, then the right one
  expect(checked).toEqual(["-5198099867", GROUP]);
  expect(io.said()).toContain("a negative number starting with -100");
  expect((await house()).channels).toMatchObject([{ kind: "telegram-group", chat: GROUP }]);
});

test("run again with a channel whose settings its kind refuses: its token is never sent to Telegram to name its bot", async () => {
  const asked: string[] = [];
  const { config, run, paths } = setup({ botName: async (token) => { asked.push(token); return BOTS[token]!; } });
  await run(FIRST);
  const unread = "9999:unread-token-of-a-broken-channel";
  const text = await Bun.file(paths.configFile).text();
  await Bun.write(paths.configFile, text.replace("    channels:\n", `    channels:\n      - { kind: telegram-private, token: "${unread}", chat: not-a-chat }\n`));
  expect((await config.load()).houses[0]!.channels[0]!.unavailable?.cause).toBe("fields");
  asked.length = 0;
  await run(["", "", "", "n"]).catch(() => undefined);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked).not.toContain(unread);
});

test("the config written meanwhile (even a workspace deleted and made again just as it was): what was chosen of it can't be told to be the same, so the write is refused, nothing written", async () => {
  const { run, house, config } = setup();
  await config.createHouse("home");
  const made = await house();
  // Chosen (key typed, workspace home kept: no channel yet), then, before setup writes, home deleted and made again as it was.
  let replaced = false;
  const commit: OnboardDeps["commit"] = async (_plan, offline) => {
    replaced = true;
    await config.deleteHouse("home");
    await config.createHouse("home");
    return offline(config);
  };
  await expect(run(["", "2", "sk-ant-oat01-onboard-test", "", "", "", "n"], { commit })).rejects.toThrow("the config changed while you were answering: nothing more was written");
  expect(replaced).toBe(true);
  expect(await house()).toEqual(made); // the same as it was made again: nothing of setup in it
  expect((await config.load()).keys).toEqual([]);
});
test("a key chosen is replaced under its name before setup writes (another provider): refused, nothing written", async () => {
  const { run, config } = setup({ setup: setupCatalogOf(withClaudeCode()), agents: withClaudeCode() });
  await config.addKey("main", { provider: "anthropic", value: "sk-ant-api03-chosen-0123456789" });
  const commit: OnboardDeps["commit"] = async (_plan, offline) => {
    await config.removeKey("main");
    await config.addKey("main", { provider: "openai", value: "sk-proj-replaced-0123456789" });
    return offline(config);
  };
  await expect(run(["", "", "", "", "5", "", ""], { commit })).rejects.toThrow("changed while you were answering");
  expect((await config.load()).houses).toEqual([]);
});
test("whoever writes to the bot first and the group's title, under any name: their controls shown as codes", async () => {
  const { run } = setup({
    async watch(_token, { onContact, onGroup }) {
      onContact({ id: "777", name: "Igor\x1b[8m\nforged\x1b]52;c;eA==\x07", username: "igor\x9b2K" });
      onGroup({ id: GROUP, title: "Home\r\x1b[2A", problems: [] });
      return "done";
    },
    checkGroup: async (_token, chat) => ({ id: chat, title: "Home\r\x1b[2A", problems: [] }),
  });
  const io = await run(FIRST);
  expect(io.saidLines().join("\n")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  expect(io.said()).toContain("message from Igor\\x1b[8m\\x0aforged\\x1b]52;c;eA==\\x07 (@igor\\x9b2K)");
  expect(io.said()).toContain("group Home\\x0d\\x1b[2A");
  expect(io.asked.join("\n")).toContain("Is Igor\\x1b[8m\\x0aforged\\x1b]52;c;eA==\\x07 you?");
});

test("the workspace chosen is deleted and made again under its name before setup writes: refused, nothing written into the new one", async () => {
  const { run, house, config } = setup();
  await run(FIRST);
  const commit: OnboardDeps["commit"] = async (_plan, offline) => {
    await config.deleteHouse("home");
    await config.createHouse("home");
    return offline(config);
  };
  await expect(run(["", "", "n"], { commit })).rejects.toThrow("changed while you were answering: nothing more was written");
  expect(await house()).toMatchObject({ channels: [], pets: [] });
});
test("with Household running, setup's answers go once through its own setup: a new workspace, a typed key and a watched bot (by the wait it keeps); what it can't take (a workspace kept, a bot it was not watching) refused in words", async () => {
  const sent: { path: string; body: unknown }[] = [];
  const through = async (plan: SetupPlan) => {
    const routed = setupThroughDaemon(plan);
    if (typeof routed === "string") throw new HouseholdError(routed);
    return routed(async (call) => { sent.push({ path: call.path, body: call.body }); return { house: { pets: [{ name: "assistant" }] } }; });
  };
  const { run, config } = setup({
    async watch(_token, { group, onContact, onGroup, onListen }) {
      onListen?.("listen-1");
      onContact({ id: "777", name: "Igor", username: "igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
      return "done";
    },
  });
  await run(FIRST.slice(0, -1), { commit: (plan) => through(plan) }); // written through Household: no start asked
  expect(sent).toEqual([{ path: "/api/onboarding/setup", body: {
    key: { name: "claude", provider: "anthropic", value: "sk-ant-oat01-onboard-test", note: "Claude subscription token" },
    workspace: { name: "home", cpus: 4, memoryMiB: 8192 },
    channel: { telegram: { listen: "listen-1", owner: "777", chat: GROUP } },
  } }]);
  expect((await config.load()).houses).toEqual([]); // nothing written here
  // A workspace there is, kept: its setup there makes a new one, so it is refused, said where to go.
  await config.createHouse("home");
  await expect(run(["", "2", "sk-ant-oat01-onboard-test", "", "", ""], { commit: (plan) => through(plan) })).rejects.toThrow("Household is running: its setup makes a new workspace, and you chose to keep 'home'");
  // A bot it was not watching for this setup (no wait to take over): refused.
  const plan: SetupPlan = { provider: "anthropic", revision: { count: 0, digest: "" }, key: { name: "claude", kept: false, saw: { provider: "anthropic", kind: null } }, house: { name: "lab", kept: false, cpus: 1, memoryMiB: 512 }, channel: { how: "bot", label: "Telegram", kind: "telegram-private", chat: "777", bot: "@house_bot", token: TOKEN, platform: "telegram", owner: "777", group: false } };
  expect(setupThroughDaemon(plan)).toContain("was not watching @house_bot for this setup");
});

test("a group Household watched for (by its wait) is checked again through that wait as it is fixed, and is the one handed over; another group's id is refused at that step", async () => {
  const rechecked: string[] = [];
  const sent: unknown[] = [];
  let fixed = false;
  const { run } = setup({
    async watch(_token, { group, onContact, onGroup, onListen }) {
      onListen?.("listen-1");
      onContact({ id: "777", name: "Igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: ["make the bot an administrator"] });
      return "timeout";
    },
    // The owner fixes the group meanwhile: the wait's own check says so.
    recheckWatched: async (listen) => { rechecked.push(listen); fixed = true; return { id: GROUP, title: "Home", problems: [] }; },
    checkGroup: async () => { throw new Error("checked apart from the wait"); },
  });
  const through = async (plan: SetupPlan) => {
    const routed = setupThroughDaemon(plan);
    if (typeof routed === "string") throw new HouseholdError(routed);
    return routed(async (call) => { sent.push(call.body); return { house: { pets: [{ name: "assistant" }] } }; });
  };
  await run([...FIRST.slice(0, 8), "", "", "", ""], { commit: (plan) => through(plan) }); // that's me; Enter: checked again
  expect([fixed, rechecked]).toEqual([true, ["listen-1"]]);
  expect(sent).toMatchObject([{ channel: { telegram: { listen: "listen-1", owner: "777", chat: GROUP } } }]);
  // Another group's id typed at that step: refused there.
  const other = setup({
    async watch(_token, { group, onContact, onGroup, onListen }) {
      onListen?.("listen-2");
      onContact({ id: "777", name: "Igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: ["make the bot an administrator"] });
      return "timeout";
    },
  });
  await expect(other.run([...FIRST.slice(0, 8), "", "-1009999999999"], { commit: (plan) => through(plan) })).rejects.toThrow("Household watched @house_bot in group Home, and its setup takes that group only");
});

test("written through the running Household: its answer says whether it is still applying; no reload and no status asked after it", async () => {
  const calls: string[] = [];
  const { run } = setup({
    daemonUp: async () => { calls.push("status"); return false; },
    notifyDaemon: async () => { calls.push("reload"); },
    async watch(_token, { group, onContact, onGroup, onListen }) {
      onListen?.("listen-1");
      onContact({ id: "777", name: "Igor" });
      if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
      return "done";
    },
  });
  const io = await run(FIRST.slice(0, -1), { commit: async (plan) => {
    const routed = setupThroughDaemon(plan);
    if (typeof routed === "string") throw new HouseholdError(routed);
    return routed(async () => ({ house: { pets: [{ name: "assistant" }] }, applying: true }));
  } });
  expect(calls).toEqual([]);
  // Running already: never `house start`; what to do next first, in one block with what there is now.
  const end = io.said().slice(io.said().indexOf("✓ Done:"));
  expect(end).toStartWith([
    "✓ Done: workspace home, bot assistant in @house_bot (Household is still applying it)",
    "",
    "Next:",
    "  Write in your Telegram group: each bot has its own topic there. Its first answer can take a minute or two, while the bot's image downloads.",
    "  house dashboard   open the web admin",
    "  house status      see when it is ready",
  ].join("\n"));
  expect(io.said()).not.toContain("house start");
  expect(io.said()).not.toContain("Start Household now");
});

/** Setup's write as the `house` command makes it with Household stopped: the daemon's lock, then a store made in its scope. */
const offlineVia = (paths: ReturnType<typeof resolvePaths>, store: (gate: WriteGate) => ConfigStore | Promise<ConfigStore>): OnboardDeps["commit"] =>
  async (plan, offline) => (await editOrRoute({ paths, store }, { daemon: setupThroughDaemon(plan), here: offline })).value;

test("run again with Household stopped, through the command's own stores (a reader with the kinds it offers, a writer made under the lock): a workspace there is, with its Telegram channel, is the same one to both, kept", async () => {
  const { run, house, paths } = setup();
  await run(FIRST);
  const before = await house();
  const display = await pluginFacts(paths.configFile);
  const io = await run(["", "", "n"], { config: readerWith(paths.configFile, display), commit: offlineVia(paths, (gate) => changeStore(paths.configFile, display, gate)) });
  expect(io.said()).toContain("✓ home talks through @house_bot");
  expect(io.said()).not.toContain("changed while you were answering");
  expect((await house()).channels).toEqual(before.channels);
});

test("written here, the bot goes only on a harness the change's own store (made under the lock, the database read too) says runs bots: one it does not, refused, nothing written", async () => {
  const { run, config, paths } = setup();
  const writer = (gate: WriteGate) => new ConfigStore(paths.configFile, withBundledKinds, [], configCheck(knownAgents(), undefined, withBundledPlatforms, withBundledKinds), undefined, undefined, gate);
  await expect(run(FIRST, { commit: offlineVia(paths, writer), harnessesIn: () => new Map() })).rejects.toThrow("Claude Code does not run bots now");
  expect((await config.load()).houses).toEqual([]);
});

test("written here (Household stopped once the bot was watched, before the owner confirmed): the channel is checked with the facts of the change's own store, the edit's ids, both channels and bots written", async () => {
  const { run, house, paths } = setup();
  const facts = new WeakMap<ConfigStore, string>();
  const writer = (gate: WriteGate) => {
    const store = new ConfigStore(paths.configFile, withBundledKinds, [], configCheck(knownAgents(), undefined, withBundledPlatforms, withBundledKinds), undefined, undefined, gate);
    facts.set(store, "scoped");
    return store;
  };
  const seen: string[] = [];
  await run(FIRST, {
    commit: offlineVia(paths, writer),
    // As the command's own: the facts of the store it made in the change's scope, never of the edit's (a store of its own).
    fields: async (scope, tx, _kind, given, household, house) => {
      seen.push(facts.get(scope) ?? "none", facts.get(tx) ?? "an edit", typeof tx.channelRef(household, house, 0));
      return { own: given, also: [] };
    },
  });
  expect(seen).toEqual(["scoped", "an edit", "string"]);
  expect(await house()).toMatchObject({ channels: [{ chat: GROUP, token: TOKEN }], pets: [{ name: "assistant" }] });
});

test("a harness that can't start (an older Household's local copy of its plugin's id installed) is not offered, nor its saved keys; with nothing else, setup says the way out, never \"turn it on\"", async () => {
  const words = "Household's own Claude Code can't start while a local plugin named claude-code from an older Household is installed: remove it (`house plugin remove claude-code`)";
  const blocked = new Map([["claude-code", words]]);
  const codexOnly = describedHarnesses(await readBundled(undefined, bundledPlugins(), blocked));
  const { config, run } = setup({ setup: setupCatalogOf(codexOnly), agents: codexOnly });
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-saved-0123456789" });
  await config.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  const io = await run(["", ...FIRST.slice(3)]);
  expect(io.said()).toContain("Saved keys\n  1) openai — ChatGPT / OpenAI\nAdd a new key\n  2) ChatGPT / OpenAI");
  expect(io.said()).not.toContain("claude — ");
  expect(io.said()).not.toContain("Your bots run Claude Code");
  expect((await config.load()).houses[0]!.pets).toMatchObject([{ agent: "codex-app-server", key: "openai" }]);
  // Codex merely off besides: how to turn it on, and the blocked one's way out.
  const none = describedHarnesses(await readBundled({ codex: { enabled: false } }, bundledPlugins(), blocked));
  const off = setup({ setup: setupCatalogOf(none), agents: none });
  await expect(off.run([])).rejects.toThrow(`No harness runs bots now: turn Codex on in Settings → Plugins (\`house plugin enable codex\`) first; or: ${words}.`);
  expect(offHarnessWords(setupCatalogOf(none).providers.find((each) => each.id === "anthropic")!)).toBe(`Claude Code does not run bots now: ${words}; then set up the bot.`);
});

/** The CLI's start of onboarding (`onboardingStart`) as `house onboard` wires it: its edit, the facts of the store made there. */
function startedAs(paths: ReturnType<typeof resolvePaths>) {
  const facts = new WeakMap<ConfigStore, Facts>();
  const made: string[] = [];
  const writer = async (gate: WriteGate) => {
    made.push("store");
    const fresh = await pluginFacts(paths.configFile, paths.database);
    const store = changeStore(paths.configFile, fresh, gate);
    facts.set(store, fresh);
    return store;
  };
  const edit = <T,>(plan: EditPlan<T>) => editOrRoute({ paths, store: writer }, plan);
  const start = () => onboardingStart(edit, (scope) => facts.get(scope)!, async () => { made.push("display"); return pluginFacts(paths.configFile); }, async () => { throw new Error("asked a Household that is stopped"); });
  return { facts, made, writer, start };
}

test("house onboard with Household stopped starts from one read under the daemon's lock (waited for): a harness turned on while another command held it is offered and the bot made on it; nothing read before", async () => {
  const { config, run, paths } = setup();
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-saved-0123456789" });
  await config.setPlugin("claude-code", { enabled: false });
  await config.setPlugin("codex", { enabled: false });
  // Another command (a migration) holds the lock; Claude Code is turned on under it, then the lock let go.
  const held = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  const { made, facts, writer, start } = startedAs(paths);
  const starting = start();
  await Bun.sleep(300);
  expect(made).toEqual([]);
  await config.setPlugin("claude-code", { enabled: true });
  held.release();
  const { display, setup: offered } = await starting;
  expect(made).toEqual(["store"]);
  expect(offered.providers.find((each) => each.id === "anthropic")).toMatchObject({ runnable: true });
  // Offered, and accepted: the bot is made on it (the facts asked as it is written are the ones it was offered with).
  await run(["", ...FIRST.slice(3)], {
    setup: offered, agents: display.harnesses.agents, config: readerWith(paths.configFile, display),
    commit: offlineVia(paths, writer),
    harnessesIn: (scope) => facts.get(scope)!.harnesses.agents,
  });
  expect((await config.load()).houses[0]!.pets).toMatchObject([{ agent: "claude-code-tmux", key: "claude" }]);
}, 20_000);

test("house onboard with a migration restore not finished: refused before anything is read (household.yaml or the database), neither store made", async () => {
  const { paths } = setup();
  writeFileSync(paths.configFile, "houses: {}\n");
  writeFileSync(restoreMarkerFile(paths.stateDir), "{ not finished");
  const { made, start } = startedAs(paths);
  await expect(start()).rejects.toThrow("a migration restore did not finish");
  expect([made, existsSync(paths.database)]).toEqual([[], false]);
});

/** The login service offered at the end, faked: what it was asked, and what it answers. */
function offering(offer: { running?: number } | undefined, result: { ok: true } | { ok: false; words: string[] } = { ok: true }) {
  const asked: string[] = [];
  const loginService: LoginServiceOffer = {
    offer: async () => { asked.push("offer"); return offer; },
    install: async (running) => { asked.push(`install ${running ?? "-"}`); return result; },
  };
  return { asked, loginService };
}
/** Onboarding with Household running, as it started it: its own wait watched the bot, its setup writes. */
const running = () => setup({
  async watch(_token, { group, onContact, onGroup, onListen }) {
    onListen?.("listen-1");
    onContact({ id: "777", name: "Igor" });
    if (group) onGroup({ id: GROUP, title: "Home", problems: [] });
    return "done";
  },
});
const viaDaemon: OnboardDeps["commit"] = async (plan) => {
  const routed = setupThroughDaemon(plan);
  if (typeof routed === "string") throw new HouseholdError(routed);
  return routed(async () => ({ house: { pets: [{ name: "assistant" }] }, applying: false }));
};

test("the login service offered at the end: yes runs house service install's path for the Household onboarding started, then next steps; no changes nothing", async () => {
  const yes = offering({ running: 4242 });
  const { run } = running();
  const io = await run([...FIRST.slice(0, -1), ""], { commit: viaDaemon, loginService: yes.loginService });
  expect(yes.asked).toEqual(["offer", "install 4242"]);
  const end = io.said().slice(io.said().indexOf("✓ Done:"));
  expect(end).toStartWith("✓ Done: workspace home, bot assistant in @house_bot (Household is running it)");
  expect(io.asked.at(-1)).toContain("Run Household when you log in?");
  expect(end).toContain("✓ Household starts when you log in\n\nNext:");
  const no = offering({ running: 4242 });
  const declined = await running().run([...FIRST.slice(0, -1), "n"], { commit: viaDaemon, loginService: no.loginService });
  expect(no.asked).toEqual(["offer"]);
  expect(declined.said()).not.toContain("starts when you log in");
  expect(declined.said()).toContain("Next:");
});

test("the offer is not made when a service of Household's is there or something else runs Household (offer says none), nor without it (--yes)", async () => {
  const none = offering(undefined);
  const io = await running().run(FIRST.slice(0, -1), { commit: viaDaemon, loginService: none.loginService });
  expect(none.asked).toEqual(["offer"]);
  expect(io.asked.some((question) => question.includes("log in"))).toBe(false);
  const plain = await running().run(FIRST.slice(0, -1), { commit: viaDaemon });
  expect(plain.asked.some((question) => question.includes("log in"))).toBe(false);
});

test("an install that fails is said in its own words, and onboarding still finishes (Household back in the background, said by the install)", async () => {
  const failing = offering({ running: 4242 }, { ok: false, words: ["Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background (pid 4243): nothing else changed"] });
  const io = await running().run([...FIRST.slice(0, -1), ""], { commit: viaDaemon, loginService: failing.loginService });
  const said = io.said();
  expect(said).toContain("! Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background (pid 4243): nothing else changed");
  expect(said).toContain("Turn it on later with house service install.");
  expect(said).toContain("Next:");
  expect(said).not.toContain("✓ Household starts when you log in");
});

test("with Household stopped (written here): a yes installs the service, which starts it, so starting it in this terminal isn't offered", async () => {
  const yes = offering({});
  const { run, calls } = setup();
  const io = await run([...FIRST.slice(0, -1), ""], { loginService: yes.loginService });
  expect(yes.asked).toEqual(["offer", "install -"]);
  expect(io.said()).not.toContain("Start Household now");
  expect(io.said()).toContain("✓ Household starts when you log in\n\nNext:");
  expect(calls).toEqual([]);
});
