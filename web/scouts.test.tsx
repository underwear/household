import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { harnessWords, OldScouts, OldScoutsNoticeView, ScoutRuns, ScoutsPage, startedWords, startScout, type ScoutPageView } from "./components/scouts";
import { saveAndSay, savedWords, SCOUTS_OFF, SecretDialog, secretFieldsOf, SecretSwitches } from "./components/secrets";
import { Shell } from "./components/shell";
import { WorkspaceFeatureSettings } from "./components/workspace-features";
import { FeatureRegistry } from "../src/core/house-features";
import { routeOf } from "./router";
import { api, NotApplied, type WorkspaceView, type SecretView } from "./api";
import { scoutApi, type ScoutRunView } from "./scout-api";

/** The features list as `GET /api/features` gives it with no plugin on. */
const FEATURES = new FeatureRegistry().list();
const house: WorkspaceView = { name: "work", owners: [], pets: [{ name: "sibling", title: "Sibling", emoji: "🤖", display: "🤖 Sibling" } as WorkspaceView["pets"][number]], features: { scouts: true, sideworkers: true }, channels: [], network: [], secrets: [] } as unknown as WorkspaceView;
const limits = { cpus: 2, memoryMiB: 2048 };
const noop = async () => {};
const props = { house, agents: [], keys: [], refresh: noop, notify: () => {} };
const run = (extra: Partial<ScoutRunView> = {}): ScoutRunView => ({ id: "run-1", scout: "scout", title: "🧭 Scout #1", secrets: [], values: [], parent: "sibling", task: "Read <script>bad</script>", status: "done", startedAt: "2026-11-07T12:00:00Z", endedAt: "2026-11-07T12:05:00Z", outcome: "success", ...extra });
const view = (extra: Partial<ScoutPageView> = {}): ScoutPageView => ({ runs: [], agent: { agent: "claude-code-tmux", key: "claude", model: "opus" }, limits, old: null, ...extra });

test("routes: Scouts is a page of its own; earlier releases' scout, capability and draft pages lead to it", () => {
  expect(routeOf("/workspaces/work/scouts")).toEqual({ page: "workspace", name: "work", tab: "scouts" });
  for (const old of ["/workspaces/work/capabilities", "/workspaces/work/capabilities/heroku", "/workspaces/work/scouts/prod-ops", "/workspaces/work/scouts/prod-ops/access", "/workspaces/work/scouts/drafts/d1", "/workspaces/work/special-scouts/x", "/workspaces/work/scout-default"]) {
    expect(routeOf(old)).toEqual({ page: "redirect", to: "/workspaces/work/scouts" });
  }
});

test("scouts off: no nav entry; the page says so and still lists the old scouts; the feature switch links to its settings only when on", () => {
  const off = { ...house, features: { ...house.features!, scouts: false } };
  const shell = (h: WorkspaceView, path = "/workspaces/work") => renderToStaticMarkup(<Shell me={{} as never} houses={[h]} house="work" path={path} theme="dark" onToggleTheme={() => {}} onSignOut={() => {}} onNewWorkspace={() => {}}>{null}</Shell>);
  expect(shell(off)).not.toContain('href="/workspaces/work/scouts"');
  expect(shell(house)).toContain('href="/workspaces/work/scouts"');
  expect(shell(house)).not.toContain("capabilities");
  const page = renderToStaticMarkup(<ScoutsPage {...props} house={off} initial={view({ old: { workspace: "work", scouts: ["prod-ops"], capabilities: [], counts: { scouts: 1, capabilities: 0, routineLists: 0, drafts: 0, skillsFolders: 0 } } })} />);
  expect(page).toContain("Turn on in Settings");
  expect(page).toContain("Old scouts (inactive since v0.29)");
  expect(renderToStaticMarkup(<WorkspaceFeatureSettings known={FEATURES} house={house} refresh={noop} notify={() => {}} />)).toContain("Scout settings");
});

