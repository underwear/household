import { expect, test } from "bun:test";
import { setupCatalogOf } from "../../src/app/agents";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { setupCatalog, type SetupHarness, type SetupSource } from "../../src/core/onboarding";

/*
 * Setup's model step is drawn from what the harnesses and credential sources declare (P6.1c). The golden below is
 * main's catalog (core/onboarding.ts before it moved), with the two changes the move made: a sign-in's input names its
 * source and flow kind (`signin`), and the code sign-in's last step no longer says "(about monthly)", which was one
 * service's fact in core's words (the source's description still says it).
 */
test("the catalog from the built-in harnesses and sources: main's providers and ways, in main's order", () => {
  // Claude Code from its plugin, on (as the daemon and the CLI have it with the bundled plugins on).
  const { providers, methods } = setupCatalogOf(withClaudeCode());
  expect(providers).toEqual([
    { id: "anthropic", label: "Claude", description: "Your bots run Claude Code. A Claude Pro or Max subscription, or an Anthropic API key.", harness: "claude-code-tmux", harnessLabel: "Claude Code", runnable: true, plugin: "claude-code" },
    { id: "openai", label: "ChatGPT / OpenAI", description: "Your bots run Codex. A ChatGPT Plus or Pro subscription, or an OpenAI API key.", harness: "codex-app-server", harnessLabel: "Codex", runnable: true, plugin: "codex" },
  ]);
  expect(methods.map(({ id, provider, name, label, recommended, input }) => ({ id, provider, name, label, recommended, kind: input.kind }))).toEqual([
    { id: "claude-signin", provider: "anthropic", name: "claude", label: "Sign in to Claude", recommended: true, kind: "signin" },
    { id: "claude-subscription", provider: "anthropic", name: "claude", label: "Claude subscription token", recommended: undefined, kind: "paste" },
    { id: "anthropic-api", provider: "anthropic", name: "anthropic", label: "Anthropic API key", recommended: undefined, kind: "paste" },
    { id: "codex-chatgpt", provider: "openai", name: "chatgpt", label: "Sign in to ChatGPT", recommended: true, kind: "signin" },
    { id: "openai-api", provider: "openai", name: "openai", label: "OpenAI API key", recommended: undefined, kind: "paste" },
  ]);
  const [claude, subscription, , chatgpt, openai] = methods;
  expect(claude).toEqual({
    id: "claude-signin", provider: "anthropic", name: "claude", recommended: true,
    label: "Sign in to Claude", description: "Pro, Max or Team. Your bots also get this account's claude.ai connectors. Sign in again about once a month.",
    steps: [
      "Household starts Claude Code's own sign-in for you and shows its link.",
      "Open the link on any device, your phone too, and sign in to the account your bots should use.",
      "Paste the code Claude shows. Household keeps the sign-in fresh, and asks you to sign in again when Claude ends it.",
    ],
    input: { kind: "signin", source: "claude-signin", service: "Claude", flow: "code", connectors: "claude.ai connectors", keepsAccount: true },
  });
  expect(chatgpt).toEqual({
    id: "codex-chatgpt", provider: "openai", name: "chatgpt", recommended: true,
    label: "Sign in to ChatGPT", description: "Plus or Pro, with a code on any device. Your bots can also get this account's ChatGPT apps.",
    steps: [
      "Start the sign-in: Household shows a link and a one-time code.",
      "Open the link, sign in to ChatGPT and enter the code. If ChatGPT refuses device codes, allow them in its security settings ([help](https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices)).",
      "Setup goes on by itself once you are signed in.",
    ],
    // A stored source since P6.9: a ChatGPT key stays with its account too (D1).
    input: { kind: "signin", source: "codex-chatgpt", service: "ChatGPT", flow: "device", connectors: "ChatGPT apps", keepsAccount: true },
  });
  expect(subscription!.input).toEqual({ kind: "paste", label: "Token", placeholder: "sk-ant-oat01-…", prefix: "sk-ant-", wrong: "That does not look like a Claude token (sk-ant-oat01-…)." });
  expect(subscription!.steps).toEqual([
    "Install Claude Code on any computer ([how](https://code.claude.com/docs/en/setup)).",
    "Run `claude setup-token` and sign in with your Claude account in the browser.",
    "Copy the token it prints (`sk-ant-oat01-…`, valid for a year) and paste it here.",
  ]);
  expect(openai!.input).toEqual({ kind: "paste", label: "API key", placeholder: "sk-proj-…", prefix: "sk-", wrong: "That does not look like an OpenAI API key (sk-…)." });
  for (const method of methods) expect(method.steps.length).toBeGreaterThan(1);
});

test("the catalog is only what is declared: a provider once (its first harness), sign-ins of sources the harness accepts first, every other source's after it, a help link only over https", () => {
  const harnesses: SetupHarness[] = [
    { name: "h1", label: "One", accepts: [{ source: "s1" }, { source: "s-other" }], setup: [{ provider: "p", label: "P", description: "d", keys: [] }] },
    { name: "h2", label: "Two", setup: [{ provider: "p", label: "P again", description: "d2", keys: [] }, { provider: "q", label: "Q", description: "dq", keys: [] }] },
    { name: "h3", label: "Three" },
  ];
  const sources: SetupSource[] = [
    { id: "s1", harness: "h1", provider: "p", service: "S", connect: "device", setup: { keyName: "s", description: "x", help: "javascript:alert(1)" } },
    { id: "s-other", harness: "h1", provider: "q", service: "Other", connect: "code", setup: { keyName: "o", description: "y" } }, // another provider
    { id: "s-unused", harness: "h4", provider: "p", service: "U", connect: "code", setup: { keyName: "u", description: "z" } }, // not accepted
    { id: "s-alone", harness: "h5", provider: "r", service: "Alone", connect: "code", setup: { keyName: "a", description: "w" } }, // of a provider no harness offers
  ];
  const { providers, methods } = setupCatalog(harnesses, sources, (harness) => `${harness} (off)`);
  // Every source's sign-in is offered whatever harness is on (p6-design.md A.2.5): one of a provider no harness offers
  // brings its provider, as its service, its harness named by its label.
  expect(providers.map(({ id, harness, harnessLabel }) => [id, harness, harnessLabel])).toEqual([["p", "h1", "One"], ["q", "h2", "Two"], ["r", "h5", "h5 (off)"]]);
  // Never under a provider another harness offers (s-other's q is h2's, s-unused's p is h1's).
  expect(methods.map((method) => [method.id, method.provider])).toEqual([["s1", "p"], ["s-alone", "r"]]);
  // Under its own harness's provider, though that harness accepts it not: offered.
  expect(setupCatalog(harnesses, [{ ...sources[2]!, harness: "h1" }]).methods.map((method) => method.id)).toEqual(["s-unused"]);
  expect(methods.find((method) => method.id === "s-alone")!.steps[0]).toBe("Household starts h5 (off)'s own sign-in for you and shows its link.");
  expect(methods[0]!.steps[1]).toBe("Open the link, sign in to S and enter the code.");
});
