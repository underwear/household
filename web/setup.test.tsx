import { expect, test } from "bun:test";
import { withClaudeCode } from "../test/plugins/claude-code-kit";
import { renderToStaticMarkup } from "react-dom/server";
import { BotStep, SetupPage, TelegramBot, setupFields, signedInDraft, type SetupDraft } from "./components/setup";
import { CHANNELS, guidePieces } from "../src/core/onboarding";
import { setupCatalogOf } from "../src/app/agents";
import { routeOf } from "./router";
import type { KeyView } from "./api";

const HOST = { cpus: 8, memoryMiB: 16384 };
/** What /api/me gives: the catalog of the built-in harnesses and sources. */
const SETUP = setupCatalogOf(withClaudeCode());
const claude = { name: "claude", provider: "anthropic", kind: "subscription" } as KeyView;
/** The harnesses as /api/me describes them: their models, each with its efforts. */
const AGENTS = [...withClaudeCode().values()].map(({ name, label, models, defaultModel, modelOptions }) => ({ name, label, models, defaultModel, modelOptions: models.map((id) => modelOptions?.(id) ?? { id, label: id }) }));
const page = (props: Partial<Parameters<typeof SetupPage>[0]>) =>
  renderToStaticMarkup(<SetupPage houses={[]} keys={[]} agents={AGENTS} setup={SETUP} host={HOST} refresh={async () => {}} {...props} />);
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
  expect(html).toMatch(/checked="" value="opus"/);
  expect(html).toContain('<legend class="field-label">Reasoning effort</legend>');
  expect(html).toContain('medium<span class="soon">Default</span>');
  expect(html).toMatch(/checked="" value="medium"/);
  // A model with no efforts asks none.
  const plain = renderToStaticMarkup(<BotStep bot={{ label: "H", defaultModel: "plain", models: [{ id: "plain", label: "plain", efforts: [] }] }} onDone={() => {}} />);
  expect(plain).not.toContain("Reasoning effort");
  // The request: the defaults as nothing, another choice as it is.
  expect(setupFields({ ...chosen, bot: {} })).not.toHaveProperty("bot");
  expect(setupFields({ ...chosen, bot: { model: "sonnet", reasoningEffort: "high" } })).toMatchObject({ bot: { model: "sonnet", reasoningEffort: "high" } });
});

test("a new bot its messenger can't read (a webhook): what it is, a button to fix it, and keeping it (its ids typed then)", () => {
  const problem = { id: "webhook", says: "This bot sends its updates to a webhook (hooks.example.com). Household needs it removed to receive messages.", ask: "Remove it?", declined: "The webhook stays, so Household can't see messages to the bot: it asks for the ids instead." };
  const html = renderToStaticMarkup(<TelegramBot option={CHANNELS[0]!} house="home" back={() => {}} onDone={() => {}} initialProblem={problem} />);
  expect(html).toContain(problem.says);
  expect(html).toContain(">Remove it</button>");
  expect(html).toContain(">Keep it</button>");
  expect(html).toContain(`If you keep it: ${problem.declined.replace(/'/g, "&#x27;")}`);
});
