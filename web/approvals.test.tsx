import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalsPage, EndedApproval, expiresIn, WaitingApproval } from "./components/approvals";
import { Shell } from "./components/shell";
import { approvalsPath, routeOf } from "./router";
import type { ApprovalView, MeView, WorkspaceView } from "./api";

const house = { name: "work", owners: [], pets: [], channels: [], allow: [], features: { scouts: true, preview: false, sideworkers: true, inboxes: false, httpChannels: false } } as unknown as WorkspaceView;
const LONG = Array.from({ length: 400 }, (_, at) => `line ${at} of a long email`).join("\n");
const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  id: "appr-1", provider: "connector:mail", providerLabel: "Email", operation: "messages.send", house: "work", agent: "sibling", agentTitle: "Sibling",
  account: "me@example.org", policy: "approval",
  preview: { kind: "message", what: "an email", to: "Ann <ann@example.org>‮moc.live", address: "ann@example.org", text: `<b>Hi</b> Ann\n${LONG}`, shown: [] },
  blobs: [{ name: "report.pdf", type: "application/pdf", size: 1234, sha256: "ab".repeat(32) }],
  fingerprint: "0123456789abcdef".repeat(4), state: "pending", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(), ...over,
});
const noop = () => {};

test("the Approvals page has its own path, of one workspace or every one", () => {
  expect(routeOf("/approvals")).toEqual({ page: "approvals" });
  expect(approvalsPath()).toBe("/approvals");
  expect(approvalsPath("my work")).toBe("/approvals?workspace=my%20work");
});

test("a waiting approval shows what its card shows, as text, in full: a bot's markup never markup, an invisible character as its code; its files; its two buttons", () => {
  const html = renderToStaticMarkup(<WaitingApproval view={view()} onDecided={noop} notify={noop} />);
  expect(html.replace(/<\/?span>/g, "")).toContain("Send an email to Ann &lt;ann@example.org&gt;⟨U+202E⟩moc.live?");
  expect(html).toContain("&lt;b&gt;Hi&lt;/b&gt; Ann");
  expect(html).not.toContain("<b>Hi</b>");
  expect(html).toContain("line 399 of a long email");
  expect(html).toContain("Address: ann@example.org");
  expect(html).toContain("File: report.pdf (application/pdf, 1234 bytes, sha256 abababababababab…)");
  expect(html).toContain("Fingerprint 0123456789abcdef");
  expect(html).toContain(">Send</button>");
  expect(html).toContain(">Don&#x27;t send</button>");
  expect(html).toContain("work · Sibling · Email · Expires in 9 min");
  // A change reads as one: Approve change / Don't change.
  const change = renderToStaticMarkup(<WaitingApproval view={view({ preview: { kind: "change", where: "the calendar", action: "Create an event", facts: [{ label: "Title", value: "Dentist" }], shown: [] } })} onDecided={noop} notify={noop} />);
  expect(change.replace(/<\/?span>/g, "")).toContain("Make this change in the calendar?");
  expect(change).toContain(">Approve change</button>");
});

test("a waiting approval whose card was not delivered in the chat says so apart from its decision, keeps its two buttons, and offers to resend its card when it can (#165)", () => {
  const failed = renderToStaticMarkup(<WaitingApproval view={view({ card: { state: "failed", problem: "unreachable", detail: "sendMessage: unreachable", attempts: 2, resendable: true } })} onDecided={noop} notify={noop} />);
  expect(failed).toContain("Card not delivered: the messenger could not be reached. You can decide it here.");
  expect(failed).toContain("The messenger said: sendMessage: unreachable.");
  expect(failed).toContain(">Resend card</button>");
  expect(failed).toContain(">Send</button>");
  // In a messenger's wait: when a resend becomes possible, no button yet.
  const waiting = renderToStaticMarkup(<WaitingApproval view={view({ card: { state: "failed", problem: "rate-limited", attempts: 1, resendable: false, resendAt: new Date(Date.now() + 60_000).toISOString() } })} onDecided={noop} notify={noop} />);
  expect(waiting).toContain("Its card can be resent from");
  expect(waiting).not.toContain("Resend card");
  const none = renderToStaticMarkup(<WaitingApproval view={view({ card: { state: "none", attempts: 0, resendable: false } })} onDecided={noop} notify={noop} />);
  expect(none).toContain("Card not delivered: no card for it that can be answered is up in a chat. You can decide it here.");
  expect(none).toContain("Its card can&#x27;t be resent.");
  expect(none).not.toContain("Resend card");
  expect(renderToStaticMarkup(<WaitingApproval view={view()} onDecided={noop} notify={noop} />)).not.toContain("Card not delivered");
  // After a restart, a latest card never confirmed: it may be answered in the chat, never resent.
  const unconfirmed = renderToStaticMarkup(<WaitingApproval view={view({ card: { state: "unconfirmed", problem: "uncertain", attempts: 0, resendable: false } })} onDecided={noop} notify={noop} />);
  expect(unconfirmed).toContain("If you see the latest card, try it. If its buttons don&#x27;t work, decide in Approvals.");
  expect(unconfirmed).toContain("Its card can&#x27;t be resent.");
  expect(unconfirmed).not.toContain("Resend card");
});

