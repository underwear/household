import { expect, test } from "bun:test";
import { MAX_LENGTH, markdownSafe } from "../../src/core/markdown-safe";

/** `unit` repeated to about 64 KB. */
const flood = (unit: string, length = 64_000) => unit.repeat(Math.ceil(length / unit.length));

/** Every input either review stalled the parser with (seconds at 64 KB), and a few of their kin. */
export const STALLS: Record<string, string> = {
  "setext =": flood("a\n=\n"), "setext -": flood("a\n-\n"), "setext with a space": flood("a\n= \n"), "setext CRLF": flood("a\r\n=\r\n"),
  "setext in regions": flood("a\n=\n\n"),
  "lazy quote": flood("a\n> b\n"), "quote then lazy line": flood("> a\nb\n"), "nested lazy quote": flood("> > a\nb\n"), "quotes in regions": flood("> a\nb\n\n"),
  "list items in regions": flood("- a\n".repeat(100) + "\n"),
  "nested strong and emphasis": flood("*a **a ", 32_000) + "b" + flood(" a** a*", 32_000),
  "emphasis closers": flood("a_ "), "emphasis openers mismatched": flood("*a_ "), "link closers": flood("a]"), "bracket lines": flood("]\n"),
  "nested brackets": flood("[", 30_000) + "a" + flood("](b)", 20_000), "closers with destinations": flood("](b)"),
  "processing instructions": flood("a <?"), "CDATA": flood("a <![CDATA["),
  "deep list": `${"- ".repeat(6000)}x`, "deep quote": `${">".repeat(100_000)} x`,
  "deep indented list": Array.from({ length: 250 }, (_, level) => `${"  ".repeat(level)}- a`).join("\n"),
  "deep indented list, lone CR line ends": Array.from({ length: 40 }, (_, level) => `${"  ".repeat(level)}- a`).join("\r"),
  "deep quote, lone CR line ends": Array.from({ length: 40 }, (_, level) => `${"> ".repeat(level)}a`).join("\r"),
  "many paragraphs": flood("a\n\n"), "many tables": flood("|a|\n|-|\n\n"),
  "too long": "x".repeat(MAX_LENGTH + 1),
};

test("every stall input is refused", () => {
  for (const [name, input] of Object.entries(STALLS)) expect([name, markdownSafe(input)]).toEqual([name, false]);
});

test("ordinary Markdown is accepted, long code and lists included", () => {
  const reply = [
    "## Done", "", "I changed **three** files and ran `bun test`:", "", "1. `src/a.ts`: the parser", "2. `src/b.ts`: _its_ caller", "",
    "> Note: the [docs](https://example.com/docs) say so.", "", "| file | lines |", "|---|---|", "| a.ts | 12 |", "",
    "```ts", ...Array.from({ length: 300 }, (_, line) => `const x${line} = [a, b].map((v) => v * 2); // <T>`), "```",
  ].join("\n");
  expect(markdownSafe(reply)).toBe(true);
  expect(markdownSafe(reply.replaceAll("\n", "\r\n"))).toBe(true);
  expect(markdownSafe(Array.from({ length: 300 }, (_, item) => `- item ${item}`).join("\n"))).toBe(true);
  expect(markdownSafe(`${"> ".repeat(10)}deep enough`)).toBe(true);
  expect(markdownSafe("")).toBe(true);
});
