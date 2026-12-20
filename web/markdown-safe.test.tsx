import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownSafe } from "../src/core/markdown-safe";

// What markdownSafe (src/core/markdown-safe.ts) accepts, the chat renders with react-markdown in the owner's tab:
// it must render fast. Each shape that is slow for micromark, at the most of it markdownSafe accepts.
const render = (text: string) => renderToStaticMarkup(<Markdown remarkPlugins={[remarkGfm]} skipHtml>{text}</Markdown>);

/** The longest text of `unit` repeated (in regions of the most markdownSafe accepts, when `regions`) that it accepts. */
function largest(unit: string, regions: boolean): string {
  const most = (make: (count: number) => string, high: number) => {
    let low = 0;
    while (low < high) { const mid = Math.ceil((low + high) / 2); if (markdownSafe(make(mid))) low = mid; else high = mid - 1; }
    return make(low);
  };
  const one = most((count) => unit.repeat(count), Math.ceil(66_000 / unit.length));
  return regions && one ? most((count) => Array(count).fill(one).join("\n\n"), Math.ceil(66_000 / one.length)) : one;
}

const UNITS = [
  "a\n=\n", "a\n-\n", "a\n= \n", "a\r\n=\r\n", "a\n=\n\n", "a\n> b\n", "> a\nb\n", "> > a\nb\n", "> a\nb\n\n", "> a\n\n", "- a\n", "- a\n\n", "1. a\n", "-\n", "a  \n", "a\n", "a\n\n",
  "a_ ", "*a **a ", "*a_ ", "a]", "]\n", "](b)", "[a", "![", "[^a]", "`a ``", "~a ", "a <?", "a <![CDATA[", "<!-- ", "<div>\n", "<a href=x>", "<https://a.b> ",
  "|a|\n", "|a|\n|-|\n\n", "www.a ", "a@b.", "&amp;", "    a\n", "```\nx\n", "[a]: b\n", "a\\\n", "***\n", "  - a\n",
];

test("whatever markdownSafe accepts renders in under 150 ms", () => {
  render("warm **up**");
  for (const unit of UNITS) for (const regions of [false, true]) {
    const text = largest(unit, regions);
    expect(markdownSafe(text)).toBe(true);
    // The faster of two runs: a slow input is slow every time, a busy machine only now and then.
    const times = [0, 1].map(() => { const started = performance.now(); render(text); return performance.now() - started; });
    expect([JSON.stringify(unit), regions, Math.min(...times) < 150]).toEqual([JSON.stringify(unit), regions, true]);
  }
});

test("a nested list as deep as markdownSafe accepts renders, fast", () => {
  const nested = Array.from({ length: 16 }, (_, level) => `${"  ".repeat(level)}- a`).join("\n");
  expect(markdownSafe(nested)).toBe(true);
  const started = performance.now();
  expect(render(nested)).toContain("<li>");
  expect(performance.now() - started).toBeLessThan(150);
});