test("what steers a terminal shows as its code, in a quote and on one line alike: a message's text, a quoted fact, a file's name and type, a draft's subject", () => {
  const steering = "\x1b[2A\x1b]52;c;cm0gLXJm\x07\x9b31m";
  const html = renderToStaticMarkup(<WaitingApproval view={view({
    preview: { kind: "message", what: "an email", to: "Ann", address: "ann@example.org", text: `Hi${steering}`, shown: [] },
    blobs: [{ name: `report${steering}.pdf`, type: `application/pdf${steering}`, size: 3, sha256: "ab".repeat(32) }],
  })} onDecided={noop} notify={noop} />);
  expect(html).toContain("Hi⟨U+001B⟩[2A⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m");
  const steered = "⟨U+001B⟩[2A⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m";
  expect(html).toContain(`File: report${steered}.pdf (application/pdf${steered}, 3 bytes, sha256 abababababababab…)`);
  const draft = renderToStaticMarkup(<WaitingApproval view={view({ operation: "drafts.save", preview: { kind: "change", where: "the mailbox", action: "Save a draft (not sent)", facts: [{ label: "Subject", value: "QA \x1b[31mRED\x1b[0m subj" }], shown: [] } })} onDecided={noop} notify={noop} />);
  expect(draft).toContain("Subject: QA ⟨U+001B⟩[31mRED⟨U+001B⟩[0m subj");
  expect(draft).not.toMatch(/[\x1b]/);
  const change = renderToStaticMarkup(<WaitingApproval view={view({ preview: { kind: "change", where: "the calendar", action: "Create an event", facts: [{ label: "Notes", value: `bring${steering}`, quote: true }], shown: [] } })} onDecided={noop} notify={noop} />);
  expect(change).toContain("bring⟨U+001B⟩[2A⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m");
  for (const shown of [html, change]) expect(shown).not.toMatch(/[\x1b\x07\x9b]/);
});

test("an ended approval says how it ended and who decided, with no buttons", () => {
  const html = renderToStaticMarkup(<EndedApproval view={view({ state: "unknown", decidedBy: { via: "admin" }, detail: "The change may have happened." })} />);
  expect(html).toContain("May have happened: check the account before asking again · decided here");
  expect(html).toContain("The change may have happened.");
  expect(html).not.toContain("<button");
  // Its reason on a line of its own: a sentence, its first letter capitalised (a card says it after «Not sent: »).
  const gone = renderToStaticMarkup(<EndedApproval view={view({ state: "cancelled", detail: "its Slack account was disconnected, so this Slack message was cancelled; nothing was sent." })} />);
  expect(gone).toContain(">Its Slack account was disconnected, so this Slack message was cancelled; nothing was sent.</p>");
});

test("the page: what waits, the last week's, every workspace's or one's; nothing waiting says so", () => {
  const html = renderToStaticMarkup(<ApprovalsPage houses={[house]} notify={noop} initial={{ waiting: [view()], recent: [view({ id: "appr-2", state: "done", policy: "auto", decidedBy: { via: "policy" } })] }} />);
  expect(html).toContain("Waiting for you");
  expect(html).toContain("Last week");
  expect(html).toContain("decided without asking (full access)");
  expect(html).toContain(`href="/approvals?workspace=work"`);
  const empty = renderToStaticMarkup(<ApprovalsPage houses={[house]} workspace="work" notify={noop} initial={{ waiting: [], recent: [] }} />);
  expect(empty).toContain("Nothing waits for your decision.");
});

test("its expiry in the owner's words", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");
  expect(expiresIn("2026-12-23T10:09:30Z", now)).toBe("Expires in 10 min");
  expect(expiresIn("2026-12-23T10:00:30Z", now)).toBe("Expires in less than 1 min");
  expect(expiresIn("2026-12-23T09:59:00Z", now)).toBe("Expired");
});

test("the navigation has Approvals with how many wait: Household's in all, a workspace's its own", () => {
  const me = { state: "running", version: "0" } as unknown as MeView;
  const shell = (workspace?: string) => renderToStaticMarkup(
    // On /approvals the app names no workspace; on a workspace's page it does.
    <Shell me={me} houses={[house]} house={workspace} path={workspace ? `/workspaces/${workspace}/bots` : "/approvals"} theme="light" onToggleTheme={noop} onSignOut={noop} onNewWorkspace={noop} approvalsWaiting={new Map([["work", 2], ["home", 1]])}>x</Shell>,
  );
  expect(shell()).toContain(`aria-label="3 waiting"`);
  expect(shell("work")).toContain(`aria-label="2 waiting"`);
  expect(shell("work")).toContain(`href="/approvals?workspace=work"`);
});

test("a waiting approval kept through a restart and not yet checked says so, with no buttons until it can be decided", () => {
  const html = renderToStaticMarkup(<WaitingApproval view={view({ checking: true })} onDecided={noop} notify={noop} />);
  expect(html).toContain("Checking after Household restarted: you can decide in a moment.");
  expect(html).not.toContain("<button");
});
