import { expect, test } from "bun:test";
import { withClaudeCode } from "../test/plugins/claude-code-kit";
import { renderToStaticMarkup } from "react-dom/server";
import { BotStep, ChannelStep, DoneStep, SetupPage, TelegramBot, TelegramCheck, botChecks, botDraftOf, forSelection, botStart, pluginBotChecks, setupFields, setupPluginOf, signedInDraft, withChoice, type AskedProblem, type BotCheckApi, type SetupDraft } from "./components/setup";
import { CHANNELS, botChoice, guidePieces } from "../src/core/onboarding";
import { setupCatalogOf } from "../src/app/agents";
import { routeOf } from "./router";
import { api as webApi, type ChannelKindView, type KeyView } from "./api";

const HOST = { cpus: 8, memoryMiB: 16384 };
/** What /api/me gives: the catalog of the built-in harnesses and sources. */
const SETUP = setupCatalogOf(withClaudeCode());
const claude = { name: "claude", provider: "anthropic", kind: "subscription" } as KeyView;
/** The harnesses as /api/me describes them: their models, each with its efforts. */
const AGENTS = [...withClaudeCode().values()].map(({ name, label, models, defaultModel, modelOptions }) => ({ name, label, models, defaultModel, modelOptions: models.map((id) => modelOptions?.(id) ?? { id, label: id }) }));
/** The setup's kinds as /api/me gives them, each with the plugin whose kind it is (a made-up id: the client routes by it, never by name). */
const KINDS = CHANNELS.map(({ kind, label, description }) => ({ kind, label, description, plugin: `messenger-of-${kind}` }) as ChannelKindView);
const page = (props: Partial<Parameters<typeof SetupPage>[0]>) =>
  renderToStaticMarkup(<SetupPage houses={[]} keys={[]} agents={AGENTS} setup={SETUP} channelKinds={KINDS} host={HOST} refresh={async () => {}} {...props} />);
const current = (html: string) => /<li class="setup-step current" aria-current="step">.*?<span class="setup-name">([^<]+)</.exec(html)?.[1];
const steps = (html: string) => [...html.matchAll(/<li class="setup-step (\w+)"/g)].map((match) => match[1]);

const chosen: SetupDraft = {
  key: { name: "claude", provider: "anthropic", label: "subscription" },
  workspace: { name: "home", cpus: 4, memoryMiB: 8192 },
  channel: { kind: "telegram-group", label: "Telegram, Groups with topics", bot: "@home_bot", telegram: { listen: "w1", owner: { id: "777", name: "Igor" }, group: { id: "-1001234567890", title: "Family" } } },
};

test("/setup is the guided setup", () => {
  expect(routeOf("/setup")).toEqual({ page: "setup" });
});

test("the stepper: every step, the current one with its screens; what is chosen is said and can be opened again", () => {
  const fresh = page({});
  expect(current(fresh)).toBe("Account");
  expect(steps(fresh)).toEqual(["current", "todo", "todo", "todo", "todo"]);
  expect(fresh).toContain('<ol class="setup-subs"><li class="current"><span class="setup-sub">Provider</span></li><li><span class="setup-sub">Sign-in</span></li><li><span class="setup-sub">Connect</span></li></ol>');
  expect(fresh).not.toContain('<button type="button" class="setup-head">'); // nothing chosen, nothing to go back to

  const channel = page({ initial: { key: chosen.key, workspace: chosen.workspace } });
  expect(current(channel)).toBe("Channel");
  // The bot's step is done as soon as the account is known: its harness's defaults, chosen until another is.
  expect(steps(channel)).toEqual(["done", "done", "current", "done", "todo"]);
  expect(channel).toContain('<span class="setup-summary">Claude · claude</span>');
  expect(channel).toContain('<span class="setup-summary">home · 4 vCPU · 8 GiB</span>');
  expect(channel).toContain('<span class="setup-summary">Claude Code · opus · effort medium</span>');
  expect(channel.match(/<button type="button" class="setup-head">/g)).toHaveLength(3);
});

