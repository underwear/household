import { expect, test } from "bun:test";
import { cardText, html, QUOTE_MAX, RENDER_CAP, showsInFull, TOO_LONG_TO_REVIEW } from "../../src/core/card";
import { HouseholdError } from "../../src/core/errors";
import { telegramHtml } from "../../src/plugins/telegram/html";

test("a card reads block by block: bold title, the quoted words under their label, facts one per line, then a note", () => {
  expect(cardText({ title: "🐾 Pet wants to reach <code>x.com</code>", quote: { label: "Why", text: "to <read> & check" }, cut: false, facts: ["Resolves to: <code>1.2.3.4</code>", "For: 15 minutes"], note: "Allow or deny." }))
    .toBe("<b>🐾 Pet wants to reach x.com</b>\n\nWhy:\n<blockquote>to &lt;read&gt; &amp; check</blockquote>\n\nResolves to: <code>1.2.3.4</code>\nFor: 15 minutes\n\nAllow or deny.");
  expect(cardText({ title: "Send it as is?" })).toBe("<b>Send it as is?</b>"); // blocks it has not are left out
  expect(html(`"a" <b>`)).toBe("&quot;a&quot; &lt;b&gt;");
});

test("a notice's long quote is cut to fit; an approval's never is (D-50): shown whole, or refused when it would not show in full", () => {
  const last = "the last line, which the owner must see";
  // 9000 " escape to 54000 units: past QUOTE_MAX, under the render cap with the rest of the card.
  const long = `${'"'.repeat(9000)}\n${last}`;
  expect(html(long).length).toBeGreaterThan(QUOTE_MAX);
  const notice = cardText({ title: "Scout says", quote: { label: "Text", text: long }, cut: true });
  expect(notice).not.toContain(last);
  expect(notice).toContain("\n…</blockquote>");
  const approval = cardText({ title: "Scout wants to pass this", quote: { label: "Text", text: long }, cut: false });
  expect(approval).toContain(`${last}</blockquote>`);
  expect(showsInFull(approval)).toBe(true);
  // 16000 " escape to 96000 units: no approval shows that in full, so none is made.
  const tooLong = () => cardText({ title: "Scout wants to pass this", quote: { label: "Text", text: `${'"'.repeat(16000)}\n${last}` }, cut: false });
  expect(tooLong).toThrow(HouseholdError);
  expect(tooLong).toThrow(TOO_LONG_TO_REVIEW);
  expect(cardText({ title: "Scout says", quote: { label: "Text", text: `${'"'.repeat(16000)}\n${last}` }, cut: true }).length).toBeLessThan(RENDER_CAP);
});

test("a fact is one line, whatever its line breaks (\\v, \\f, U+0085, U+2028, U+2029 too); a block of lines is a fact per line", () => {
  const facts = ["File: <code>a\vb\fc\u0085d\u2028e\u2029f\r\ng</code>"];
  expect(cardText({ title: "T", facts })).toBe("<b>T</b>\n\nFile: <code>a b c d e f g</code>");
  expect(cardText({ title: "T", facts: ["Before:", "Header: <code>a</code>", "After:", "Header: <code>b</code>"] }))
    .toBe("<b>T</b>\n\nBefore:\nHeader: <code>a</code>\nAfter:\nHeader: <code>b</code>");
});

test("QA F1: a title's code span shows as its words in bold, so every messenger takes the card (Telegram refuses code inside bold)", () => {
  const text = cardText({ title: `Bot wants to change routine <code>${html("a<b")}</code> (revision 2) <pre>x</pre>`, facts: ["Name: <code>bus</code>"] });
  expect(text.split("\n")[0]).toBe("<b>Bot wants to change routine a&lt;b (revision 2) x</b>");
  expect(text).toContain("Name: <code>bus</code>"); // facts keep theirs
  expect(telegramHtml(text).entities.map((entity) => entity.type)).toEqual(["bold", "code"]);
  // The check is Telegram's own: the same title left as it was is refused.
  expect(() => telegramHtml(`<b>Bot wants to change routine <code>bus</code></b>`)).toThrow("code/pre cannot be nested in formatting");
});
