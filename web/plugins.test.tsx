import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { afterSave, AFTER_SAVE_MS, settingsProblemWords, capabilityLines, ConnectorForgets, FAILED_BACKOFF_MS, filterPlugins, followPlugins, inTransit, MissingPlugin, PLUGINS_EVERY_MS, PluginCard, READ_TIMEOUT_MS, PluginDetail, PluginGrid, pluginKind, PluginSettingsForm, PluginsSection, SettingsFields, savedWords, settingsDraft, settingsFromDraft, toggleDialog, TURNING_OFF_REFRESH_MS } from "./components/plugins";
import type { PollClock } from "./components/chat-poll";
import type { PluginToggleView, PluginView } from "./api";
import { RESTART_WORDS } from "../src/core/plugin";
import { pluginPath, routeOf } from "./router";
import { settingFields } from "../src/core/plugin-settings";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Timers a test moves on by hand. */
function fakeClock() {
  let now = 0, next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: PollClock & { advance(ms: number): Promise<void>; pending(): number[] } = {
    setTimeout: (run, ms) => { timers.set(++next, { at: now + ms, run }); return next; },
    clearTimeout: (handle) => { timers.delete(handle as number); },
    now: () => now,
    async advance(ms) {
      const until = now + ms;
      await flush();
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await flush();
      }
      now = until;
    },
    pending: () => [...timers.values()].map((timer) => timer.at - now),
  };
  return clock;
}

const plugin = (over: Partial<PluginView> = {}): PluginView => ({
  id: "notes", label: "Notes", description: "Keeps notes.", version: "1.0.0", source: "local", enabled: true, state: "active",
  grants: [{ grant: "bot-tools", words: "adds tools to bots" }], unstable: false, ports: [], provides: [], ...over,
});

/** Claude Code as its manifest describes it: a harness whose words name variables, an image and paths. */
const harness = plugin({
  id: "claude-code", label: "Claude Code", source: "bundled", description: "The Claude Code harness: bots run Anthropic's agent in their VMs.",
  grants: [{ grant: "harness", words: "runs bots on claude-code-tmux in VMs from image household-agent-claude-code-tmux; their keys go to: api.anthropic.com; it sets in them: CLAUDE_CODE_DISABLE_CRON, HOUSEHOLD_MODEL; it keeps in them: instructions in ~/work/CLAUDE.md" }],
  grantNames: { harnesses: [{ name: "claude-code-tmux", image: "household-agent-claude-code-tmux", wire: ["api.anthropic.com", "mcp-proxy.anthropic.com"], accountConnectors: { setting: "claudeAiConnectors", hosts: ["mcp-proxy.anthropic.com"] }, envNames: ["CLAUDE_CODE_DISABLE_CRON", "HOUSEHOLD_MODEL"], files: ["instructions in ~/work/CLAUDE.md"] }] },
  provides: ["harness claude-code-tmux"],
});
const signin = plugin({
  id: "claude-signin", label: "Claude sign-in", source: "bundled", description: "Household's own Claude sign-ins.",
  grants: [{ grant: "credential-source", words: "provides secret values for bots' requests to: api.anthropic.com; boots sign-in VMs of household-agent-claude-code-tmux that reach: claude.ai" }],
  grantNames: { sourceHosts: ["api.anthropic.com"], utilities: [{ image: "household-agent-claude-code-tmux", hosts: ["claude.ai"] }] },
});
const messenger = plugin({ id: "telegram", label: "Telegram", source: "bundled", description: "Talk to your bots in Telegram.", grants: [{ grant: "messenger", words: "connects a messenger" }, { grant: "outbound", words: "connects from this computer to: api.telegram.org" }], grantNames: { outbound: ["api.telegram.org"] }, provides: ["kind telegram-private", "platform telegram"] });

test("the card grid: each plugin a card with its mark, its name linking to its page, its description, where it comes from, its switch", () => {
  const html = renderToStaticMarkup(<PluginGrid plugins={[harness, signin, plugin()]} onToggle={() => {}} />);
  expect(html.match(/class="plugin-card"/g)).toHaveLength(3);
  expect(html).toContain('<a href="/settings/plugins/claude-code" class="plugin-card-name ellipsis">Claude Code</a>');
  expect(html).toContain('class="plugin-card-description clamp-two"');
  expect(html).toContain("The Claude Code harness: bots run Anthropic&#x27;s agent in their VMs.");
  expect(html).toContain('<span class="tag">Built in</span>');
  expect(html).toContain('<span class="tag">Local</span>');
  expect(html).toContain('aria-label="Search plugins"');
  expect(html).toContain('<option value="harness">Harnesses</option>');
  expect(html).toContain('<option value="sign-in">Sign-ins</option>');
  expect(html).toContain('<option value="tools">Bot tools</option>');
  expect(html).not.toContain('<option value="messenger">'); // only the kinds there are
  expect(html.match(/role="switch" aria-checked="true"/g)).toHaveLength(3);
  // No wall of technical words on a card: no variables, image or paths, no "It may".
  for (const word of ["CLAUDE_CODE_DISABLE_CRON", "household-agent-claude-code-tmux", "~/work", "It may"]) expect(html).not.toContain(word);
  // A plugin on and working says nothing more than its switch.
  expect(html).not.toContain("plugin-status");
});