test("the model: saved keys apart from adding a new one; each way to sign in has its own guide", () => {
  const fresh = page({});
  expect(fresh).toContain('<legend class="field-label">Provider</legend>');
  expect(fresh).not.toContain("Saved keys");
  expect(fresh).toContain(">Claude<");
  expect(fresh).toContain(">ChatGPT / OpenAI<");
  const known = page({ keys: [claude] });
  expect(known).toContain('<legend class="field-label">Saved keys</legend>');
  expect(known).toContain('<span class="mono">claude</span>');
  expect(known).toContain('<legend class="field-label">Add a new key</legend>');
  expect(known.indexOf("Saved keys")).toBeLessThan(known.indexOf("Add a new key"));
  // The providers and their ways are what the catalog holds: none of the setup's own.
  const bare = page({ setup: { providers: [{ id: "p", label: "Provider P", description: "Runs on P keys.", harness: "h", harnessLabel: "Harness H", runnable: true }], methods: [] } });
  expect(bare).toContain(">Provider P<");
  expect(bare).not.toContain(">Claude<");
});

test("channels: the plain Bot DM first and chosen, then the threaded one, a group with topics and Slack, no marks", () => {
  const html = page({ initial: { key: chosen.key, workspace: chosen.workspace } });
  expect(CHANNELS.map((channel) => [channel.kind, channel.label])).toEqual([
    ["telegram-dm", "Telegram, Bot DM Basic"],
    ["telegram-private", "Telegram, Bot DM Threaded"],
    ["telegram-group", "Telegram, Groups with topics"],
    ["slack-private", "Slack DM"],
  ]);
  for (const { label } of CHANNELS) expect(html).toContain(label);
  expect(html).not.toContain('<span class="soon">Beta</span>');
  expect(html).not.toContain('Groups with topics<span class="soon">');
  expect(html).toContain(">Skip for now<");
  expect(html).toMatch(/checked="" value="telegram-dm"/);
});

test("review: everything chosen in one list, each with Change, setup's own bot, and one button that makes it all", () => {
  const html = page({ initial: chosen });
  expect(current(html)).toBe("Review");
  expect(html).toContain("Nothing is made yet");
  expect(html).toContain("Claude · key claude");
  expect(html).toContain("Telegram, Groups with topics · @home_bot");
  expect(html).toContain("owner Igor · group Family");
  expect(html).toContain("🤖 Assistant");
  expect(html).toContain("Claude Code · opus · effort medium · 2 vCPU · 1 GiB");
  expect(html.match(/>Change</g)).toHaveLength(4); // the bot's too: its model and effort
  // What was chosen in the bot's step, in its row.
  expect(page({ initial: { ...chosen, bot: { model: "sonnet", reasoningEffort: "high" } } })).toContain("Claude Code · sonnet · effort high · 2 vCPU · 1 GiB");
  expect(html).toContain(">Set it all up<");
});

test("the request that makes it all: a key by name or pasted, the channel with its owner and group", () => {
  expect(setupFields(chosen)).toEqual({
    key: "claude",
    workspace: { name: "home", cpus: 4, memoryMiB: 8192 },
    channel: { telegram: { listen: "w1", owner: "777", chat: "-1001234567890" } },
  });
  expect(setupFields({ ...chosen, key: { name: "anthropic", provider: "anthropic", label: "Anthropic API key", pasted: "sk-ant-api03-x" } })!.key).toEqual({ name: "anthropic", provider: "anthropic", value: "sk-ant-api03-x", note: "Anthropic API key" });
  expect(setupFields({ ...chosen, channel: null })!.channel).toBeNull();
  expect(setupFields({ ...chosen, channel: undefined })).toBeUndefined();
});

