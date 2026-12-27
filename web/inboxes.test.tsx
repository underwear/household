import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultInboxTitle, houseInboxSchema, inboxTarget, inboxUrlView, withoutCredentials } from "../src/core/house-inboxes";
import type { ChannelKindView, ChannelView, WorkspaceView, InboxView, BotView } from "./api";
import { SlackSetup, slackUrl } from "./components/slack-setup";
import { WorkspaceInboxesPage, BotInboxes, SOURCES, everyWords, inboxState, subscribedCount } from "./components/workspace-inboxes";

const pet = (name: string, title: string, emoji: string) => ({ name, title, emoji, display: `${emoji} ${title}` }) as BotView;
const WORKSPACE = {
  name: "work",
  pets: [pet("sibling", "Sibling", "🤖"), pet("chair", "Chair", "🪑")],
  channels: [
    { chat: "1", name: "DM", pets: ["sibling", "chair"] },
    { chat: "2", name: "Slack", pets: ["sibling"] },
  ],
} as unknown as WorkspaceView;
const status = { initialized: true, recent: [], nextCheck: 0, failures: 0, pendingCount: 0, running: false, applying: false };
/** An inbox as the API shows it: its credentials emptied, what it watches said apart. */
const view = (inbox: object, more: Partial<InboxView["status"]> = {}): InboxView => {
  const parsed = houseInboxSchema.parse({ title: "Mail", channel: "1", pets: [], intervalSeconds: 300, source: { kind: "rss", url: "https://example.com/feed" }, ...inbox });
  return { inbox: { ...parsed, source: withoutCredentials(parsed.source) }, target: inboxTarget(parsed.source) ?? null, urlHidden: "url" in parsed.source && inboxUrlView(parsed.source.url).hidden, credentials: {}, status: { ...status, ...more } };
};

test("an inbox's interval and state in words", () => {
  expect(everyWords(60)).toBe("every minute");
  expect(everyWords(300)).toBe("every 5 min");
  expect(everyWords(7200)).toBe("every 2 h");
  expect(everyWords(86400)).toBe("daily");
  expect(inboxState(view({ name: "a" }))).toEqual({ tone: "idle", label: "Watching" });
  expect(inboxState(view({ name: "a", enabled: false }, { error: "down", failures: 5 }))).toEqual({ tone: "off", label: "Paused" });
  expect(inboxState(view({ name: "a" }, { error: "down", failures: 1 }))).toEqual({ tone: "busy", label: "Retrying" });
  expect(inboxState(view({ name: "a" }, { error: "down", failures: 3 }))).toEqual({ tone: "danger", label: "Needs attention" });
  expect(inboxState(view({ name: "a" }, { initialized: false }))).toEqual({ tone: "busy", label: "First check soon" });
  // The Inboxes plugin off or not working: not checked, said so; its settings and events are kept.
  expect(inboxState(view({ name: "a" }, { off: "not checked: Inboxes is off; settings and events are kept" }))).toEqual({ tone: "off", label: "Not checked" });
});