test("Scouts: what a scout is, Settings and Start, a quiet line when none runs, recent runs; no harness called out", () => {
  const html = renderToStaticMarkup(<ScoutsPage {...props} initial={view({ runs: [run()] })} />);
  for (const label of [">Settings<", ">Start a scout<", "None running", ">Recent runs<", "🧭 Scout #1", "no context about you", "Run card", "its report if you pass it"]) expect(html).toContain(label);
  // Earlier releases' named scouts and capabilities are gone; routines (saved briefs, every run carded) are this release's.
  for (const gone of ["Capabilities", "+ New scout", ">Drafts<", "routine scouts", "Routine scouts"]) expect(html).not.toContain(gone);
  expect(html).toContain(">Routines<");
  expect(html).toContain("each run a bot starts still shows you its full Run card");
  expect(html).toContain(">Save as routine<"); // on a run that succeeded
  expect(html).toContain("Read &lt;script&gt;bad&lt;/script&gt;");
  const busy = renderToStaticMarkup(<ScoutsPage {...props} initial={view({ runs: [run({ status: "running", outcome: undefined, network: "only api.github.com", secrets: ["github-token"] })] })} />);
  expect(busy).toContain(">Running<");
  expect(busy).toContain("Stop…");
  expect(busy).toContain("only api.github.com · 🔑 github-token");
  const bare = renderToStaticMarkup(<ScoutsPage {...props} initial={view({ agent: null })} />);
  expect(bare).toContain("Scouts have no harness yet: bots cannot start one.");
});

test("the old scouts of a workspace: names and counts only, inert", () => {
  const html = renderToStaticMarkup(<OldScouts old={{ workspace: "work", scouts: ["general", "prod-ops"], capabilities: ["browser"], counts: { scouts: 2, capabilities: 1, routineLists: 1, drafts: 3, skillsFolders: 1 } }} />);
  for (const said of ["Old scouts (inactive since v0.29)", "Named scouts (2): general, prod-ops; 1 with a routine list", "Capabilities (1): browser", "Drafts from bots: 3", "Capability skills folders: 1", "Going back to v0.28 finds them as they were"]) expect(html).toContain(said);
});

test("run history: escaped tasks, outcomes in words, the calling bot by title, the owner's own as You; an old run by its scout's title", () => {
  const html = renderToStaticMarkup(<ScoutRuns house="work" pets={house.pets} runs={[run(), run({ id: "run-2", byOwner: true, outcome: "blocked" }), run({ id: "run-3", title: "🧭 General #4", blueprint: "general", capabilities: ["browser"], outcome: "failed" })]} refresh={noop} />);
  expect(html).toContain("Succeeded");
  expect(html).toContain("Blocked");
  expect(html).toContain("Failed");
  expect(html).toContain(">Sibling<");
  expect(html).toContain(">You<");
  expect(html).toContain("🧭 General #4");
});

test("secrets: hidden from bots and Scouts may use are two switches of their own; the dialog asks no audience", () => {
  const secret: SecretView = { name: "github", credential: { last4: "abcd", length: 40, fingerprint: "f" }, createdAt: null, updatedAt: null, hosts: ["api.github.com"], header: "authorization", env: "GITHUB_TOKEN", placeholder: "household-secret-github", hiddenFromBots: true, scouts: "on", note: null } as unknown as SecretView;
  const dialog = renderToStaticMarkup(<SecretDialog house="work" secret={secret} onClose={() => {}} save={noop} />);
  expect(dialog).toContain("Hidden from bots: no bot or sideworker gets it, not even as a placeholder.");
  for (const gone of ["capabilit", "Who gets it", "Only scouts with"]) expect(dialog).not.toContain(gone);
});