test("search filters by name or description, every word; the kind filter by what a plugin mainly is", () => {
  const all = [harness, signin, messenger, plugin()];
  expect(filterPlugins(all, "", "").map((each) => each.id)).toEqual(["claude-code", "claude-signin", "telegram", "notes"]);
  expect(filterPlugins(all, "claude", "").map((each) => each.id)).toEqual(["claude-code", "claude-signin"]);
  expect(filterPlugins(all, "  KEEPS ", "").map((each) => each.id)).toEqual(["notes"]); // the description, any case
  expect(filterPlugins(all, "claude sign-ins", "").map((each) => each.id)).toEqual(["claude-signin"]);
  expect(filterPlugins(all, "", "messenger").map((each) => each.id)).toEqual(["telegram"]);
  expect(filterPlugins(all, "claude", "harness").map((each) => each.id)).toEqual(["claude-code"]);
  expect(filterPlugins(all, "api.anthropic.com", "")).toEqual([]); // what it can do is not searched
  expect(all.map(pluginKind)).toEqual(["harness", "sign-in", "messenger", "tools"]);
  const html = renderToStaticMarkup(<PluginGrid plugins={all} onToggle={() => {}} query="claude" kind="sign-in" />);
  expect(html.match(/class="plugin-card"/g)).toHaveLength(1);
  expect(html).toContain("Claude sign-in");
  expect(html).toContain('value="claude"');
  expect(renderToStaticMarkup(<PluginGrid plugins={all} onToggle={() => {}} query="nothing like it" />)).toContain("No plugin matches.");
});

test("a card's status: a coloured dot and a word for degraded, failed, needs restart and turning off; the turning-off one says why", () => {
  const card = (over: Partial<PluginView>) => renderToStaticMarkup(<PluginCard plugin={plugin(over)} onToggle={() => {}} />);
  const degraded = card({ state: "degraded", reason: "python3 was not found" });
  expect(degraded).toContain('<span class="dot busy"></span><span class="ellipsis">Degraded</span>');
  expect(degraded).toContain('title="python3 was not found"');
  const failed = card({ source: "bundled", state: "failed", reason: "Household stopped twice while starting it (during describe)", breaker: true });
  expect(failed).toContain('<span class="dot danger"></span><span class="ellipsis">Failed</span>');
  expect(failed).toContain('<span class="tag">Built in</span>');
  expect(failed).toContain('aria-checked="true"'); // still on in household.yaml: the switch turns it off
  expect(failed).toContain(">Try again</button>");
  const off = card({ state: "failed", enabled: false, reason: "code missing" });
  expect(off).toContain('aria-checked="false"');
  expect(off).not.toContain("Try again");
  expect(card({ state: "failed", reason: RESTART_WORDS })).toContain('<span class="dot wait"></span><span class="ellipsis">Needs restart</span>');
  const turning = card({ state: "disabling", enabled: false, reason: "turning off: a sign-in renewal is finishing (42 s)", finishing: true });
  expect(turning).toContain('<span class="dot busy"></span><span class="ellipsis">Turning off: a sign-in renewal is finishing (42 s)</span>');
  expect(turning).toContain('aria-checked="false"');
  expect(card({ state: "disabled", enabled: true, startsIn: 40 })).toContain(">Turning on in 40 s<");
  expect(card({ state: "disabled", enabled: false })).not.toContain("plugin-status"); // simply off: its switch says so
});

