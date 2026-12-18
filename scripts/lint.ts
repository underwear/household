#!/usr/bin/env bun
// `bun run lint`: oxlint and the repo rules, each against its per-file ratchet baseline.
//
//   bun scripts/lint.ts                          check (oxlint, then scripts/check-repo-rules.ts)
//   bun scripts/lint.ts --list                   also print every hit as file:line
//   bun scripts/lint.ts --write                  lock in improvements (rewrite both baselines)
//   bun scripts/lint.ts --write --allow-increase also accept higher counts (moved code; say why in the PR)
//   bun scripts/lint.ts --only=oxlint|rules …    one of the two checks, and only its baseline
//
// --write writes both baselines or neither: when one check cannot write (it failed, or a count went up without
// --allow-increase), the other's baseline stays as it was too.
//
// oxlint runs with .oxlintrc.json (only that file: nested configs are off) over src/, web/, scripts/ and test/, under
// Bun, so no Node is needed. Its project rules are in scripts/oxlint-plugin.mjs. Every diagnostic counts as a hit of
// its rule (`eslint/no-unused-vars`, `house/no-console`) in scripts/lint-baseline.json, with the semantics of
// scripts/ratchet.ts: a file may not go above its count, a file that isn't listed has 0, and a lower count fails
// until --write locks it in. A rule that no longer reports (turned off, renamed) reads as an improvement, so --write
// drops it from the baseline.
//
// An inline `oxlint-disable…` or `eslint-disable…` comment would take a hit out of the count, so each one is a hit of
// lint/inline-disable. oxlint would hide a plugin rule's report on the directive itself, which is why this script
// counts them: it asks oxlint for the files it lints and reads their comments with oxc-parser.
//
// A file oxlint cannot parse, a diagnostic without a rule, a broken config, an exit other than 0 (nothing found) or 1
// (diagnostics found), or output that isn't oxlint's JSON report stops the check with what oxlint said: none of these
// may be counted away.

import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { checkRules } from "./check-repo-rules";
import { checkRatchet, FS_OPS, runRatchet, writeAll, WriteFailure, type Hit, type Ratchet, type RatchetRun, type WriteOps } from "./ratchet";

export const LINT_BASELINE = "scripts/lint-baseline.json";
export const LINT_CONFIG = ".oxlintrc.json";
export const LINT_PATHS = ["src", "web", "scripts", "test"];
export const INLINE_DISABLE = "lint/inline-disable";
const COMMAND = "bun scripts/lint.ts";
const OXLINT = join(dirname(Bun.resolveSync("oxlint/package.json", import.meta.dir)), "bin", "oxlint");

const EXPLAIN_INLINE_DISABLE = "An inline disable comment hides a hit from the lint ratchet. Fix the code; if a rule is wrong for a whole file, turn it off for that file in .oxlintrc.json, where reviewers see it.";

export const LINT_RATCHET: Ratchet = {
  name: "Lint",
  baselineFile: LINT_BASELINE,
  command: COMMAND,
  ruleId: /^[\w-]+\/[\w/-]+$/,
  explain(rule) {
    if (rule === INLINE_DISABLE) return EXPLAIN_INLINE_DISABLE;
    if (rule.startsWith("house/")) return "a Household rule (scripts/oxlint-plugin.mjs); each hit says what to do instead.";
    const [scope, name] = rule.split("/", 2);
    return `see https://oxc.rs/docs/guide/usage/linter/rules/${scope === "react-hooks" ? "react" : scope}/${name}.html`;
  },
  seeAlso: "each hit says what to do",
};

/**
 * Runs the pinned oxlint under Bun in `root`, a real path; stdout goes to a file, since a pipe can cut long output
 * short. The config is named relative to `root`: given an absolute path through a symlink (macOS's /tmp), oxlint
 * matches the overrides' globs against the wrong directory and silently applies none of them.
 */
interface OxlintRun { code: number | null; signal?: string; stdout: string; stderr: string }

