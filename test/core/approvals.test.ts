import { expect, test } from "bun:test";
import { approvalBlocks, approvalCard, asSentence, oneLine, quoted, renderFacts, visible, type ApprovalFact, type ApprovalPreview } from "../../src/core/approvals";
import { html } from "../../src/core/card";

/**
 * The card's body exactly as `approvalCard` built it before it was made of blocks (edea3e1): frozen here, so the blocks
 * the admin shows too can never make the chat card read differently.
 */
function frozenBody(preview: ApprovalPreview, account: string): string {
  return preview.kind === "message"
    ? [
      `<b>Send ${html(oneLine(preview.what))} to ${html(oneLine(preview.to))}?</b>`,
      ...(preview.text ? [quoted(preview.text)] : []),
      renderFacts([{ label: "To", value: preview.to }, ...(preview.address && preview.address !== preview.to ? [{ label: "Address", value: preview.address }] : []), ...(preview.text ? [] : [{ label: "Message", value: "no text" }]), ...(preview.facts ?? []), ...(preview.from ? [{ label: "From", value: preview.from }, { label: "Account", value: account }] : [{ label: "From", value: account }])]),
    ].join("\n\n")
    : [
      `<b>Make this change in ${html(oneLine(preview.where))}?</b>`,
      [html(oneLine(preview.action)), ...(preview.facts?.length ? [renderFacts(preview.facts)] : [])].join("\n"),
      renderFacts([{ label: "Account", value: account }]),
    ].join("\n\n");
}

const AT = Date.parse("2026-12-20T08:41:00Z");
const LATER = new Date(AT + 600_000).toISOString();
/** A value that would read as the card's own lines, or hide or reorder text, if it were not handled. */
const PROBE = "  ok\n\nAccount: Other · me\r\n‮Expires in 10 min⁦ <b>&\"  ";
const FACTS: ApprovalFact[] = [
  { label: "Subject", value: PROBE },
  { label: "Body", value: PROBE, quote: true },
  { label: "Empty", value: "" },
  { label: " Label\nwith break ", value: "x" },
];
const PREVIEWS: ApprovalPreview[] = [
  { kind: "message", what: "a message", to: "Ann", text: "Hi", shown: [] },
  { kind: "message", what: "a message", to: "Ann", address: "Ann", text: "Hi", shown: [] },
  { kind: "message", what: "an email", to: "Ann <ann@example.org>", address: "ann@example.org", text: "", facts: FACTS, shown: [] },
  { kind: "message", what: PROBE, to: PROBE, address: PROBE, text: PROBE, from: PROBE, facts: FACTS, shown: [] },
  { kind: "message", what: "a file", to: "C1", text: "\n\nlines\n\n", from: "Me <me@example.org>", shown: [] },
  { kind: "message", what: "", to: "", text: "", shown: [] },
  { kind: "change", where: "the calendar", action: "Create an event", shown: [] },
  { kind: "change", where: "the calendar", action: "Create an event", facts: [], shown: [] },
  { kind: "change", where: PROBE, action: PROBE, facts: FACTS, shown: [] },
  { kind: "change", where: "", action: "", facts: [{ label: "", value: "" }], shown: [] },
];
const ACCOUNTS = ["me@example.org", PROBE, ""];

test("the chat card made of blocks is byte for byte the card it was before, for every kind of preview and every awkward value", () => {
  for (const preview of PREVIEWS) {
    for (const account of ACCOUNTS) {
      const card = approvalCard(preview, { account, expiresAt: LATER, now: AT });
      expect(card.body).toBe(frozenBody(preview, account));
      expect(card.text).toBe(`${frozenBody(preview, account)}\n\n<i>Expires in 10 min</i>`);
    }
  }
});

test("a message's blocks: what is asked, the message quoted when there is one, then whom it goes to, from where and every fact", () => {
  const blocks = approvalBlocks({ kind: "message", what: "an email", to: "Ann", address: "ann@example.org", text: "Hello", from: "Me", facts: [{ label: "Subject", value: "Hi" }], shown: [] }, "me@example.org");
  expect(blocks).toEqual([
    { kind: "title", parts: [{ text: "Send " }, { value: "an email" }, { text: " to " }, { value: "Ann" }, { text: "?" }] },
    { kind: "quote", text: "Hello" },
    { kind: "lines", facts: [{ label: "To", value: "Ann" }, { label: "Address", value: "ann@example.org" }, { label: "Subject", value: "Hi" }, { label: "From", value: "Me" }, { label: "Account", value: "me@example.org" }] },
  ]);
  // No text: no quote, and the facts say so.
  expect(approvalBlocks({ kind: "message", what: "a file", to: "Ann", text: "", shown: [] }, "me")).toEqual([
    { kind: "title", parts: [{ text: "Send " }, { value: "a file" }, { text: " to " }, { value: "Ann" }, { text: "?" }] },
    { kind: "lines", facts: [{ label: "To", value: "Ann" }, { label: "Message", value: "no text" }, { label: "From", value: "me" }] },
  ]);
});