test("a plugin's page says what it can do in plain lines; its variables, image and paths only under Technical details, folded", () => {
  expect(capabilityLines(harness)).toEqual([
    "Runs bots in VMs, as the claude-code-tmux harness",
    "Can reach: api.anthropic.com",
    "Can reach mcp-proxy.anthropic.com only for bots whose owner turns on the account's connectors (never a scout)",
  ]);
  expect(capabilityLines(signin)).toEqual(["Provides sign-in values for bots' requests to: api.anthropic.com", "Signs in from throwaway VMs that reach: claude.ai"]);
  expect(capabilityLines(messenger)).toEqual(["Connects a messenger", "Can reach: api.telegram.org"]);
  expect(capabilityLines(plugin())).toEqual(["Adds tools to bots"]);
  // A plugin whose names the daemon did not give: its words, as a sentence.
  expect(capabilityLines({ grants: [{ grant: "harness", words: "runs bots on acme-tmux in VMs; their keys go to: api.acme.example" }] })).toEqual(["Runs bots on acme-tmux in VMs; their keys go to: api.acme.example"]);
  expect(capabilityLines({ grants: [{ grant: "outbound", words: "connects from this computer to: feeds.acme.example" }] })).toEqual(["Connects from this computer to: feeds.acme.example"]);
  const html = renderToStaticMarkup(<PluginDetail plugin={harness} onToggle={() => {}} />);
  expect(html).toContain(">What it can do</h2>");
  expect(html).toContain("<li>Can reach: api.anthropic.com</li>");
  expect(html).toContain(">Version 1.0.0<");
  expect(html).toContain('<span class="id">claude-code</span>');
  expect(html).toContain('<span class="tag">Built in</span>');
  expect(html).toContain('aria-checked="true"');
  // Folded: a closed <details>, the raw words inside it only.
  const at = html.indexOf('<details class="fold">');
  const fold = html.slice(at, html.indexOf("</details>", at) + "</details>".length);
  const outside = html.slice(0, at) + html.slice(at + fold.length);
  expect(html).toContain('<details class="fold"><summary>');
  expect(html.match(/<details/g)).toHaveLength(1);
  for (const word of ["CLAUDE_CODE_DISABLE_CRON", "household-agent-claude-code-tmux", "~/work/CLAUDE.md", "claudeAiConnectors", "It may"]) expect(outside).not.toContain(word);
  expect(fold).toContain("Technical details");
  expect(html).not.toContain("<details open");
  for (const word of ["CLAUDE_CODE_DISABLE_CRON", "household-agent-claude-code-tmux", "~/work/CLAUDE.md", "claudeAiConnectors"]) {
    expect(fold).toContain(word);
    expect(html.indexOf(word)).toBeGreaterThan(html.indexOf('<details class="fold">'));
  }
  expect(fold).toContain("runs bots on claude-code-tmux in VMs from image"); // the words `house plugin ls` says, kept
});

test("a plugin's page shows its status and problems in full, its settings when it has some", () => {
  const failed = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "failed", reason: "Household stopped twice while starting it (during describe)", breaker: true })} onToggle={() => {}} />);
  expect(failed).toContain(">Failed</span>");
  expect(failed).toContain('<p class="error">Household stopped twice while starting it (during describe)</p>');
  expect(failed).toContain("Household stopped trying it after it failed repeatedly");
  expect(failed).toContain(">Try again</button>");
  const turning = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "disabling", enabled: false, reason: "turning off: a sign-in renewal is finishing (42 s)" })} onToggle={() => {}} />);
  expect(turning).toContain(">Turning off</span>");
  expect(turning).toContain("A sign-in renewal is finishing (42 s)");
  expect(renderToStaticMarkup(<PluginDetail plugin={plugin({ ports: [8123], unstable: true })} onToggle={() => {}} />)).toContain("8123");
  expect(renderToStaticMarkup(<PluginDetail plugin={plugin({ outbound: { dispatched: 12, refused: 1 } })} onToggle={() => {}} />)).toContain("Since Household started: 12 requests sent, 1 refused");
  expect(renderToStaticMarkup(<PluginDetail plugin={plugin({ hasSettings: true })} onToggle={() => {}} notify={() => {}} />)).toContain(">Settings</h2>");
  expect(renderToStaticMarkup(<PluginDetail plugin={plugin()} onToggle={() => {}} notify={() => {}} />)).not.toContain(">Settings</h2>");
});

test("the section says what plugins are, that a plugin runs as Household, and how to add one", () => {
  const html = renderToStaticMarkup(<PluginsSection notify={() => {}} />);
  expect(html).toContain("A plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself.");
  expect(html).toContain("Turn one on or off, or open it for its settings and what it can do.");
  expect(html).toContain("<code>house plugin add &lt;folder&gt;</code>");
  // QA m13: as wide as the sections above it on Settings, never the whole window.
  expect(html).toContain('<section class="section">');
  expect(html).not.toContain("section wide");
});