function oxlint(root: string, args: string[]): OxlintRun {
  const dir = mkdtempSync(join(tmpdir(), "household-lint-"));
  try {
    const out = join(dir, "stdout");
    const fd = openSync(out, "w");
    let result;
    try {
      result = Bun.spawnSync([process.execPath, OXLINT, "-c", LINT_CONFIG, "--disable-nested-config", ...args], { cwd: root, stdout: fd, stderr: "pipe" });
    } finally {
      closeSync(fd);
    }
    return { code: result.exitCode, signal: result.signalCode == null ? undefined : String(result.signalCode), stdout: readFileSync(out, "utf8"), stderr: result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The repository-relative, `/`-separated form of a path oxlint printed. */
function repoPath(root: string, file: string): string {
  return (isAbsolute(file) ? relative(root, file) : file).split(sep).join("/");
}

function failure(what: string, run: OxlintRun): Error {
  const end = run.signal ? `killed by ${run.signal}` : `exited with ${run.code}`;
  return new Error(`${what} (oxlint ${end}):\n${`${run.stdout}\n${run.stderr}`.trim()}`);
}

export interface Diagnostic { message: string; severity: "error" | "warning"; code?: string; help?: string; filename: string; line: number }

/** oxlint's JSON report, checked field by field; anything else throws. */
function parseReport(run: OxlintRun): Diagnostic[] {
  const bad = (what: string): never => {
    throw failure(`oxlint's report is not what this script reads (${what})`, run);
  };
  let data: unknown;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    throw failure("oxlint did not lint", run);
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const optionalString = (v: unknown) => v === undefined || typeof v === "string";
  if (!isObject(data) || !Array.isArray(data.diagnostics)) return bad("no diagnostics list");
  if (!Number.isInteger(data.number_of_files) || !Number.isInteger(data.number_of_rules)) return bad("no file or rule count");
  return data.diagnostics.map((d: unknown, i: number): Diagnostic => {
    if (!isObject(d) || typeof d.message !== "string" || typeof d.filename !== "string" || !d.filename || !optionalString(d.code) || !optionalString(d.help)) return bad(`diagnostic ${i}`);
    if (d.severity !== "error" && d.severity !== "warning") return bad(`diagnostic ${i}'s severity ${JSON.stringify(d.severity)}`);
    const labels = d.labels;
    if (!Array.isArray(labels) || !labels.every((l) => isObject(l) && isObject(l.span) && Number.isInteger(l.span.line) && (l.span.line as number) >= 1)) return bad(`diagnostic ${i}'s labels`);
    const line = (labels[0] as { span: { line: number } } | undefined)?.span.line ?? 1;
    return { message: d.message, severity: d.severity, code: d.code as string | undefined, help: d.help as string | undefined, filename: d.filename, line };
  });
}

/**
 * The diagnostics of a finished `oxlint --format json` run; a run that failed or a report out of shape throws.
 *
 * Policy: every rule in .oxlintrc.json is an error, because the ratchet counts all hits alike and a warning would
 * leave oxlint's exit at 0. A warning therefore means the config broke the policy, and stops the check. The run must
 * then end with exit 0 and no diagnostics, or exit 1 and at least one error; a run killed by a signal or any other exit
 * is oxlint failing, whatever it printed.
 */
export function oxlintDiagnostics(run: OxlintRun): Diagnostic[] {
  if (run.signal || run.code === null) throw failure("oxlint did not finish", run);
  const diagnostics = parseReport(run);
  const warning = diagnostics.find((d) => d.severity === "warning");
  if (warning) throw new Error(`${warning.code ?? "a rule"} reports as a warning (${warning.filename}): every rule in ${LINT_CONFIG} is an error, so turn it to "error" or "off"`);
  if (!(run.code === 0 ? diagnostics.length === 0 : run.code === 1 && diagnostics.length > 0)) throw failure("oxlint failed", run);
  return diagnostics;
}

/** oxlint's diagnostics as hits; anything that is not a rule's diagnostic throws. */
function diagnosticHits(root: string, paths: string[]): Hit[] {
  const diagnostics = oxlintDiagnostics(oxlint(root, ["--format", "json", ...paths]));
  const hits: Hit[] = [];
  const broken: string[] = [];
  for (const d of diagnostics) {
    const file = repoPath(root, d.filename);
    // `eslint(no-unused-vars)`, `house(no-console)`; a parse error or a crashed plugin rule has no such code.
    const code = /^([\w-]+)\(([\w/-]+)\)$/.exec(d.code ?? "");
    if (!code) {
      broken.push(`${file}:${d.line}: ${d.message}${d.code ? ` (${d.code})` : ""}`);
      continue;
    }
    hits.push({ rule: `${code[1]}/${code[2]}`, file, line: d.line, detail: d.help ? `${d.message} ${d.help}` : d.message });
  }
  if (broken.length) throw new Error(`oxlint could not check these files:\n${broken.join("\n")}`);
  return hits;
}

// What oxlint obeys: a line or block comment that starts with a disable directive, in its oxlint- or eslint- form
// (respectEslintDisableDirectives is on by default). Leading `*`s are skipped as well, so a `/** eslint-disable */`,
// which oxlint ignores, counts too: a superset is the safe side.
const DIRECTIVE = /^[\s*]*(?:eslint|oxlint)-disable(?:-line|-next-line)?(?![\w-])/;

/** Every inline disable directive in the files oxlint lints. */
function inlineDisableHits(root: string, paths: string[]): Hit[] {
  const run = oxlint(root, ["--debug=files", ...paths]);
  if (run.signal || run.code !== 0) throw failure("oxlint could not list its files", run);
  const hits: Hit[] = [];
  for (const listed of run.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const file = repoPath(root, listed);
    if (!existsSync(join(root, file))) throw failure(`oxlint listed ${JSON.stringify(listed)}, which is not a file`, run);
    const src = readFileSync(join(root, file), "utf8");
    // A file that doesn't parse has already stopped the check in diagnosticHits.
    for (const comment of parseSync(file, src).comments) {
      if (DIRECTIVE.test(comment.value)) hits.push({ rule: INLINE_DISABLE, file, line: src.slice(0, comment.start).split("\n").length, detail: comment.value.trim() });
    }
  }
  return hits;
}

/** Every lint hit in the repository at `root`. */
export function collectLintHits(root: string): Hit[] {
  if (!existsSync(join(root, LINT_CONFIG))) throw new Error(`${LINT_CONFIG} is missing`);
  const paths = LINT_PATHS.filter((p) => existsSync(join(root, p)));
  if (!paths.length) return [];
  const real = realpathSync(root);
  // oxlint lints in parallel, so its order varies from run to run.
  const key = (h: Hit) => [h.file, String(h.line).padStart(9, "0"), h.rule, h.detail].join("\0");
  return [...diagnosticHits(real, paths), ...inlineDisableHits(real, paths)].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** The oxlint ratchet alone. */
export function runOxlintCheck(args: string[], root: string): { code: number; output: string } {
  return runRatchet(LINT_RATCHET, args, root, collectLintHits);
}

const CHECKS = {
  oxlint: (args: string[], root: string) => checkRatchet(LINT_RATCHET, args, root, collectLintHits),
  rules: checkRules,
};
const USAGE = `Usage: ${COMMAND} [--only=oxlint|rules] [--list] [--write [--allow-increase]]\n`;

/**
 * `bun run lint`: the oxlint ratchet, then the repo rules (or the one --only names), with the same arguments. With
 * --write, both baselines are written or neither (`ops` lets tests make a write fail).
 */
export function runLint(args: string[], root: string, ops: WriteOps = FS_OPS): { code: number; output: string } {
  const rest = args.filter((a) => !a.startsWith("--only="));
  const chosen = args.filter((a) => a.startsWith("--only=")).map((a) => a.slice("--only=".length));
  const unknown = rest.filter((a) => !["--write", "--allow-increase", "--list"].includes(a));
  if (unknown.length) return { code: 2, output: `Unknown arguments: ${unknown.join(" ")}\n${USAGE}` };
  if (chosen.length > 1 || chosen.some((c) => !Object.hasOwn(CHECKS, c))) return { code: 2, output: `--only takes one of: ${Object.keys(CHECKS).join(", ")}\n${USAGE}` };
  const names = (chosen.length ? chosen : Object.keys(CHECKS)) as (keyof typeof CHECKS)[];
  const runs: RatchetRun[] = names.map((name) => CHECKS[name](rest, root));
  // Both baselines or neither: a check that could write waits for the others, and the writes go in together.
  const pending = runs.flatMap((r) => (r.pending ? [r.pending] : []));
  if (pending.length !== runs.length) {
    const outputs = runs.map((r) => (r.pending ? `${r.output}Baseline not written: the other check cannot write its own.\n` : r.output));
    return { code: Math.max(...runs.map((r) => r.code)), output: outputs.join("\n") };
  }
  try {
    writeAll(pending, ops);
  } catch (error) {
    if (!(error instanceof WriteFailure)) throw error;
    const outputs = runs.map((r) => r.output).filter(Boolean);
    return { code: 1, output: `${outputs.join("\n")}${outputs.length ? "\n" : ""}${error.describe("Lint")}` };
  }
  return { code: 0, output: runs.map((r) => `${r.output}${r.pending!.done}`).join("\n") };
}

if (import.meta.main) {
  const root = dirname(import.meta.dir);
  const { code, output } = runLint(process.argv.slice(2), root);
  (code === 0 ? process.stdout : process.stderr).write(output);
  process.exit(code);
}
