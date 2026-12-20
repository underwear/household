import { expect, test } from "bun:test";
import { MAX_MARKDOWN, markdownSafe } from "../../src/core/markdown-safe";

test("Markdown up to 64 KB is worth parsing, whatever it holds; longer text is not", () => {
  expect(markdownSafe("")).toBe(true);
  expect(markdownSafe("x".repeat(MAX_MARKDOWN))).toBe(true);
  expect(markdownSafe("```py\n" + "snake_case_name = [a_b, c_d] * 2\n".repeat(1500) + "```")).toBe(true);
  expect(markdownSafe("x".repeat(MAX_MARKDOWN + 1))).toBe(false);
});