test("toggling asks first, naming the plugin by its id too; confirmed, it turns the plugin, says what was done and reads the plugins again, never waiting for that read", async () => {
  const calls: string[] = [];
  const act = (done: PluginToggleView) => ({
    toggle: async (id: string, on: boolean) => { calls.push(`toggle ${id} ${on}`); return done; },
    notify: (text: string, warning?: boolean) => { calls.push(`notify ${text}${warning ? " (warning)" : ""}`); },
    reload: async () => { calls.push("reload"); },
  });
  const on = toggleDialog(plugin({ enabled: false, state: "disabled" }), true, act({ plugin: plugin(), done: "turned on" }));
  expect([on.title, on.body, on.confirmLabel, on.danger]).toEqual(["Turn Notes (notes) on?", "A plugin runs as Household itself. Notes (notes) can:", "Turn on", false]);
  // What it can do, in the dialog itself: its plain lines.
  expect(renderToStaticMarkup(<>{on.children}</>)).toBe('<ul class="plugin-can dialog-list"><li>Adds tools to bots</li></ul>');
  expect(String(on.body)).not.toContain("lists here");
  const again = toggleDialog(plugin({ state: "failed" }), true, act({ plugin: plugin({ state: "failed" }), done: "turned on, but it failed" }));
  expect([again.title, again.body, again.confirmLabel]).toEqual(["Turn Notes (notes) on?", "Household tries it again. A plugin runs as Household itself. Notes (notes) can:", "Try again"]);
  await again.onConfirm();
  expect(calls).toEqual(["toggle notes true", "notify Notes: turned on, but it failed (warning)", "reload"]);
  calls.length = 0;
  // Many lines: the first five, the rest on its page.
  const many = plugin({ grants: ["a", "b", "c", "d", "e", "f", "g"].map((each) => ({ grant: `x-${each}`, words: `does ${each}` })) });
  const listed = renderToStaticMarkup(<>{toggleDialog(many, true, act({ plugin: many, done: "turned on" })).children}</>);
  expect(listed.match(/<li>Does /g)).toHaveLength(5);
  expect(listed).toContain('and 2 more on <a href="/settings/plugins/notes" class="text-link">its page</a>');
  // Turning off a sign-in whose renewal is finishing: said, and the page reads it again, which shows it turning off.
  const turning = plugin({ state: "disabling", enabled: false, reason: "turning off: a sign-in renewal is finishing (42 s)", finishing: true });
  const off = toggleDialog(plugin(), false, act({ plugin: turning, done: "turning off: a sign-in renewal is finishing (42 s)", applying: true }));
  expect([off.title, off.confirmLabel, off.danger, off.children]).toEqual(["Turn Notes (notes) off?", "Turn off", true, undefined]);
  expect(off.body).toBe("Notes (notes)'s code stops at once, but what it had under way finishes first. What it keeps (its data, its settings) stays, for when it is on again.");
  // QA m15: by what it is. A messenger's channels get nothing through; a sign-in's renewal finishes, then none.
  const telegram = plugin({ id: "telegram", label: "Telegram", grants: [{ grant: "messenger", words: "runs a messenger" }] });
  expect(toggleDialog(telegram, false, act({ plugin: telegram, done: "turned off" })).body).toBe("Telegram (telegram)'s code stops at once, but what it had under way finishes first. Meanwhile its channels get nothing through: the bots in them neither hear nor answer there. What it keeps (its data, its settings) stays, for when it is on again.");
  const signin = plugin({ id: "claude-signin", label: "Claude sign-in", grants: [{ grant: "credential-source", words: "provides credentials" }] });
  expect(toggleDialog(signin, false, act({ plugin: signin, done: "turned off" })).body).toBe("Claude sign-in (claude-signin)'s code stops at once, but what it had under way finishes first (a sign-in renewal: up to 3 minutes). Meanwhile its sign-ins are not renewed. What it keeps (its data, its settings) stays, for when it is on again.");
  await off.onConfirm();
  expect(calls).toEqual(["toggle notes false", "notify Notes: turning off: a sign-in renewal is finishing (42 s) (still applying)", "reload"]);
  expect(inTransit(turning)).toBe(true);
  expect(inTransit(plugin({ state: "failed", finishing: true }))).toBe(true);
  expect(inTransit(plugin())).toBe(false);
});

test("two local plugins of one label: their cards, switches and confirmations each name its own id", () => {
  const notes = (id: string, host: string) => plugin({ id, enabled: false, state: "disabled", grants: [{ grant: "outbound", words: `connects from this computer to: ${host}` }], grantNames: { outbound: [host] } });
  const alpha = notes("alpha", "one.example.org"), bravo = notes("bravo", "two.example.org");
  const html = renderToStaticMarkup(<PluginGrid plugins={[alpha, bravo]} onToggle={() => {}} />);
  expect(html).toContain('<span class="id plugin-card-id">alpha</span>');
  expect(html).toContain('<span class="id plugin-card-id">bravo</span>');
  expect(html).toContain('<span class="visually-hidden">Notes (alpha)</span>');
  expect(html).toContain('<span class="visually-hidden">Notes (bravo)</span>');
  const act = { toggle: async () => ({ plugin: alpha, done: "turned on" as const }), notify: () => {}, reload: async () => {} };
  const [a, b] = [toggleDialog(alpha, true, act), toggleDialog(bravo, true, act)];
  expect([a.title, b.title]).toEqual(["Turn Notes (alpha) on?", "Turn Notes (bravo) on?"]);
  expect(renderToStaticMarkup(<>{a.children}</>)).toContain("Can reach: one.example.org");
  expect(renderToStaticMarkup(<>{b.children}</>)).toContain("Can reach: two.example.org");
  // A built-in plugin whose label no other has: just its name on the card (its switch still named by its id).
  const solo = renderToStaticMarkup(<PluginGrid plugins={[harness, alpha]} onToggle={() => {}} />);
  expect(solo).not.toContain('plugin-card-id">claude-code<');
  expect(solo).toContain('<span class="visually-hidden">Claude Code (claude-code)</span>');
  // A built-in one whose label a local one copies: both show their ids.
  const copy = plugin({ id: "mine", label: "Claude Code" });
  const clash = renderToStaticMarkup(<PluginGrid plugins={[harness, copy]} onToggle={() => {}} />);
  expect(clash).toContain('plugin-card-id">claude-code<');
  expect(clash).toContain('plugin-card-id">mine<');
});