test("a guide line's markup: words, code, bold and links, in order", () => {
  expect(guidePieces("Run `claude setup-token`, press **Create key** ([help](https://example.com/a)).")).toEqual([
    { kind: "text", text: "Run " }, { kind: "code", text: "claude setup-token" }, { kind: "text", text: ", press " },
    { kind: "bold", text: "Create key" }, { kind: "text", text: " (" }, { kind: "link", text: "help", href: "https://example.com/a" }, { kind: "text", text: ")." },
  ]);
});

test("the model step offers only harnesses that run bots now: an off one's provider and saved keys are left out; with none, how to turn one on", async () => {
  const { withCodex } = await import("../test/plugins/claude-code-kit");
  const { knownAgents } = await import("../src/app/agents");
  const { bundledHarnesses } = await import("../src/app/plugins");
  // Codex on, Claude Code off: no Claude provider, no saved Claude key.
  const codexOnly = setupCatalogOf(withCodex());
  expect(codexOnly.providers.map(({ id, runnable }) => [id, runnable])).toEqual([["openai", true], ["anthropic", false]]);
  const openai = { name: "openai", provider: "openai", kind: "API key" } as KeyView;
  const html = page({ setup: codexOnly, keys: [claude, openai] });
  expect(html).toContain('<span class="mono">openai</span>');
  expect(html).not.toContain('<span class="mono">claude</span>');
  expect(html).toContain(">ChatGPT / OpenAI<");
  expect(html).not.toContain(">Claude<");
  // Neither on: nothing to choose, and how to turn one on.
  const none = setupCatalogOf(Object.assign(new Map(knownAgents()), { installed: () => bundledHarnesses() }));
  expect(none.providers.every((each) => !each.runnable)).toBe(true);
  const off = page({ setup: none, keys: [claude, openai] });
  expect(off).toContain("No harness runs bots now: turn Claude Code or Codex on in Settings → Plugins (`house plugin enable claude-code` or `house plugin enable codex`) first.");
  expect(off).not.toContain('<span class="mono">openai</span>');
});

test("a key a sign-in saved goes on as it is now (its provider and kind: setup refuses one replaced since); one not of that sign-in, never", () => {
  const method = SETUP.methods.find((each) => each.provider === "anthropic" && each.input.kind === "signin")!;
  const source = method.input.kind === "signin" ? method.input.source : "";
  const saved = { name: "claude-2", provider: "anthropic", kind: "sign-in", source } as KeyView;
  const draft = signedInDraft(method, "claude-2", [claude, saved]);
  expect(draft).toEqual({ name: "claude-2", provider: "anthropic", label: method.label, saw: { provider: "anthropic", kind: "sign-in" } });
  expect(setupFields({ ...chosen, key: draft })!.key).toEqual({ name: "claude-2", saw: { provider: "anthropic", kind: "sign-in" } });
  // Not there, another provider's, or a pasted key under its name: no going on.
  for (const keys of [[claude], [{ ...saved, provider: "openai" }], [{ ...saved, source: null, kind: "API key" }]] as KeyView[][]) {
    expect(() => signedInDraft(method, "claude-2", keys)).toThrow("The key claude-2 is not the one this sign-in saved: sign in again");
  }
});