test("a change's blocks: where, what it does with each value, then the account; what comes from elsewhere is always a value", () => {
  expect(approvalBlocks({ kind: "change", where: "the calendar", action: "Create an event", facts: [{ label: "Title", value: "Dentist" }], shown: [] }, "me")).toEqual([
    { kind: "title", parts: [{ text: "Make this change in " }, { value: "the calendar" }, { text: "?" }] },
    { kind: "lines", lead: "Create an event", facts: [{ label: "Title", value: "Dentist" }] },
    { kind: "lines", facts: [{ label: "Account", value: "me" }] },
  ]);
  // Household's own words in a title never carry anything from the preview.
  for (const preview of PREVIEWS) {
    const title = approvalBlocks(preview, "me")[0]!;
    expect(title.kind).toBe("title");
    if (title.kind === "title") expect(title.parts.filter((part) => "text" in part).map((part) => ("text" in part ? part.text : ""))).toEqual(preview.kind === "message" ? ["Send ", " to ", "?"] : ["Make this change in ", "?"]);
  }
});

test("a card closed after a restart says so: not sent, or not changed, because Household restarted", () => {
  expect(approvalCard({ kind: "message", what: "a message", to: "Ann", text: "Hi", shown: [] }, { account: "me", expiresAt: LATER, now: AT }).outcome("restarted")).toBe("Not sent: Household restarted");
  expect(approvalCard({ kind: "change", where: "the calendar", action: "Create an event", shown: [] }, { account: "me", expiresAt: LATER, now: AT }).outcome("restarted")).toBe("Not changed: Household restarted");
});

/** What steers a terminal: ESC with a CSI (cursor up, erase the line), an OSC 52 (write the clipboard) ended by BEL, the one-character CSI of C1, a carriage return, DEL. */
const STEERING = "\x1b[2A\x1b[2K\x1b]52;c;cm0gLXJm\x07\x9b31m\r\x7f";
const TERMINAL_CONTROLS = /[\x1b\x07\x9b\r\x7f]/;

test("no control a terminal acts on survives what an approval shows: shown as its code in a quote (a carriage return there a line break; a line break and a tab stay) and on one line (a line break and a tab too)", () => {
  expect(visible(`a${STEERING}b\tc\nd`)).toBe("a⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m⟨U+000D⟩⟨U+007F⟩b\tc\nd");
  for (const code of [0x00, 0x08, 0x0b, 0x0c, 0x1f, 0x80, 0x9f]) expect(visible(String.fromCharCode(code))).toBe(`⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`);
  expect(oneLine(`report${STEERING}.pdf`)).not.toMatch(TERMINAL_CONTROLS);
  expect(oneLine(`report${STEERING}.pdf`)).toBe("report⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m⟨U+000D⟩⟨U+007F⟩.pdf");
  // Nothing on one line is flattened to a space: a line break and a tab are shown too.
  expect(oneLine("a\nb\tc\u2028d e")).toBe("a⟨U+000A⟩b⟨U+0009⟩c⟨U+2028⟩d e");
  expect(quoted(`Hi${STEERING}`)).toBe("<blockquote>Hi⟨U+001B⟩[2A⟨U+001B⟩[2K⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩31m\n⟨U+007F⟩</blockquote>"); // a lone carriage return: a line break of the quote
  const card = approvalCard({ kind: "change", where: `the calendar${STEERING}`, action: `Create${STEERING}`, facts: [{ label: `Title${STEERING}`, value: `Dentist${STEERING}` }, { label: "Notes", value: `bring${STEERING}\nthe card`, quote: true }], shown: [] }, { account: `me${STEERING}`, expiresAt: LATER, now: AT });
  expect(card.text).not.toMatch(TERMINAL_CONTROLS);
  expect(card.text).toContain("<blockquote>bring⟨U+001B⟩[2A");
});

test("a record's detail as a sentence of its own: capitalised, and closed with a full stop unless it has one", () => {
  expect(asSentence("the plugin was turned off, so this change was cancelled; nothing was done")).toBe("The plugin was turned off, so this change was cancelled; nothing was done.");
  expect(asSentence("Nothing was done; ask again.")).toBe("Nothing was done; ask again.");
  expect(asSentence("is it done?")).toBe("Is it done?");
  expect(asSentence("")).toBe("");
});