test("the detail switch is named for its plugin whatever its state; aria-checked says on or off", () => {
  const on = renderToStaticMarkup(<PluginDetail plugin={plugin()} onToggle={() => {}} />);
  const off = renderToStaticMarkup(<PluginDetail plugin={plugin({ enabled: false, state: "disabled" })} onToggle={() => {}} />);
  for (const [html, checked, word] of [[on, "true", "On"], [off, "false", "Off"]] as const) {
    expect(html).toContain(`<span class="visually-hidden">Notes (notes)</span><button type="button" role="switch" aria-checked="${checked}"`);
    expect(html).toContain(`<span class="switch-state" aria-hidden="true">${word}</span>`);
  }
});

test("a kind chosen that no plugin is any more is let go: no hidden filter hiding every card", () => {
  const inbox = plugin({ id: "feeds", label: "Feeds", grants: [{ grant: "inbox-source", words: "reads sources for inboxes" }] });
  const both = renderToStaticMarkup(<PluginGrid plugins={[inbox, plugin()]} onToggle={() => {}} kind="inbox" />);
  expect(both.match(/class="plugin-card"/g)).toHaveLength(1);
  // The inbox plugin gone: one kind left, no selector, every card shown.
  const one = renderToStaticMarkup(<PluginGrid plugins={[plugin()]} onToggle={() => {}} kind="inbox" />);
  expect(one).not.toContain("No plugin matches.");
  expect(one.match(/class="plugin-card"/g)).toHaveLength(1);
  // Two kinds still, but not the chosen one: all of them, "All kinds" selected.
  const other = renderToStaticMarkup(<PluginGrid plugins={[harness, plugin()]} onToggle={() => {}} kind="inbox" />);
  expect(other.match(/class="plugin-card"/g)).toHaveLength(2);
  expect(other).toContain('<option value="" selected="">All kinds</option>');
});

test("a plugin's page for an id not listed: not installed, unless the local plugins can't be read now", () => {
  expect(renderToStaticMarkup(<MissingPlugin />)).toContain("No plugin of this id is installed.");
  const unknown = renderToStaticMarkup(<MissingPlugin unknownLocal="the plugin records could not be read" />);
  expect(unknown).toContain("Local plugins are unknown now: the plugin records could not be read.");
  expect(unknown).not.toContain("is installed.");
});

test("the paces are 3 s in transit, 10 s otherwise, 10 s then 30 s after failed reads, and a read is given up after 8 s", () => {
  expect([TURNING_OFF_REFRESH_MS, PLUGINS_EVERY_MS, READ_TIMEOUT_MS, [...FAILED_BACKOFF_MS]]).toEqual([3000, 10_000, 8000, [10_000, 30_000]]);
});

/** A window or document whose listeners a test calls. */
function target(visibilityState = "visible") {
  const listeners = new Map<string, () => void>();
  return {
    visibilityState,
    listeners,
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
    removeEventListener: (type: string, listener: () => void) => { if (listeners.get(type) === listener) listeners.delete(type); },
    fire: (type: string) => listeners.get(type)?.(),
  };
}

test("the plugins stay current: read at once, every 10 s while visible, every 3 s while one turns off, and at once on focus or when shown again", async () => {
  const clock = fakeClock();
  const win = target(), doc = target();
  let reads = 0, fast = false;
  const following = followPlugins(async () => { reads++; }, () => fast, { clock, window: win, document: doc });
  await flush();
  expect(reads).toBe(1);
  expect([...win.listeners.keys(), ...doc.listeners.keys()]).toEqual(["focus", "visibilitychange"]);
  await clock.advance(PLUGINS_EVERY_MS - 1);
  expect(reads).toBe(1);
  await clock.advance(1);
  expect(reads).toBe(2);
  // Turned on from the CLI meanwhile: back to the window, read at once.
  win.fire("focus");
  await flush();
  expect(reads).toBe(3);
  // One turning off: read every 3 s once the read says so.
  fast = true;
  await following.now();
  expect(reads).toBe(4);
  await clock.advance(TURNING_OFF_REFRESH_MS);
  expect(reads).toBe(5);
  fast = false;
  await clock.advance(TURNING_OFF_REFRESH_MS);
  expect(reads).toBe(6);
  await clock.advance(TURNING_OFF_REFRESH_MS);
  expect(reads).toBe(6); // done: every 10 s again
  // Hidden: nothing read; shown again: read at once.
  doc.visibilityState = "hidden";
  doc.fire("visibilitychange");
  await clock.advance(5 * PLUGINS_EVERY_MS);
  expect(reads).toBe(6);
  doc.visibilityState = "visible";
  doc.fire("visibilitychange");
  await flush();
  expect(reads).toBe(7);
  following.stop();
  expect(win.listeners.size + doc.listeners.size).toBe(0);
  await clock.advance(5 * PLUGINS_EVERY_MS);
  expect(reads).toBe(7);
  expect(clock.pending()).toEqual([]);
});