test("a bot's Inboxes tab: a Receives and a Silent switch per inbox; a channel it is not in says how to join", () => {
  const items = [
    view({ name: "mail", title: "Work mail", pets: ["sibling"], quiet: ["sibling"], delivery: "silent" }),
    view({ name: "health", title: "Prod health", channel: "2", source: { kind: "health", url: "https://example.com/healthz?token=secret" } }),
    view({ name: "updates", title: "Bot updates", channel: "2", source: { kind: "telegram-bot", token: `777000:${"T".repeat(35)}` } }),
  ];
  const notify = () => {};
  const html = (name: "sibling" | "chair") => renderToStaticMarkup(<BotInboxes house={WORKSPACE} pet={WORKSPACE.pets.find((p) => p.name === name)!} inboxes={{ items, error: "", now: 0, refresh: async () => {} }} notify={notify} />);
  const sibling = html("sibling");
  expect(sibling.match(/role="switch" aria-checked="true"/g)).toHaveLength(2); // receives Work mail, silently
  expect(sibling).toContain("The only subscriber of a bots-only inbox.");
  expect(sibling).toContain("bots only, replies in DM");
  // The inbox itself is paused from here too; editing and removing are a link away, on its page.
  expect(sibling).toContain(">Pause</button>");
  expect(sibling).toContain('href="/workspaces/work/inboxes" class="text-link hint">Edit or remove</a>');
  // What each watches is in its line, as the API names it: its host, its path hidden (it may carry a credential).
  expect(sibling).toContain('<span class="mono">example.com/…</span>');
  expect(sibling).not.toContain("healthz");
  expect(sibling).not.toContain("secret");
  expect(sibling).toContain('<span class="mono">bot 777000</span>'); // a bot by its id, though its token never comes
  expect(sibling).not.toContain("TTTT");
  const chair = html("chair");
  expect(chair).toContain("Not in Slack");
  expect(chair).not.toContain('aria-checked="true"');
  expect(subscribedCount(items, "sibling")).toBe(1);
  expect(subscribedCount(undefined, "sibling")).toBe(0);
});

test("the workspace's Inboxes page renders in the design's parts while it loads", () => {
  const html = renderToStaticMarkup(<WorkspaceInboxesPage house={WORKSPACE} notify={() => {}} />);
  expect(html).toContain('<h1 class="h1" tabindex="-1">Inboxes</h1>');
  expect(html).toContain('<button class="btn primary">+ Add inbox</button>');
  expect(html).toContain("Loading…");
  expect(html).toContain('class="text-link"');
});

test("a Slack DM's edit form is one form, as every channel's: no folded settings, its DM read only with a way to it", () => {
  const spec = { kind: "slack-private", label: "Slack Bot DM", chat: { label: "Workspace:DM" } } as unknown as ChannelKindView;
  const channel = { kind: "slack-private", label: "Slack Bot DM", name: "Slack", ownName: "Slack", chat: "T01:D02", fields: { token: "", appToken: "" }, secrets: { token: { last4: "abcd", length: "32–63", fingerprint: "12345678" }, appToken: { last4: "wxyz", length: "64–127", fingerprint: "9abcdef0" } }, pets: ["sibling"], default: null, note: null } as unknown as ChannelView;
  const html = renderToStaticMarkup(<SlackSetup house={WORKSPACE} spec={spec} channel={channel} onClose={() => {}} back={() => {}} save={async () => {}} />);
  expect(html).toContain("Edit Slack · Slack Bot DM");
  expect(html).not.toContain("<details");
  expect(html).toContain('href="https://app.slack.com/client/T01/D02"');
  expect(html).toContain("Socket Mode app token");
  // Write-only tokens: both password fields, empty, and what is saved said apart.
  expect(html.match(/<input[^>]*type="password"[^>]*value=""/g)).toHaveLength(2);
  expect(html).toContain("Leave empty to keep the current one (…abcd · 32–63 characters · sha256 12345678).");
  expect(html).toContain("Leave empty to keep the current one (…wxyz · 64–127 characters · sha256 9abcdef0).");
  expect(slackUrl("T01:D02")).toBe("https://app.slack.com/client/T01/D02");
});

test("the form offers every kind of source, and an inbox it names itself is named by its kind and a number, never by what it watches", () => {
  for (const kind of ["imap", "pop3", "rss", "health", "json-watch", "grafana", "datadog", "telegram-bot", "http"] as const) {
    expect(SOURCES.some((source) => source.value === kind)).toBe(true);
    expect(defaultInboxTitle(kind)).toMatch(/^[A-Z][A-Za-z ]+ 1$/);
  }
  expect(defaultInboxTitle("rss", ["RSS feed 1"])).toBe("RSS feed 2");
});

test("an inbox whose source can't be read now is not checked, said so (P5.6 review M6)", () => {
  expect(inboxState(view({ name: "a" }, { unavailable: "not checked: no plugin on now reads notes sources; its settings and events are kept" }))).toEqual({ tone: "off", label: "Not checked" });
});
