import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { api, type KeyView } from "./api";
import { AddKeyDialog } from "./components/add-key";
import { SigninAbout, signinAccount, signinPhaseText } from "./components/signin";
import { setupCatalogOf } from "../src/app/agents";
import type { SetupCatalog } from "../src/core/onboarding";

/*
 * One sign-in dialog per flow kind (P6.1c): the words are core's, drawn from what the source declares (its service's
 * name, its flow kind, what signing in means); the calls go to the generic `/api/sources/…` routes only.
 */

const SETUP = setupCatalogOf();
const key = (fields: Partial<KeyView>): KeyView => ({
  name: "k", provider: "anthropic", kind: "sign-in", credential: { last4: null, length: "under 16", fingerprint: null }, createdAt: null, updatedAt: null,
  note: null, pets: [], houses: null, allowOverage: false, allowance: null, accountConnectors: true, signin: null, source: null, ...fields,
});
const dialog = (props: Partial<Parameters<typeof AddKeyDialog>[0]>) =>
  renderToStaticMarkup(<AddKeyDialog keys={[]} setup={SETUP} onClose={() => {}} onDone={async () => {}} {...props} />);

test("the sign-in calls go to the source's generic routes, never the old ones", async () => {
  const original = globalThis.fetch;
  const asked: string[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      asked.push(`${options?.method ?? "GET"} ${String(url)}${options?.body ? ` ${String(options.body)}` : ""}`);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await api.sources();
    await api.startSignin("a-source", "my key");
    await api.signinState("a-source", "my key");
    await api.finishSignin("a-source", "s 1", "the-code");
    await api.cancelSignin("a-source", "my key", "s 1");
    await api.cancelSignin("a-source", "my key");
  } finally {
    globalThis.fetch = original;
  }
  expect(asked).toEqual([
    "GET /api/sources",
    'POST /api/sources/a-source/signin {"key":"my key"}',
    "GET /api/sources/a-source/signin/my%20key",
    'POST /api/sources/a-source/signin/s%201/code {"code":"the-code"}',
    "DELETE /api/sources/a-source/signin/my%20key?id=s%201",
    "DELETE /api/sources/a-source/signin/my%20key",
  ]);
});

test("no web code speaks the old sign-in routes or names a harness's vendor in a sign-in", () => {
  const dir = join(import.meta.dir, "components");
  const sources = [join(import.meta.dir, "api.ts"), ...readdirSync(dir).filter((file) => file.endsWith(".tsx")).map((file) => join(dir, file))];
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(/\/api\/onboarding\/[a-z]+\/login|\/api\/keys\/[a-z]+\/signin|-signin`/);
  }
  const signin = readFileSync(join(dir, "signin.tsx"), "utf8") + readFileSync(join(dir, "key-connect.tsx"), "utf8") + readFileSync(join(dir, "add-key.tsx"), "utf8");
  expect(signin).not.toMatch(/claude|codex|chatgpt|anthropic|openai/i);
});

test("Sign in again, by the key's own source: a code sign-in starts with its link, a device sign-in with its service's code", () => {
  const code = dialog({ again: key({ name: "home", source: "claude-signin" }) });
  expect(code).toContain("Sign in again: home");
  expect(code).toContain("Household starts Claude Code&#x27;s own sign-in for you and shows its link.");
  expect(code).toContain(">Get sign-in link<");
  const device = dialog({ again: key({ name: "gpt", provider: "openai", kind: "subscription", source: "codex-chatgpt" }) });
  expect(device).toContain("Sign in again: gpt");
  expect(device).toContain("Open the link, sign in to ChatGPT and enter the code.");
  expect(device).toContain(">Sign in with ChatGPT<");
  // Whose it is now, with the service's name when the provider says nothing more.
  const signin = { email: null, orgName: null, subscriptionType: null, expiresAt: 0, endsAt: null, renewedAt: null };
  expect(dialog({ again: key({ name: "home", source: "claude-signin", signin }) })).toContain("Now: Claude account. Another account moves its bots there.");
});

test("the provider and way to sign in come from the catalog alone: another harness's words, none of the built-in ones", () => {
  const other: SetupCatalog = {
    providers: [{ id: "p", label: "Provider P", description: "Runs on P.", harness: "h", harnessLabel: "Harness H" }],
    methods: [{ id: "s", provider: "p", name: "pkey", label: "Sign in to Service S", description: "Plans.", steps: ["One.", "Two."], input: { kind: "signin", source: "s", service: "Service S", flow: "device" } }],
  };
  const html = dialog({ setup: other });
  expect(html).toContain("How will Harness H sign in?");
  expect(html).toContain("Sign in to Service S");
  expect(html).not.toMatch(/Claude|Codex|ChatGPT/);
  const none = dialog({ setup: { providers: [], methods: [] } });
  expect(none).toContain("No harness of this Household offers a way to add this key here.");
});

test("what a source says signing in means is shown as text, never as markup", () => {
  const html = renderToStaticMarkup(<SigninAbout lines={["<b>bold</b> & <script>x</script>", "plain"]} />);
  expect(html).toContain("&lt;b&gt;bold&lt;/b&gt; &amp; &lt;script&gt;x&lt;/script&gt;");
  expect(html).not.toContain("<script>");
  expect(renderToStaticMarkup(<SigninAbout lines={[]} />)).toBe("");
});

test("a code sign-in's start in words, the same for every source; whose a sign-in is", () => {
  const now = 100_000;
  expect(signinPhaseText({ phase: "image", since: now - 90_000, startedAt: 0 }, now)).toBe("Downloading the sign-in VM's image: only the first time, it can take several minutes (1 min 30 s).");
  expect(signinPhaseText({ phase: "booting", since: now - 2_000, startedAt: 0 }, now)).toBe("Booting the sign-in VM…");
  expect(signinPhaseText({ phase: "login", since: now - 7_000, startedAt: 0 }, now)).toBe("Starting the sign-in in the VM (7 s)…");
  expect(signinAccount({ email: "me@example.com", orgName: "Home", subscriptionType: "max", expiresAt: 0, endsAt: null, renewedAt: null }, "S")).toBe("me@example.com · Home · max");
});