test("the bot's step: its harness's models and the chosen one's efforts, the defaults marked and chosen; only what is not a default is sent", () => {
  const html = renderToStaticMarkup(<BotStep bot={{ label: "Claude Code", defaultModel: "opus", models: [
    { id: "opus", label: "opus", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "plain", label: "plain", efforts: [] },
  ] }} onDone={() => {}} />);
  expect(html).toContain("Which model will Assistant run on?");
  expect(html).toContain('opus<span class="soon">Default</span>');
  // A default is chosen as the choice that writes nothing (value ""): the bot follows its harness's.
  expect(html).toMatch(/checked="" value=""\/><span class="stack gap-1"><span class="strong"><span class="setup-option">opus<span class="soon">Default/);
  expect(html).toContain('<legend class="field-label">Reasoning effort</legend>');
  expect(html).toMatch(/checked="" value=""\/><span class="stack gap-1"><span class="strong"><span class="setup-option">medium<span class="soon">Default/);
  // A model with no efforts asks none.
  const plain = renderToStaticMarkup(<BotStep bot={{ label: "H", defaultModel: "plain", models: [{ id: "plain", label: "plain", efforts: [] }] }} onDone={() => {}} />);
  expect(plain).not.toContain("Reasoning effort");
  // The request: the defaults as nothing, another choice as it is.
  expect(setupFields({ ...chosen, bot: {} })).not.toHaveProperty("bot");
  expect(setupFields({ ...chosen, bot: { model: "sonnet", reasoningEffort: "high" } })).toMatchObject({ bot: { model: "sonnet", reasoningEffort: "high" } });
});

const PROBLEM = { id: "webhook-0123456789abcdef", says: "This bot sends its updates to a webhook (hooks.example.com). Household needs it removed to receive messages.", ask: "Remove it? Messages waiting for that webhook are discarded.", declined: "The webhook stays, so Household can't see messages to the bot: you type your ids instead." };
const LISTEN = (id: string) => ({ id, bot: "@fake_bot" });

