import { expect, test } from "bun:test";
import { credentialDates } from "./components/credential";
import { momentWords } from "../src/core/when";
import { withClaudeCode } from "../test/plugins/claude-code-kit";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { api, type KeyView, type SourceSigninStateView, type SourceSigninView } from "./api";
import { AddKeyDialog } from "./components/add-key";
import { KeyDialog } from "./components/keys";
import { SigninAbout, SigninLine, cancelOnLeave, deviceProgress, signinAccount, signinPhaseText } from "./components/signin";
import { shortWhen } from "./components/when";
import { setupCatalogOf } from "../src/app/agents";
import type { SetupCatalog } from "../src/core/onboarding";

/*
 * One sign-in dialog per flow kind (P6.1c): the words are core's, drawn from what the source declares (its service's
 * name, its flow kind, what signing in means); the calls go to the generic `/api/sources/…` routes only.
 */

const SETUP = setupCatalogOf(withClaudeCode());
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

/** The web's own code, every file of it (tests and dependencies apart). */
function webSources(dir = import.meta.dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : webSources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}
/** A file's code without its comments (a `//` after a space or at a line's start, so an address's `https://` stays). */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

test("no web code speaks the old sign-in routes, in any form: literal, template or concatenated", () => {
  const files = webSources();
  expect(files.length).toBeGreaterThan(20);
  for (const file of files) {
    const text = code(readFileSync(file, "utf8"));
    for (const line of text.split("\n")) {
      expect({ file, line, old: /\/api\/onboarding\/.*login|\/api\/keys\/.*signin|[a-z]+-signin(?![-\w])/.test(line) }).toEqual({ file, line, old: false });
    }
  }
  // The forms the check catches, so it can't go blind.
  for (const old of ["`/api/onboarding/${word}/login`", '"/api/keys/" + k + "/claude-signin"', '"/api/keys/claude/signin"', "`/api/keys/${name}/${word}-signin`"]) {
    expect(/\/api\/onboarding\/.*login|\/api\/keys\/.*signin|[a-z]+-signin(?![-\w])/.test(old)).toBe(true);
  }
});

test("no harness vendor is named in the web's key, setup, harness and sign-in code (comments apart)", () => {
  const dir = join(import.meta.dir, "components");
  for (const file of ["signin.tsx", "key-connect.tsx", "add-key.tsx", "keys.tsx", "setup.tsx", "bots.tsx"].map((name) => join(dir, name)).concat(join(import.meta.dir, "api.ts"))) {
    const found = code(readFileSync(file, "utf8")).match(/claude|codex|chatgpt|anthropic|openai/gi);
    expect({ file, found }).toEqual({ file, found: null });
  }
  expect(code("// Claude\nconst a = 1; /* Codex */ const url = \"https://x.example/claude\";")).toContain("claude");
});

test("a source's about lines reach the page only through SigninAbout, as text; no web code renders raw HTML", () => {
  const signin = readFileSync(join(import.meta.dir, "components", "signin.tsx"), "utf8");
  // The hook's `about` (the source's lines) is set from GET /api/sources and read in one place: SigninAbout's lines.
  expect(code(signin).match(/(?<![\w.-])about(?![\w:-])[^;\n]*/g)).toEqual(["about, setAbout] = useState<string[]>()", "about && <SigninAbout lines={about} />"]);
  for (const file of webSources()) expect({ file, raw: readFileSync(file, "utf8").includes("dangerouslySetInnerHTML") }).toEqual({ file, raw: false });
});

