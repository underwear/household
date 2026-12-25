import { expect, test } from "bun:test";
import { approvalLine, approvalText, runApprovals } from "../../src/cli/approvals";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import type { ApprovalView } from "../../src/core/approval-records";

/** What steers a terminal: ESC with a CSI (cursor up, erase the line), an OSC 52 (write the clipboard) ended by BEL, the one-character CSI of C1, a carriage return, DEL. */
const STEERING = "\x1b[2A\x1b[2K\x1b]52;c;cm0gLXJm\x07\x9b31m\r\x7f";
const TERMINAL_CONTROLS = /[\x1b\x07\x9b\r\x7f]/;
const at = Date.parse("2026-12-20T08:41:00Z");

const view = (over: Partial<ApprovalView>): ApprovalView => ({
  id: "a1b2c3d4-0000-4000-8000-000000000001", provider: "connector:mail", providerLabel: "Email", operation: "messages.send", house: "work", agent: "sibling", agentTitle: "Sibling",
  account: "me@example.org", policy: "approval", blobs: [], fingerprint: "0123456789abcdef".repeat(4), state: "pending",
  createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 600_000).toISOString(),
  preview: { kind: "message", what: "an email", to: "Ann", text: "Hi", shown: [] }, ...over,
});

test("no control a terminal acts on reaches `house approvals show` or its list: a message's text, a quoted fact, a file's name and type each show it as its code, never a space", () => {
  const message = view({
    preview: { kind: "message", what: `an email${STEERING}`, to: `Ann${STEERING}`, address: `ann@example.org${STEERING}`, text: `Hello${STEERING}\nAnn`, shown: [] },
    blobs: [{ name: `report${STEERING}.pdf`, type: `application/pdf${STEERING}`, size: 3, sha256: "ab".repeat(32) }],
    detail: `late${STEERING}`,
  });
  const change = view({
    preview: { kind: "change", where: `the calendar${STEERING}`, action: `Create${STEERING}`, facts: [{ label: `Title${STEERING}`, value: `Dentist${STEERING}` }, { label: "Notes", value: `bring${STEERING}\nthe card`, quote: true }], shown: [] },
  });
  for (const shown of [message, change]) {
    const lines = approvalText(shown, at);
    for (const line of [...lines, approvalLine(shown, at)]) expect(line).not.toMatch(TERMINAL_CONTROLS);
  }
  const lines = approvalText(message, at);
  expect(lines).toContain("> Hello⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m");
  expect(lines).toContain("> ⟨U+007F⟩");
  const steered = "⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m⟨U+000D⟩⟨U+007F⟩";
  expect(lines).toContain(`file: report${steered}.pdf (application/pdf${steered}, 3 bytes, sha256 abababababababab…)`);
  // A draft's subject (a fact on one line): its ESC shown as its code, in the list and in full.
  const draft = view({ operation: "drafts.save", preview: { kind: "change", where: "the mailbox", action: "Save a draft (not sent)", facts: [{ label: "Subject", value: "QA \x1b[31mRED\x1b[0m subj" }], shown: [] } });
  expect(approvalText(draft, at)).toContain("Subject: QA ⟨U+001B⟩[31mRED⟨U+001B⟩[0m subj");
  expect(approvalText(change, at)).toContain("> bring⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m");
});

test("approve with no --fingerprint says the fingerprint is missing and how to get it, whatever the id; a short id is said to be short", async () => {
  // No daemon here: both are said before anything is asked of it.
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  for (const id of ["abc", "a1b2c3d4"]) {
    await expect(runApprovals(paths, "approvals", ["approve", id], {})).rejects.toThrow(`approving takes the fingerprint of what you were shown: \`house approvals show ${id}\` prints it; then \`house approvals approve ${id} --fingerprint <fingerprint>\``);
  }
  // An id typed with controls is shown with them as their codes.
  await expect(runApprovals(paths, "approvals", ["approve", "ab\x1b[2Kc"], {})).rejects.toThrow("house approvals show ab⟨U+001B⟩[2Kc");
  for (const verb of ["show", "deny"]) {
    await expect(runApprovals(paths, "approvals", [verb, "abc"], {})).rejects.toThrow("abc is too short for an approval's id: give at least 6 of its characters (the 8 `house approvals` lists will do)");
  }
  await expect(runApprovals(paths, "approvals", ["approve", "abc"], { fingerprint: "0123456789abcdef" })).rejects.toThrow("abc is too short for an approval's id");
});

test("`house approvals --all` lists why one ended when its record says (its connection disconnected); one waiting says when it expires", () => {
  const detail = "its Slack account was disconnected, so this Slack message was cancelled; nothing was sent.";
  expect(approvalLine(view({ state: "cancelled", detail }), at)).toEndWith(`  cancelled: ${detail}`);
  expect(approvalLine(view({ state: "cancelled" }), at)).toEndWith("  cancelled: nothing was done");
  expect(approvalLine(view({ detail: "late" }), at)).toEndWith("  expires in 10 min");
});