test("one read at a time: a read asked for while one is under way follows it, once", async () => {
  const clock = fakeClock();
  let reads = 0, release = () => {};
  const following = followPlugins(() => { reads++; return new Promise<void>((resolve) => { release = resolve; }); }, () => false, { clock, window: target(), document: target() });
  await flush();
  const first = following.now(), second = following.now();
  expect(reads).toBe(1);
  release();
  await flush();
  expect(reads).toBe(2);
  release();
  await Promise.all([first, second]);
  expect(reads).toBe(2);
  following.stop();
});

test("a stalled read never holds a confirmed switch: the dialog resolves at once, and the read is given up after 8 s for the one asked after it", async () => {
  const clock = fakeClock();
  const calls: string[] = [];
  let reads = 0;
  const signals: AbortSignal[] = [];
  // The second read stalls (the daemon never answers); every other answers at once.
  const read = (signal: AbortSignal) => { reads++; signals.push(signal); calls.push(`GET ${reads}`); return reads === 2 ? new Promise<void>(() => {}) : Promise.resolve(); };
  const following = followPlugins(read, () => false, { clock, window: target(), document: target() });
  await flush();
  await clock.advance(PLUGINS_EVERY_MS); // the second read starts, and stalls
  expect(reads).toBe(2);
  const off = toggleDialog(plugin(), false, {
    toggle: async (id, on) => { calls.push(`POST ${id} ${on}`); return { plugin: plugin({ state: "disabled", enabled: false }), done: "turned off" }; },
    notify: (text) => { calls.push(`notify ${text}`); },
    reload: following.now,
  });
  let confirmed = false;
  void off.onConfirm().then(() => { confirmed = true; });
  await flush();
  expect(confirmed).toBe(true);
  expect(calls).toEqual(["GET 1", "GET 2", "POST notes false", "notify Notes: turned off"]);
  // 8 s on, the stalled read is given up (its signal aborted) and the one asked for after it goes.
  await clock.advance(READ_TIMEOUT_MS - 1);
  expect(reads).toBe(2);
  await clock.advance(1);
  expect(signals[1]!.aborted).toBe(true);
  expect(reads).toBe(3);
  following.stop();
});

test("failed reads back off (10 s, then 30 s), never at the fast pace, until one answers", async () => {
  const clock = fakeClock();
  let reads = 0, failing = false;
  const following = followPlugins(async () => { reads++; if (failing) throw new Error("down"); }, () => true, { clock, window: target(), document: target() });
  await flush();
  expect(clock.pending()).toEqual([TURNING_OFF_REFRESH_MS]); // in transit, answering: fast
  failing = true;
  await clock.advance(TURNING_OFF_REFRESH_MS);
  expect(reads).toBe(2);
  expect(clock.pending()).toEqual([FAILED_BACKOFF_MS[0]]);
  await clock.advance(FAILED_BACKOFF_MS[0]);
  expect(reads).toBe(3);
  expect(clock.pending()).toEqual([FAILED_BACKOFF_MS[1]]);
  await clock.advance(FAILED_BACKOFF_MS[1]);
  expect(reads).toBe(4);
  expect(clock.pending()).toEqual([FAILED_BACKOFF_MS[1]]);
  failing = false;
  await clock.advance(FAILED_BACKOFF_MS[1]);
  expect(reads).toBe(5);
  expect(clock.pending()).toEqual([TURNING_OFF_REFRESH_MS]); // answering again: the fast pace back
  following.stop();
});

test("leaving the page aborts the read under way and reads nothing more, even when asked", async () => {
  const clock = fakeClock();
  let reads = 0;
  const signals: AbortSignal[] = [];
  const following = followPlugins((signal) => { reads++; signals.push(signal); return new Promise<void>(() => {}); }, () => false, { clock, window: target(), document: target() });
  await flush();
  following.stop();
  expect(signals[0]!.aborted).toBe(true);
  await following.now();
  await clock.advance(5 * PLUGINS_EVERY_MS);
  expect(reads).toBe(1);
  expect(clock.pending()).toEqual([]);
});

test("a plugin's page has its own path under Settings", () => {
  expect(routeOf(pluginPath("claude-signin"))).toEqual({ page: "plugin", id: "claude-signin" });
  expect(pluginPath("a b")).toBe("/settings/plugins/a%20b");
  expect(routeOf("/settings")).toEqual({ page: "settings" });
});

const pending = [
  { id: 1, house: "work", pet: "old", since: Date.UTC(2026, 11, 1), archive: "work/old-20261201T000000Z" },
  { id: 2, house: "work", pet: "older", since: Date.UTC(2026, 11, 2) },
];