test("a device sign-in's state, for the one this page started: waits, is done, failed, or ended by another or a restart", () => {
  const state = (fields: Partial<SourceSigninStateView>): SourceSigninStateView => ({ flow: "device", id: "d1", status: "waiting", progress: null, ...fields });
  expect(deviceProgress(state({}), "d1", "k", "S")).toEqual({ kind: "waiting" });
  expect(deviceProgress(state({ status: "done" }), "d1", "k", "S")).toEqual({ kind: "done" });
  expect(deviceProgress(state({ status: "failed", error: "refused" }), "d1", "k", "S")).toEqual({ kind: "ended", why: "refused" });
  expect(deviceProgress(state({ status: "failed" }), "d1", "k", "S")).toEqual({ kind: "ended", why: "The S sign-in did not finish; no key was saved." });
  // Another sign-in of the key, done or not, never finishes this one.
  expect(deviceProgress(state({ id: "d2", status: "done" }), "d1", "k", "S")).toEqual({ kind: "ended", why: "Another sign-in of key k started meanwhile; this one ended." });
  expect(deviceProgress(state({ id: null, status: "none" }), "d1", "k", "S")).toEqual({ kind: "ended", why: "The sign-in ended before it finished (or Household restarted): start again." });
});

test("leaving half-way cancels only this page's sign-in by its id; a code start without one, whatever is under way", () => {
  expect(cancelOnLeave("device", { device: "d1", pending: false })).toEqual({ signin: "d1" });
  // A device start under way has its id already (the page's own, chosen before it asked): it is cancelled by it (M4).
  expect(cancelOnLeave("device", { attempt: "a1", pending: true })).toEqual({ signin: "a1" });
  expect(cancelOnLeave("device", { pending: true })).toBeUndefined();
  expect(cancelOnLeave("device", { attempt: "a1", pending: false })).toBeUndefined();
  expect(cancelOnLeave("code", { link: "l1", pending: false })).toEqual({ signin: "l1" });
  expect(cancelOnLeave("code", { pending: true })).toEqual({ signin: undefined });
  expect(cancelOnLeave("code", { pending: false })).toBeUndefined();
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
  const signin = { email: null, orgName: null, subscriptionType: null, expiresAt: 0, endsAt: null, renewedAt: null, withheld: null, problem: null };
  // Opus M1 / GPT M4: each source's own policy. A Claude key stays with its organization (A5), a ChatGPT one with its
  // account (D1, P6.9); the words name neither's kind of account.
  const claude = dialog({ again: key({ name: "home", source: "claude-signin", signin }) });
  expect(claude).toContain("Now: Claude account. It stays with this account: another one goes under another key name.");
  expect(claude).not.toContain("Another account moves its bots there");
  const gpt = dialog({ again: key({ name: "gpt", provider: "openai", kind: "subscription", source: "codex-chatgpt", signin }) });
  expect(gpt).toContain("It stays with this account: another one goes under another key name.");
  expect(gpt).not.toContain("Another account moves its bots there");
  expect(gpt).not.toContain("organization");
});