test("a new secret chooses, in the same form, whether bots get it and whether scouts may use it; the requests carry it, and an old scout's confirmation", async () => {
  const fresh = renderToStaticMarkup(<SecretDialog house="work" onClose={() => {}} save={noop} />);
  for (const said of ["Hide from bots", "No bot or sideworker ever gets it, not even as a placeholder.", "Scouts may use", "Whether bots get it stays as set above."]) expect(fresh).toContain(said);
  const form = { value: " v ", hosts: ["api.github.com"], env: "GITHUB_TOKEN", header: "", note: "", hidden: true, scouts: true };
  expect(secretFieldsOf({ ...form, editing: false })).toEqual({ value: "v", hosts: ["api.github.com"], env: "GITHUB_TOKEN", header: null, note: null, hidden: true, scouts: true });
  expect(secretFieldsOf({ ...form, editing: true, value: "" })).toEqual({ hosts: ["api.github.com"], env: "GITHUB_TOKEN", header: null, note: null }); // an edit's switches are its row's
  expect(secretFieldsOf({ ...form, editing: true, value: "", confirmTied: true })).toMatchObject({ confirm: "old-scouts" });
  // An edit of a secret an old scout is tied to: a new variable is said in the form before it is saved.
  const tied = { name: "github", credential: { last4: "abcd", length: 40, fingerprint: "f" }, createdAt: null, updatedAt: null, hosts: ["api.github.com"], header: "authorization", env: "GITHUB_TOKEN", placeholder: "household-secret-github", hiddenFromBots: true, scouts: "off", oldScouts: ["heroku-cli"], oldScoutTies: ["heroku-cli"], note: null } as unknown as SecretView;
  expect(renderToStaticMarkup(<SecretDialog house="work" secret={tied} onClose={() => {}} save={noop} />)).not.toContain("An old scout used secret");
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({ secrets: [] });
    }) as typeof fetch;
    await api.addSecret("work", "github", { value: "v", hosts: ["api.github.com"], header: null, env: "GITHUB_TOKEN", note: null, hidden: true, scouts: true });
    await api.setSecretBots("work", "github", true, true);
    await api.removeSecret("work", "github", true);
    await api.removeSecret("work", "npm");
    expect(requests).toEqual([
      { url: "/api/houses/work/secrets", method: "POST", body: { name: "github", value: "v", hosts: ["api.github.com"], header: null, env: "GITHUB_TOKEN", note: null, hidden: true, scouts: true } },
      { url: "/api/houses/work/secrets/github/bots", method: "PUT", body: { visible: true, confirm: "old-scouts" } },
      { url: "/api/houses/work/secrets/github?confirm=old-scouts", method: "DELETE" },
      { url: "/api/houses/work/secrets/npm", method: "DELETE" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the scouts API: runs, the owner's start, harness and size, and the old scouts list", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    await scoutApi.runs("my workspace");
    await scoutApi.start("my workspace", { task: "Look", network: ["api.example.com"], secrets: ["github"], values: { pin: "1" } });
    await scoutApi.stop("my workspace", "scout-1");
    await scoutApi.limits("my workspace");
    await scoutApi.legacy();
    await scoutApi.dismissLegacy();
    expect(requests).toEqual([
      { url: "/api/houses/my%20workspace/scout-runs", method: "GET" },
      { url: "/api/houses/my%20workspace/scout-runs", method: "POST", body: { task: "Look", network: ["api.example.com"], secrets: ["github"], values: { pin: "1" } } },
      { url: "/api/houses/my%20workspace/scout-runs/scout-1", method: "DELETE" },
      { url: "/api/houses/my%20workspace/scout-limits", method: "GET" },
      { url: "/api/scouts-legacy", method: "GET" },
      { url: "/api/scouts-legacy/dismiss", method: "POST" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("QA M1: the one-time notice of old scouts is stacked paragraphs, then Dismiss: nothing in it widens the page", () => {
  const lines = ["Scouts were simplified in v0.29: …", "Keys that put a value inside the VM are gone: work/shopper-card → shop-card."];
  const html = renderToStaticMarkup(<OldScoutsNoticeView lines={lines} onDismiss={() => {}} />);
  expect(html).toContain('<div class="banner stacked" role="status"><p>Scouts were simplified in v0.29: …</p><p>Keys that put a value inside the VM are gone: work/shopper-card → shop-card.</p><button type="button" class="btn small">Dismiss</button></div>');
  const css = readFileSync(join(import.meta.dir, "styles", "base.css"), "utf8");
  expect(css).toContain(".banner.stacked { flex-direction: column;");
  expect(css).toContain(".banner { overflow-wrap: anywhere; }");
  expect(css).toContain(".banner > * { min-width: 0; }");
});

test("QA m8: the owner's own start says where each secret is filled in, as house scout run does, and where its thread opens", () => {
  expect(startedWords([])).toEqual(["Scout started: it gets ready, then its thread opens in the chat.", false]);
  expect(startedWords([{ name: "github", hosts: ["api.github.com:443"], unusable: [] }])).toEqual(["Scout started: it gets ready, then its thread opens in the chat. Secrets: github → api.github.com:443.", false]);
  expect(startedWords([{ name: "github", hosts: ["api.github.com:443"], unusable: [] }, { name: "npm", hosts: [], unusable: ["registry.npmjs.org:443"] }])).toEqual(["Scout started: it gets ready, then its thread opens in the chat. Secrets: github → api.github.com:443; npm: filled in nowhere (none of its hosts is in its network: registry.npmjs.org:443).", true]);
});

test("QA m12: the Scouts page names its harness as people do (with its model), and Features describes scouts as they are now", () => {
  const agents = [{ name: "claude-code-tmux", label: "Claude Code" }, { name: "codex-app-server", label: "Codex" }];
  expect(harnessWords({ agent: "codex-app-server", key: "k" }, agents)).toBe("Codex");
  expect(harnessWords({ agent: "claude-code-tmux", key: "k", model: "opus" }, agents)).toBe("Claude Code · opus");
  expect(harnessWords({ agent: "gone", key: "k" }, agents)).toBe("gone");
  expect(harnessWords(null, agents)).toBe("no harness");
  const html = renderToStaticMarkup(<ScoutsPage {...props} agents={agents as never} initial={view({ agent: { agent: "codex-app-server", key: "k" } })} />);
  expect(html).toContain("Runs on Codex · 2 vCPU");
  expect(html).not.toContain("codex-app-server");
  const features = renderToStaticMarkup(<WorkspaceFeatureSettings known={FEATURES} house={house} refresh={noop} notify={() => {}} />);
  expect(features).toContain("A bot can ask for a scout for a task: an agent in a disposable VM, with a browser and base tools. What a bot asks for runs only once you press Run on its card.");
  expect(features).not.toContain("specialists");
});

test("QA M2: a secret's row has two switches named for what they are, each pressed as it is: never «Scouts: off» while scouts may use it", () => {
  const row = (secret: Pick<SecretView, "hiddenFromBots" | "scouts">) => renderToStaticMarkup(<SecretSwitches secret={secret} onHidden={() => {}} onScouts={() => {}} />);
  const both = row({ hiddenFromBots: true, scouts: "on" });
  expect(both).toContain('<span>Hidden from bots</span><button type="button" role="switch" aria-checked="true"');
  expect(both).toContain('<span>Scouts may use</span><button type="button" role="switch" aria-checked="true"');
  const neither = row({ hiddenFromBots: false, scouts: "off" });
  expect(neither).toContain('<span>Hidden from bots</span><button type="button" role="switch" aria-checked="false"');
  expect(neither).toContain('<span>Scouts may use</span><button type="button" role="switch" aria-checked="false"');
  for (const html of [both, neither]) for (const gone of ["Scouts: off", "Show to bots", "Hide from bots", "aria-pressed"]) expect(html).not.toContain(gone);
  expect(row({ hiddenFromBots: false, scouts: "unavailable" })).not.toContain("Scouts may use");
  // QA m16: the switches wrap as a pair, and Edit with Remove as a pair: Remove never on a line of its own.
  const css = readFileSync(join(import.meta.dir, "styles", "screens.css"), "utf8");
  expect(css).toContain(".secret-switches, .row-edit { display: inline-flex; align-items: center; flex-wrap: nowrap;");
  expect(readFileSync(join(import.meta.dir, "components", "secrets.tsx"), "utf8")).toContain('<span className="row-edit"><RowActions');
});

test("QA m7 (GPT 4): a save's warnings are said once, together, before the list is read again: a stalled read holds back none of them", async () => {
  expect(savedWords(undefined, "Secret github saved", SCOUTS_OFF)).toEqual([`Secret github saved. ${SCOUTS_OFF}`, true]);
  expect(savedWords(undefined, "Secret github saved")).toEqual(["Secret github saved", false]);
  const told: [string, boolean | undefined][] = [];
  const notify = (text: string, warning?: boolean) => { told.push([text, warning]); };
  let read!: () => void;
  const reading = new Promise<void>((resolve) => { read = resolve; });
  // Saved into a paused workspace, and Scouts may use turned off: both in the one notice, said while the read still waits.
  const saving = saveAndSay(Promise.resolve({ secrets: [], paused: "over its budget", scoutsOff: true }), "Secret github saved", { notify, load: () => reading, more: (answer) => ((answer as { scoutsOff?: true }).scoutsOff ? SCOUTS_OFF : undefined) });
  await Bun.sleep(0);
  expect(told).toHaveLength(1);
  expect(told[0]![0]).toContain("This workspace");
  expect(told[0]![0]).toContain("over its budget");
  expect(told[0]![0]).toEndWith(SCOUTS_OFF);
  expect(told[0]![1]).toBe(true);
  read();
  await saving;
  expect(told).toHaveLength(1);
  // Saved but not applied: the server's words (what it turned off among them) are the notice.
  told.length = 0;
  await saveAndSay(Promise.reject(new NotApplied(`saved in household.yaml, but the daemon could not apply it: see its log; scouts may no longer use it`)), "Secret github saved", { notify, load: async () => {} });
  expect(told).toEqual([["saved in household.yaml, but the daemon could not apply it: see its log; scouts may no longer use it", true]]);
});

test("QA m8 (GPT 5): a start the server took (201) is done: said with where its secrets fill in, the dialog closes; a failed read of the runs is said apart and starts nothing again", async () => {
  const told: [string, boolean | undefined][] = [];
  let starts = 0;
  const start = async () => { starts++; return { secrets: [{ name: "github", hosts: ["api.github.com:443"], unusable: [] }] }; };
  // The runs' read fails (503) after the start: the start still resolves (the dialog closes), never inviting a second one.
  await expect(startScout(start, async () => { throw new Error("the daemon answered 503"); }, (text, warning) => { told.push([text, warning]); })).resolves.toBeUndefined();
  await Bun.sleep(0);
  expect(starts).toBe(1);
  expect(told[0]).toEqual(["Scout started: it gets ready, then its thread opens in the chat. Secrets: github → api.github.com:443.", false]);
  expect(told[1]).toEqual(["Scout started: it gets ready, then its thread opens in the chat. Secrets: github → api.github.com:443. The list of runs can't be read now (the daemon answered 503): it shows with the next read.", true]);
  // A start the server refused: refused (the dialog says why), nothing said as started.
  told.length = 0;
  await expect(startScout(async () => { throw new Error("secrets: scouts may not use stripe"); }, async () => {}, (text, warning) => { told.push([text, warning]); })).rejects.toThrow("scouts may not use stripe");
  expect(told).toEqual([]);
});

test("QA F2, m5: recent runs are the newest first (the API lists oldest first), five shown; a running routine run says its routine", () => {
  const runs = Array.from({ length: 7 }, (_, i) => run({ id: `run-${i + 1}`, title: `🧭 Scout #${i + 1}`, startedAt: `2027-01-01T1${i}:00:00Z`, endedAt: `2027-01-01T1${i}:05:00Z` }));
  const html = renderToStaticMarkup(<ScoutsPage {...props} initial={view({ runs })} />);
  const order = [...html.matchAll(/🧭 Scout #(\d)/g)].map((match) => Number(match[1]));
  expect(order).toEqual([7, 6, 5, 4, 3]);
  expect(html).toContain("Show all 7");
  const busy = renderToStaticMarkup(<ScoutsPage {...props} initial={view({ runs: [run({ status: "running", outcome: undefined, fromRoutine: { id: "rt-1", name: "bus-ticket", revision: 3 } })] })} />);
  expect(busy).toContain("Working · routine bus-ticket r3");
});

test("the scout report dialog shows a report as it is written: its channel's HTML drawn from the allowlist (links kept, no markup from the text), plain text as written, never read as Markdown", async () => {
  const { ScoutReport } = await import("./components/scouts");
  const html = renderToStaticMarkup(<ScoutReport run={{ report: '<b>Three buses</b>\n• 08:15 · <a href="https://tickets.example.com/t/1">book</a>\nUse <code>A&amp;B</code>; **not markdown** <img src=x onerror=alert(1)>', reportFormat: "html" }} />);
  expect(html).toContain("<strong>Three buses</strong>");
  expect(html).toContain('href="https://tickets.example.com/t/1"');
  expect(html).toContain("<code>A&amp;B</code>");
  expect(html).toContain("**not markdown**");
  // A tag off the allowlist is text as written, never an element.
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  // Its line breaks stay (the channel's markup writes them as newlines).
  expect(html).toContain('class="chat-rich chat-lines"');
  const plain = renderToStaticMarkup(<ScoutReport run={{ report: "Plain: **stars stay**, <b>tags stay</b>\n- line two" }} />);
  expect(plain).toContain('class="chat-plain"');
  expect(plain).toContain("**stars stay**, &lt;b&gt;tags stay&lt;/b&gt;\n- line two");
  expect(plain).not.toContain("<strong>");
  expect(plain).not.toContain("<li>");
});