test("a plugin's page lists the deleted bots' data it still keeps, and offers deleting it without the archive", () => {
  const html = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "failed", reason: "could not finish a deleted bot's data", pending, pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(html).toContain("It still keeps data of 2 deleted bots, archived and cleared when it is next on:");
  expect(html).toContain("work/old (since ");
  expect(html).toContain("to be archived, then cleared");
  expect(html).toContain("to be cleared (its files were deleted)");
  expect(html).toContain(">Delete without archive</button>");
  // Every one decided already: nothing more to offer.
  const decided = renderToStaticMarkup(<PluginDetail plugin={plugin({ pending: [{ ...pending[0]!, withoutArchive: { by: "admin", at: 1 } }], pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(decided).toContain("to be deleted without its archive, as you chose");
  expect(decided).not.toContain("Delete without archive");
  expect(renderToStaticMarkup(<PluginDetail plugin={plugin()} onToggle={() => {}} onFinish={() => {}} />)).not.toContain("deleted bot");
  // Simply off, nothing failed: listed, no way out offered (nothing needs one).
  const off = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "disabled", enabled: false, pending })} onToggle={() => {}} onFinish={() => {}} />);
  expect(off).toContain("archived and cleared when it is next on");
  expect(off).not.toContain("Delete without archive");
  // On and not working fully because finishing fails: said so, the way out offered.
  const degraded = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "degraded", reason: "could not finish a deleted bot's data", pending, pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(degraded).toContain("archived and cleared at each reload until it works");
  expect(degraded).toContain(">Delete without archive</button>");
});