test("the provider and way to sign in come from the catalog alone: another harness's words, none of the built-in ones", () => {
  const other: SetupCatalog = {
    providers: [{ id: "p", label: "Provider P", description: "Runs on P.", harness: "h", harnessLabel: "Harness H", runnable: true }],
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
  expect(signinPhaseText({ phase: "queued", since: now - 1_000, startedAt: 0 }, now)).toBe("Waiting for a sign-in VM: two at most run at once…");
  expect(signinPhaseText({ phase: "login", since: now - 7_000, startedAt: 0 }, now)).toBe("Starting the sign-in in the VM (7 s)…");
  expect(signinAccount({ email: "me@example.com", orgName: "Home", subscriptionType: "max", expiresAt: 0, endsAt: null, renewedAt: null, withheld: null, problem: null }, "S")).toBe("me@example.com · Home · max");
});

test("review M1/M2: a device start is bound at submit to its source, key and id; a cancel ends the wait at once, by that id; a late answer is ignored; too late is told", async () => {
  const { DeviceStart } = await import("./components/signin");
  const posted = Promise.withResolvers<SourceSigninView>();
  const calls: string[] = [];
  let tooLate = false;
  const run = new DeviceStart("codex-chatgpt", "first-name", {
    start: (source, key, attempt) => { calls.push(`POST ${source} ${key} ${attempt}`); return posted.promise; },
    cancel: async (source, key, attempt) => { calls.push(`DELETE ${source} ${key} ${attempt}`); return tooLate ? { tooLate } : {}; },
  }, "a1");
  const starting = run.start();
  // The POST is slow (an image downloading); the person cancels.
  expect(await run.cancel()).toEqual({ tooLate: false });
  expect(await Promise.race([starting, Bun.sleep(200).then(() => "still waiting")])).toBeUndefined();
  // Its answer, coming late, is not taken.
  posted.resolve({ id: "a1", key: "first-name", flow: "device", url: "https://auth.openai.com/codex/device", code: "FRZT-9KQ2M" });
  expect(calls).toEqual(["POST codex-chatgpt first-name a1", "DELETE codex-chatgpt first-name a1"]);
  tooLate = true;
  const saving = new DeviceStart("codex-chatgpt", "k", { start: () => new Promise(() => {}), cancel: async () => ({ tooLate: true }) }, "a2");
  void saving.start();
  expect(await saving.cancel()).toEqual({ tooLate: true });
});

test("GPT M4: a sign-in key's edit dialog says its own source's rule: a Claude key keeps its account, a ChatGPT one may move", () => {
  const edit = (keepsAccount: boolean, view: KeyView) => renderToStaticMarkup(<KeyDialog providers={[]} keyView={view} keepsAccount={keepsAccount} onClose={() => {}} save={async () => {}} />);
  expect(edit(true, key({ name: "home", source: "claude-signin" }))).toContain("another account goes under another key name");
  expect(edit(false, key({ name: "gpt", provider: "openai", source: "codex-chatgpt" }))).toContain("or to move it to another account");
});

test("a sign-in's token end and its last day: always with the date, in English, the time with its zone (QA m6); shortWhen in English too", () => {
  const now = new Date(2026, 11, 30, 9, 0).getTime();
  const today = new Date(2026, 11, 30, 14, 5).getTime();
  const later = new Date(2027, 0, 2, 14, 5).getTime();
  const gone = new Date(2026, 11, 28, 14, 5).getTime();
  expect(shortWhen(today, now)).toBe("14:05");
  expect(shortWhen(later, now)).toBe("2 Jan, 14:05");
  const view = { email: null, orgName: null, subscriptionType: null, endsAt: null as number | null, renewedAt: now - 3_600_000, withheld: null, problem: null };
  const line = (signin: Partial<typeof view> & { expiresAt: number }) => renderToStaticMarkup(<SigninLine signin={{ ...view, ...signin }} now={now} />);
  // Today's token end too: its date and its zone, never a bare clock time.
  expect(line({ expiresAt: today })).toContain(`token until ${momentWords(today)}`);
  expect(momentWords(today)).toMatch(/^30 Dec 2026, 14:05 \S+$/);
  expect(line({ expiresAt: later })).toContain(`token until ${momentWords(later)}`);
  expect(line({ expiresAt: gone })).toContain(`token ended ${momentWords(gone)}`);
  expect(line({ expiresAt: 0 })).not.toContain("token");
  // Its last day in English whatever the browser's language: «sign in again by 25 Jan 2027».
  expect(line({ expiresAt: 0, endsAt: new Date(2027, 0, 25, 12, 0).getTime() })).toContain("sign in again by 25 Jan 2027");
  // A finite expiry past what a Date holds (GPT 6): the line still renders, with the fallback.
  expect(line({ expiresAt: 8_640_000_000_000_001 })).toContain("token until an unknown time");
  // A key's or a secret's dates the same way: «added 28 Dec 2026», never the browser's «28 дек. 2026 г.».
  expect(credentialDates(new Date(2026, 11, 28, 12, 0).getTime(), null)).toBe("added 28 Dec 2026");
});
