import { expect, test } from "bun:test";
import { withClaudeCode } from "../test/plugins/claude-code-kit";
import { renderToStaticMarkup } from "react-dom/server";
import { SetupPage, setupFields, signedInDraft, type SetupDraft } from "./components/setup";
import { CHANNELS, guidePieces } from "../src/core/onboarding";
import { setupCatalogOf } from "../src/app/agents";
import { routeOf } from "./router";
import type { KeyView } from "./api";

const HOST = { cpus: 8, memoryMiB: 16384 };
/** What /api/me gives: the catalog of the built-in harnesses and sources. */
const SETUP = setupCatalogOf(withClaudeCode());
const claude = { name: "claude", provider: "anthropic", kind: "subscription" } as KeyView;
const page = (props: Partial<Parameters<typeof SetupPage>[0]>) =>
  renderToStaticMarkup(<SetupPage houses={[]} keys={[]} agents={[{ name: "claude-code-tmux" }, { name: "codex-app-server" }]} setup={SETUP} host={HOST} refresh={async () => {}} {...props} />);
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
  expect(current(fresh)).toBe("Model");
  expect(steps(fresh)).toEqual(["current", "todo", "todo", "todo"]);
  expect(fresh).toContain('<ol class="setup-subs"><li class="current"><span class="setup-sub">Provider</span></li><li><span class="setup-sub">Sign-in</span></li><li><span class="setup-sub">Connect</span></li></ol>');
  expect(fresh).not.toContain('<button type="button" class="setup-head">'); // nothing chosen, nothing to go back to

  const channel = page({ initial: { key: chosen.key, workspace: chosen.workspace } });
  expect(current(channel)).toBe("Channel");
  expect(steps(channel)).toEqual(["done", "done", "current", "todo"]);
  expect(channel).toContain('<span class="setup-summary">Claude · claude</span>');
  expect(channel).toContain('<span class="setup-summary">home · 4 vCPU · 8 GiB</span>');
  expect(channel.match(/<button type="button" class="setup-head">/g)).toHaveLength(2);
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
  expect(html).toContain("Claude Code · 2 vCPU · 1 GiB");
  expect(html.match(/>Change</g)).toHaveLength(3); // the bot is setup's own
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
