import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "oxc-parser";

/*
 * Users read "workspace", "bot" and "sideworker"; the code says house, pet and helper (AGENTS.md, cli/terminology.ts).
 * Every piece of prose in the source (a string or template literal with a space in it, or text in JSX) is what someone
 * reads: an owner in the CLI, the admin, a log or a card, or a bot in a tool's text. None may use the code's words.
 */

const root = join(import.meta.dir, "../..");
const INTERNAL = /\b(pets?|houses?|helpers?)\b/i;
/** A command a user would type that says the code's words (`house pet attach`): even quoted, it is what they read. */
const COMMAND = /\bhouse (pets?|helpers?|houses?)\b/i;
/** The code's word as a noun («the house owner»), never a command's name though a command's word follows it. */
const NOUN = /\b(the|a|an|your|this|that|their|its|each|every|any|one) (houses?|pets?|helpers?)\b/i;
/** Where a single word is what someone reads: a label, a title, a hint (JSX attributes and object keys of these names). */
const LABELS = new Set(["label", "title", "placeholder", "aria-label", "hint", "description", "confirmLabel", "cancelLabel", "busyLabel", "empty", "outcome", "note"]);

/** What is not prose in a literal: the CLI's own name before its commands, config paths, and quoted names of values. */
function prose(text: string): string {
  return text
    .replace(/`[^`]*`|"[^"]*"|'[^']*'/g, " ")
    .replace(/\bhouse (?=[a-z-]+\b)(?:status|doctor|kept|start|stop|images|bot|dashboard|migrate|export|owner|features|scout|routine|capability|onboard|update|key|workspace|channel|secret|volume|logs|import|reload|ls|help|timezone|skills|endpoint|connector|approvals|plugin|inbox|budget|chat|parked|service|--\S*)\b/g, " ")
    .replace(/\bhouse (?=<|--)/g, " ") // `house <command> --help`
    .replace(/\bhouse\s*$/g, " ") // "house" then a command put in after it
    .replace(/\bhouses(?:\.<?[\w-]*>?)+|\.pets\b|\bhouses\.\.\S*/g, " ");
}

/** SQL and the scripts run in a VM are code, not prose. */
const isCode = (text: string) => /\b(SELECT|INSERT|UPDATE|DELETE FROM|CREATE TABLE|CREATE INDEX|ALTER TABLE|WHERE)\b|^\s*\w+ = \?|^\s*import \w/.test(text);

/** Every literal and JSX text; `label`: it is a label's value (or JSX text), read even when it is one word. */
function literals(node: unknown, found: { text: string; at: number; label: boolean }[], label = false): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const each of node) literals(each, found, label); return; }
  const item = node as { type?: string; value?: unknown; start?: number; source?: unknown; name?: { name?: unknown }; key?: { name?: unknown; value?: unknown } };
  if (item.type === "ImportDeclaration" || item.type === "ExportAllDeclaration") return;
  if (item.type === "Literal" && typeof item.value === "string") found.push({ text: item.value, at: item.start ?? 0, label });
  if (item.type === "TemplateElement") found.push({ text: (item.value as { cooked?: string; raw: string }).cooked ?? (item.value as { raw: string }).raw, at: item.start ?? 0, label });
  if (item.type === "JSXText" && typeof item.value === "string") found.push({ text: item.value, at: item.start ?? 0, label: true });
  // A label's value: a JSX attribute or an object property of a label's name (only its value, not its key).
  const named = item.type === "JSXAttribute" ? item.name?.name : item.type === "Property" ? (item.key?.name ?? item.key?.value) : undefined;
  const labelled = typeof named === "string" && LABELS.has(named);
  for (const [key, value] of Object.entries(item)) if (key !== "parent") literals(value, found, labelled ? key === "value" : label && key !== "key");
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && entry.name !== "emoji-data.ts" ? [path] : [];
  });
}

test("no user-facing text says house, pet or helper", () => {
  const leaks: string[] = [];
  for (const file of [...sources(join(root, "src")), ...sources(join(root, "web"))]) {
    const text = readFileSync(file, "utf8");
    const { program } = parseSync(file, text, { sourceType: "module", lang: file.endsWith(".tsx") ? "tsx" : "ts" });
    const found: { text: string; at: number; label: boolean }[] = [];
    literals(program, found);
    for (const { text: literal, at, label } of found) {
      if (isCode(literal)) continue;
      if ((!/\s/.test(literal.trim()) && !label) ) continue;
      if (COMMAND.test(literal) || NOUN.test(literal) || INTERNAL.test(prose(literal))) leaks.push(`${relative(root, file)}:${text.slice(0, at).split("\n").length}: ${literal.trim().slice(0, 120)}`);
    }
  }
  expect(leaks).toEqual([]);
});