/** The daemon's side of a bot's check, scripted: what each call was, and when a check answers. */
function checkApi(answers: { problem?: typeof PROBLEM | null; fix?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const pending: (() => void)[] = [];
  let problem: typeof PROBLEM | null = answers.problem === undefined ? PROBLEM : answers.problem;
  const io: BotCheckApi = {
    botProblem: async (_house, _kind, token) => { calls.push(`check ${token}`); await new Promise<void>((resolve) => pending.push(resolve)); return { problem }; },
    fixBotProblem: async (_house, _kind, token, id) => { calls.push(`fix ${token} ${id}`); await answers.fix?.(); },
    listenBot: async (_house, _kind, token, read) => { calls.push(`listen ${token}${read === false ? " unread" : ""}`); return LISTEN(token); },
  };
  return { io, calls, answer: () => pending.shift()?.(), setProblem: (next: typeof PROBLEM | null) => { problem = next; } };
}

test("a new bot its messenger can't read (a webhook): what it is, the question, Yes and No, and what a no means", () => {
  const html = renderToStaticMarkup(<TelegramBot option={CHANNELS[0]!} house="home" io={checkApi().io} back={() => {}} onDone={() => {}} initialProblem={{ token: "A", problem: PROBLEM }} />);
  expect(html).toContain(PROBLEM.says);
  expect(html).toContain("<b>Remove it? Messages waiting for that webhook are discarded.</b>");
  expect(html).toContain(">Yes</button>");
  expect(html).toContain(">No, keep it</button>");
  expect(html).toContain(`If you say no: ${PROBLEM.declined.replace(/'/g, "&#x27;")}`);
});

test("the check's answer is the token's it was asked with: one for an earlier token is dropped; a yes goes to the bot it was found on", async () => {
  const api = checkApi();
  const checks = botChecks(api.io, "home", "telegram-dm");
  const first = checks.check("A");
  checks.invalidate(); // the token changed to B while A was checked
  api.answer();
  expect(await first).toEqual({ stale: true });
  const second = checks.check("B");
  api.answer();
  const asked = await second;
  expect(asked).toEqual({ asked: { token: "B", problem: PROBLEM } });
  // Yes: fixed for B alone, then B's wait.
  expect(await checks.yes((asked as { asked: AskedProblem }).asked)).toEqual({ listen: LISTEN("B") });
  expect(api.calls).toEqual(["check A", "check B", `fix B ${PROBLEM.id}`, "listen B"]);
});

test("a yes the daemon refuses (the webhook changed): checked again and asked again, with why; no wait started", async () => {
  const moved = { ...PROBLEM, id: "webhook-fedcba9876543210", says: "This bot sends its updates to a webhook (elsewhere.example.net)." };
  const api = checkApi({ fix: async () => { throw new Error("this bot's webhook changed since you were asked (it goes to elsewhere.example.net now): check the bot again"); } });
  const checks = botChecks(api.io, "home", "telegram-dm");
  api.setProblem(moved);
  const step = checks.yes({ token: "A", problem: PROBLEM });
  await Bun.sleep(0);
  api.answer();
  expect(await step).toEqual({ asked: { token: "A", problem: moved }, error: expect.stringContaining("changed since you were asked") });
  expect(api.calls).toEqual([`fix A ${PROBLEM.id}`, "check A"]);
});

test("a no: the wait started without reading the bot, its reason kept to the end (the ids typed, no message prompt, no 'write to it')", async () => {
  const api = checkApi();
  const checks = botChecks(api.io, "home", "telegram-dm");
  expect(await checks.no({ token: "A", problem: PROBLEM })).toEqual({ listen: LISTEN("A"), unread: PROBLEM.declined });
  expect(api.calls).toEqual(["listen A unread"]);
  const check = renderToStaticMarkup(<TelegramCheck plugin="messenger-x" listen={LISTEN("A")} unread={PROBLEM.declined} back={() => {}} onDone={() => {}} />);
  expect(check).not.toContain("send the bot any message");
  // A group, its webhook kept: what it needs, its id typed; nothing found by itself.
  const group = renderToStaticMarkup(<TelegramCheck plugin="messenger-x" listen={LISTEN("A")} unread={PROBLEM.declined} initial={{ status: "manual", needsGroup: true }} back={() => {}} onDone={() => {}} />);
  expect(group).toContain("Add the bot to your group as an admin (Manage topics, Delete messages), and type the group&#x27;s id below.");
  expect(group).not.toContain("finds it by itself");
  const house = { name: "home", pets: [{ name: "assistant", display: "Assistant", state: "running" }] } as never;
  const done = renderToStaticMarkup(<DoneStep house={house} channel={{ kind: "telegram-dm", label: "Telegram, Bot DM Basic", bot: "@fake_bot", telegram: { listen: "A", owner: { id: "777" } }, unread: PROBLEM.declined }} applying={false} />);
  expect(done).toContain("@fake_bot may not hear you yet.");
  expect(done).not.toContain("Now write to it");
  // A setup made with the webhook kept: the request is the usual one, the wait by its id and the owner typed.
  expect(setupFields({ ...chosen, channel: { kind: "telegram-dm", label: "x", bot: "@fake_bot", telegram: { listen: "A", owner: { id: "777" } }, unread: PROBLEM.declined } })!.channel).toEqual({ telegram: { listen: "A", owner: "777" } });
});

test("a harness whose default is none of its listed models, or a model with no default effort: a first choice that follows the harness, chosen", () => {
  const html = renderToStaticMarkup(<BotStep bot={{ label: "H", defaultModel: "auto", models: [
    { id: "a", label: "a", efforts: ["low", "high"] },
    { id: "b", label: "b", efforts: [] },
  ] }} onDone={() => {}} />);
  expect(html).toMatch(/checked="" value=""\/><span class="stack gap-1"><span class="strong"><span class="setup-option">Harness default \(auto\)<span class="soon">Default/);
  expect(html).not.toContain('a<span class="soon">Default');
  // Model a declares efforts but none of its own: "Harness default" first, and chosen.
  const efforts = renderToStaticMarkup(<BotStep bot={{ label: "H", defaultModel: "auto", models: [{ id: "a", label: "a", efforts: ["low", "high"] }] }} chosen={{ model: "a" }} onDone={() => {}} />);
  expect(efforts).toMatch(/checked="" value=""\/><span class="stack gap-1"><span class="strong"><span class="setup-option">Harness default<span class="soon">Default/);
});

test("changing the account to another harness drops the bot's choices; the bot step starts from what still is that harness's", () => {
  const claude = { name: "claude", provider: "anthropic", label: "subscription" };
  const openai = { name: "openai", provider: "openai", label: "key" };
  const chose = { ...chosen, key: claude, bot: { model: "sonnet", reasoningEffort: "high" } };
  // Another provider, another harness: back to its defaults, in Review's request too.
  const switched = withChoice(SETUP, chose, "key", openai);
  expect(switched.bot).toBeUndefined();
  expect(setupFields(switched)).not.toHaveProperty("bot");
  // An effort alone goes too.
  expect(withChoice(SETUP, { ...chose, bot: { reasoningEffort: "high" } }, "key", openai).bot).toBeUndefined();
  // Another key of the same harness keeps them.
  expect(withChoice(SETUP, chose, "key", { ...claude, name: "claude-2" }).bot).toEqual({ model: "sonnet", reasoningEffort: "high" });
  // What the step starts from: a model or effort the harness does not have is left for its defaults.
  const codex = { label: "Codex", defaultModel: "x", models: [{ id: "x", label: "x", efforts: ["low", "medium"], defaultEffort: "low" }] };
  expect(botStart(codex, { model: "sonnet", reasoningEffort: "high" })).toEqual({ model: "", effort: "" });
  expect(botStart(codex, { reasoningEffort: "medium" })).toEqual({ model: "", effort: "medium" });
  expect(botStart(codex, { model: "x", reasoningEffort: "max" })).toEqual({ model: "x", effort: "" });
});

test("a check left behind (Basic, Back, then Groups) never completes the step: stale whether its problem check, its wait, a yes or a no was under way", async () => {
  // Basic's check of A, its reply held; Back (the step left); Groups chosen. A's reply comes late: dropped.
  const held = checkApi({ problem: null });
  const basic = botChecks(held.io, "home", "telegram-dm");
  const late = basic.check("A");
  basic.invalidate();
  held.answer();
  expect(await late).toEqual({ stale: true });
  // The wait under way instead: its answer dropped too.
  let release!: () => void;
  const waiting: BotCheckApi = { ...held.io, botProblem: async () => ({ problem: null }), listenBot: async (_h, _k, token) => { await new Promise<void>((resolve) => { release = resolve; }); return LISTEN(token); } };
  const second = botChecks(waiting, "home", "telegram-dm");
  const started = second.check("A");
  await Bun.sleep(0);
  second.invalidate();
  release();
  expect(await started).toEqual({ stale: true });
  // A yes and a no whose wait comes after the step was left.
  for (const answer of ["yes", "no"] as const) {
    const third = botChecks(waiting, "home", "telegram-dm");
    const pending = third[answer]({ token: "A", problem: PROBLEM });
    await Bun.sleep(0);
    third.invalidate();
    release();
    expect(await pending).toEqual({ stale: true });
  }
  // And the parent takes a completion only for the messenger chosen now.
  let selected = "telegram-dm";
  const done: string[] = [];
  const fromBasic = forSelection(() => selected, "telegram-dm", (listen: { id: string }) => done.push(listen.id));
  selected = "telegram-group";
  fromBasic(LISTEN("A"));
  expect(done).toEqual([]);
  forSelection(() => selected, "telegram-group", (listen: { id: string }) => done.push(listen.id))(LISTEN("B"));
  expect(done).toEqual(["B"]);
});

test("the bot step's draft: nothing for both defaults; an effort of its own with the model shown, which the setup then makes even if the default changed", () => {
  const bot = { label: "Claude Code", defaultModel: "opus", models: [{ id: "opus", label: "opus", efforts: ["low", "medium", "high"], defaultEffort: "medium" }, { id: "sonnet", label: "sonnet", efforts: ["low", "high"] }] };
  expect(botDraftOf(bot, "", "")).toEqual({});
  expect(botDraftOf(bot, "sonnet", "")).toEqual({ model: "sonnet" });
  expect(botDraftOf(bot, "", "high")).toEqual({ model: "opus", reasoningEffort: "high" });
  const fields = setupFields({ ...chosen, bot: botDraftOf(bot, "", "high") })!;
  expect(fields.bot).toEqual({ model: "opus", reasoningEffort: "high" });
  // As setup checks it after the harness's default became sonnet: opus, as reviewed, is what is made.
  const claude = withClaudeCode().get("claude-code-tmux")!;
  expect(botChoice({ ...claude, defaultModel: "sonnet" }, fields.bot!)).toEqual({ model: "opus", reasoningEffort: "high" });
});

test("the guide before a group's token says what Household finds by itself; the steps themselves do not", () => {
  const groups = CHANNELS.find((channel) => channel.kind === "telegram-group")!;
  expect(groups.steps.join(" ")).not.toContain("finds the group by itself");
  expect(groups.found).toBe("Household finds the group by itself and checks it.");
  expect(renderToStaticMarkup(<TelegramBot option={groups} house="home" io={checkApi().io} back={() => {}} onDone={() => {}} />)).toContain("Household finds the group by itself and checks it.");
});

test("a channel's checks go to the setup of the plugin whose kind it is, as /api/me names it: never a messenger's path written in the client", async () => {
  expect(setupPluginOf(KINDS, "telegram-group")).toBe("messenger-of-telegram-group");
  expect(setupPluginOf(KINDS, "slack-private")).toBe("messenger-of-slack-private");
  expect(setupPluginOf([], "telegram-group")).toBeUndefined();
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({ problem: null, id: "w1", bot: "@fake_bot" });
    }) as typeof fetch;
    const io = pluginBotChecks("rooms");
    await io.botProblem("home", "room-chat", "T");
    await io.fixBotProblem("home", "room-chat", "T", "webhook-1");
    await io.listenBot("home", "room-chat", "T", false);
    await webApi.botListen("rooms", "w/1");
    await webApi.listenAgain("rooms", "w1");
    await webApi.checkGroup("rooms", "w1");
    await webApi.memberChat("rooms", "home", "room-dm", { token: "T" }, "M1");
    expect(requests).toEqual([
      { url: "/api/plugins/rooms/setup/bot-problem", method: "POST", body: { house: "home", kind: "room-chat", token: "T" } },
      { url: "/api/plugins/rooms/setup/fix-bot-problem", method: "POST", body: { house: "home", kind: "room-chat", token: "T", problem: "webhook-1" } },
      { url: "/api/plugins/rooms/setup/watch", method: "POST", body: { house: "home", kind: "room-chat", token: "T", watch: false } },
      { url: "/api/plugins/rooms/setup/watch/w%2F1", method: "GET" },
      { url: "/api/plugins/rooms/setup/watch/w1/again", method: "POST" },
      { url: "/api/plugins/rooms/setup/watch/w1/check", method: "POST" },
      { url: "/api/plugins/rooms/setup/resolve-chat", method: "POST", body: { house: "home", kind: "room-dm", fields: { token: "T" }, member: "M1" } },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a messenger whose plugin is not on (its kind not in /api/me) is said unavailable at its setup, nothing asked of a plugin", () => {
  const off = renderToStaticMarkup(<ChannelStep sub={1} go={() => {}} house="home" kinds={[]} onDone={() => {}} onSkip={() => {}} />);
  expect(off).toContain("This messenger is not available now: its plugin is off or not working.");
  expect(off).not.toContain("Bot token");
  const on = renderToStaticMarkup(<ChannelStep sub={1} go={() => {}} house="home" kinds={KINDS} onDone={() => {}} onSkip={() => {}} />);
  expect(on).toContain("Bot token");
  expect(on).not.toContain("not available now");
});