test("a plugin that gives no way to clear a bot's data: off, it offers to forget the deletions (its data staying); on, it says to turn it off", () => {
  const one = [pending[1]!];
  const off = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "failed", pending: one, pendingFailing: true, pendingUnclearable: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(off).toContain(">Forget these deletions</button>");
  expect(off).toContain("forgetting these deletions leaves what it kept in its tables");
  expect(off).not.toContain("Delete without archive");
  const on = renderToStaticMarkup(<PluginDetail plugin={plugin({ state: "degraded", pending: one, pendingFailing: true, pendingUnclearable: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(on).toContain("turn it off to forget these deletions");
  expect(on).not.toContain("Forget these deletions</button>");
});

/** A fixture plugin's settings: each kind the manifest's subset has. */
const fields = settingFields({
  settings: {
    type: "object",
    properties: {
      greeting: { type: "string", title: "Greeting", description: "What it says first.", default: "hi", maxLength: 10 },
      tone: { type: "string", title: "Tone", enum: ["calm", "loud"], default: "calm" },
      level: { type: "integer", title: "Level", minimum: 1, maximum: 5 },
      verbose: { type: "boolean", title: "Verbose", description: "Says more.", default: false },
    },
    required: ["level"],
  },
});
const values = { greeting: "hi", tone: "calm", level: 2, verbose: false };
/** What household.yaml has written: the level only; the others are their defaults. */
const written = { level: 2 };
const start = { written, draft: settingsDraft(fields, written) };

test("the settings form is drawn from the schema: text, a choice, a whole number, a switch, each with its words; defaults as placeholders", () => {
  const html = renderToStaticMarkup(<PluginSettingsForm view={{ plugin: plugin(), fields, values, written }} onSaved={() => {}} notify={() => {}} />);
  expect(html).toContain(">Greeting</label>");
  expect(html).toContain('placeholder="hi" class="control" autoComplete="off" value=""'); // not written: empty, its default shown
  expect(html).toContain('">One of calm, loud.</p>'); // a choice's default is its empty option
  expect(html).toContain("What it says first. Text, at most 10 characters; hi if left empty.");
  expect(html).toContain("<select");
  expect(html).toContain('<option value="" selected="">Default (calm)</option>');
  expect(html).toContain('<option value="loud">loud</option>');
  expect(html).toContain('inputMode="numeric"');
  expect(html).toContain("A whole number from 1 to 5.");
  expect(html).toContain('value="2"');
  expect(html).toContain('role="switch" aria-checked="false"');
  expect(html).toContain("Says more.");
  expect(html).toContain(">Save settings</button>");
  const wrong = renderToStaticMarkup(<PluginSettingsForm view={{ plugin: plugin(), fields, values, written: { level: 9 }, problem: "Level must be at most 5" }} onSaved={() => {}} notify={() => {}} />);
  expect(wrong).toContain("Its settings need a fix before it can run: Level must be at most 5. Fix it below and save.");
  expect(wrong).not.toContain("default is shown");
  expect(wrong).toContain('value="9"'); // the wrong one as written, to fix
});

test("QA m10: the form's words for settings it can't run on: a missing required one is no setting household.yaml has; a description is a sentence of its own", () => {
  expect(settingsProblemWords("Mode is required")).toBe("Its settings need a fix before it can run: Mode is required. Fix it below and save.");
  expect(settingsProblemWords("it has no setting \"old\"")).toBe("household.yaml has a setting it does not take: it has no setting \"old\". Fix it below; a setting this version of the plugin doesn't have is dropped when you save.");
  const bare = settingFields({ settings: { type: "object", properties: { say: { type: "string", title: "Say", description: "Text the plugin would say", maxLength: 40 } } } });
  const html = renderToStaticMarkup(<SettingsFields fields={bare} draft={{ say: "" }} onChange={() => {}} />);
  expect(html).toContain("Text the plugin would say. Text, at most 40 characters.");
});

test("QA m10: a settings save reads the plugins again now and a moment later, so a plugin it brought up no longer shows Failed", async () => {
  let reads = 0;
  const later: (() => void)[] = [];
  afterSave(async () => { reads++; }, (run, ms) => { expect(ms).toBe(AFTER_SAVE_MS); later.push(run); });
  expect(reads).toBe(1);
  later.forEach((run) => run());
  expect(reads).toBe(2);
  // A read that fails is no unhandled error.
  afterSave(async () => { throw new Error("down"); }, (run) => run());
});

test("saving sends only what the owner changed, typed, to be merged: no default written that nobody chose, no change made meanwhile undone", () => {
  expect(start.draft).toEqual({ greeting: "", tone: "", level: "2", verbose: false });
  // Nothing changed: nothing sent (what is written stays, merged).
  expect(settingsFromDraft(fields, start.draft, start)).toEqual({ settings: {} });
  // A switch turned on, a choice made, a number typed: those, typed.
  expect(settingsFromDraft(fields, { ...start.draft, tone: "loud", level: " 4 ", verbose: true }, start)).toEqual({ settings: { tone: "loud", level: 4, verbose: true } });
  // One written and emptied goes back to its default (null); the written ones not changed are not sent.
  const all = { written: { greeting: "hey", verbose: false, level: 3 }, draft: settingsDraft(fields, { greeting: "hey", verbose: false, level: 3 }) };
  expect(settingsFromDraft(fields, { ...all.draft, greeting: "" }, all)).toEqual({ settings: { greeting: null } });
  // Checked as they will be: emptying the required one (written) is refused, though nothing else is sent.
  expect(settingsFromDraft(fields, { ...all.draft, level: "" }, all)).toEqual({ field: "level", error: "Level is required" });
  // A wrong one written and left alone is refused under its field, to fix.
  const wrong = { written: { level: 9 }, draft: settingsDraft(fields, { level: 9 }) };
  expect(settingsFromDraft(fields, { ...wrong.draft, verbose: true }, wrong)).toEqual({ field: "level", error: "Level must be at most 5" });
  // A name every object has is never read as a value.
  expect(settingsDraft(fields, Object.create({ greeting: "inherited" }) as Record<string, unknown>).greeting).toBe("");
});

test.each([
  [{ level: "9" }, "level", "Level must be at most 5"],
  [{ level: "9".repeat(30) }, "level", "Level must be at most 5"],
  [{ level: "three" }, "level", "Level must be a whole number"],
  [{ level: "" }, "level", "Level is required"],
  [{ greeting: "x".repeat(11) }, "greeting", "Greeting must be at most 10 characters"],
])("a bad value is refused under its field, in the field's own words: %j", (change, field, error) => {
  const read = settingsFromDraft(fields, { ...start.draft, ...change }, start);
  expect(read).toEqual({ field, error });
  const html = renderToStaticMarkup(<SettingsFields fields={fields} draft={start.draft} error={read as { field: string; error: string }} onChange={() => {}} />);
  expect(html).toContain(`<p id="${/id="([^"]+)-error"/.exec(html)![1]}-error" class="error">${error}</p>`);
  // Under the field it is about: the error follows that field's label.
  const label = fields.find((each) => each.name === field)!.label;
  expect(html.indexOf(error)).toBeGreaterThan(html.indexOf(`>${label}</label>`));
  const next = fields[fields.findIndex((each) => each.name === field) + 1];
  if (next) expect(html.indexOf(error)).toBeLessThan(html.indexOf(`>${next.label}<`));
});

test("saving says which names were dropped: ones this version of the plugin doesn't have", () => {
  expect(savedWords("Tuned", {})).toBe("Tuned: settings saved");
  expect(savedWords("Tuned", { dropped: ["fancy"] })).toBe("Tuned: settings saved; dropped fancy: this version of the plugin doesn't have it");
  expect(savedWords("Tuned", { dropped: ["a", "b"], applying: true })).toBe("Tuned: settings saved; dropped a, b: this version of the plugin doesn't have them (still applying)");
});

test("a connector plugin's connections of removed workspaces still to forget are listed, as house plugin pending lists them", () => {
  const rows = [{ kind: "ledger", house: "old-work", connection: "conn-1", since: Date.UTC(2026, 11, 1) }];
  const off = renderToStaticMarkup(<ConnectorForgets rows={rows} on={false} />);
  expect(off).toContain("It still has to forget a connection of removed workspaces, forgotten when it is next on:");
  expect(off).toContain("old-work: ledger connection conn-1 (workspace removed ");
  expect(renderToStaticMarkup(<ConnectorForgets rows={[...rows, { ...rows[0]!, connection: "conn-2" }]} on />)).toContain("2 connections of removed workspaces, tried again at each reload");
  expect(renderToStaticMarkup(<ConnectorForgets rows={[]} on />)).toBe("");
});

test("the plugins page says which python3 Household runs plugins' programs with, the words `house status` uses", async () => {
  const { PythonLine } = await import("./components/plugins");
  const { pythonLine } = await import("../src/core/plugin");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine("/usr/local/bin/python3")} />)).toContain("python3 for plugins&#x27; programs: /usr/local/bin/python3");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine(null)} />)).toContain("not found where Household runs");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine(undefined)} />)).toBe("");
});
