// The per-file ratchet that `check-repo-rules.ts` and `lint.ts` share: a baseline file holds, per rule, how many hits
// each file has. A file may never have more than its baseline (a file missing from it has 0). When a file has fewer,
// the check fails too and asks for --write, so the improvement is locked in and the count can only go down. --write
// refuses to raise a count unless --allow-increase says the code only moved.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

export interface Hit { rule: string; file: string; line: number; detail: string }
/** rule → file → count; only non-zero counts. */
export type Counts = Record<string, Record<string, number>>;

export interface Ratchet {
  /** Starts every line the check prints: "Repo rules", "Lint". */
  name: string;
  /** Relative to the repository root. */
  baselineFile: string;
  /** The command that runs this check; its messages add `--write`. */
  command: string;
  /** The rule ids, in report order, when they are a fixed set; a baseline naming any other id is invalid. */
  rules?: readonly string[];
  /** Without a fixed set: the shape a rule id must have. */
  ruleId?: RegExp;
  /** The text under a rule's heading when its counts went up: what the rule wants instead. */
  explain(rule: string): string;
  /** Said after "these files have more hits than their baseline". */
  seeAlso: string;
}

/** The rule ids to report on, in order: the fixed set, or every id that has a count, sorted. */
function ruleOrder(ratchet: Ratchet, ...counts: Counts[]): string[] {
  if (ratchet.rules) return [...ratchet.rules];
  return [...new Set(counts.flatMap((c) => Object.keys(c).filter((r) => Object.keys(c[r]!).length > 0)))].sort();
}

export function countHits(hits: Hit[], rules: readonly string[] = []): Counts {
  // Without a prototype, so a file or rule named like `__proto__` or `constructor` is just a key.
  const counts: Counts = Object.create(null);
  for (const r of rules) counts[r] = Object.create(null);
  for (const h of hits) {
    const files = (counts[h.rule] ??= Object.create(null) as Record<string, number>);
    files[h.file] = (files[h.file] ?? 0) + 1;
  }
  return counts;
}

/** Reads and validates the baseline; a missing file is an empty baseline. */
export function readBaseline(root: string, ratchet: Ratchet): Counts {
  const path = join(root, ratchet.baselineFile);
  const counts = countHits([], ratchet.rules);
  if (!existsSync(path)) return counts;
  const fail = (problem: string): never => {
    throw new Error(`${ratchet.baselineFile} is not a valid baseline: ${problem}. Fix it, or delete it and run \`${ratchet.command} --write --allow-increase\`.`);
  };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(data)) return fail("it is not a JSON object");
  const extra = Object.keys(data).filter((k) => k !== "//" && k !== "rules");
  if (extra.length) fail(`unknown key ${JSON.stringify(extra[0])}`);
  const rules = Object.hasOwn(data, "rules") ? data.rules : {};
  if (!isObject(rules)) return fail('"rules" is not an object');
  for (const [rule, files] of Object.entries(rules)) {
    const known = ratchet.rules ? ratchet.rules.includes(rule) : ratchet.ruleId?.test(rule) ?? true;
    if (!known) fail(`unknown rule ${JSON.stringify(rule)}`);
    if (!isObject(files)) return fail(`${rule} is not an object of file counts`);
    for (const [file, count] of Object.entries(files)) {
      if (!file || file.includes("\\") || file.startsWith("/") || posix.normalize(file) !== file || file === ".." || file.startsWith("../")) fail(`${rule}: ${JSON.stringify(file)} is not a relative repository path`);
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) fail(`${rule}: ${file} has ${JSON.stringify(count)}, not a count`);
      if ((count as number) > 0) (counts[rule] ??= Object.create(null) as Record<string, number>)[file] = count as number;
    }
  }
  return counts;
}

function baselineText(ratchet: Ratchet, counts: Counts): string {
  const rules = Object.fromEntries(ruleOrder(ratchet, counts).map((rule) => [rule, Object.fromEntries(Object.entries(counts[rule] ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))]));
  const data = { "//": `Per-file counts of known debt, written by \`${ratchet.command} --write\`. They may only go down; see CONTRIBUTING.md.`, rules };
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** A baseline to write: its absolute path and new text. */
export interface PendingWrite { path: string; text: string }

/** The file operations writeAll uses; tests make one fail. */
export interface WriteOps {
  writeFile(path: string, text: string): void;
  rename(from: string, to: string): void;
  readFile(path: string): string | undefined;
  remove(path: string): void;
}

export const FS_OPS: WriteOps = {
  writeFile: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { flag: "wx" });
  },
  rename: renameSync,
  readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
  remove: (path) => rmSync(path, { force: true }),
};

/** Why writeAll stopped, and what it left: whether every target has its old text again, and what it could not undo. */
export class WriteFailure extends Error {
  constructor(
    readonly error: unknown,
    /**
     * Targets that still have the new text, since the restore failed for them, and where their previous text is: a
     * restore file kept for the user, "none" when the target did not exist before, undefined when it could not be saved.
     */
    readonly unrestored: { path: string; previous?: string }[],
    /** Temporary files it could not remove. */
    readonly leftovers: string[],
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }

  get restored(): boolean {
    return this.unrestored.length === 0;
  }

  /** What to tell the user, starting with `name`: whether anything was written, and what to clean up by hand. */
  describe(name: string): string {
    const lines = this.restored
      ? [`${name}: wrote neither baseline: ${this.message}`]
      : [`${name}: the write failed (${this.message}) and could not be undone:`, ...this.unrestored.map(({ path, previous }) => `  ${path} still has the new text; ${
          previous === "none" ? "it did not exist before, so delete it" : previous ? `the previous text is in ${previous}: move it back over ${path}` : "its previous text could not be saved: check git for it"
        }.`)];
    for (const file of this.leftovers) lines.push(`${name}: warning: could not remove the temporary file ${file}; delete it.`);
    return `${lines.join("\n")}\n`;
  }
}

/**
 * Writes every file or none. Each new text goes to a temporary file next to its target first; then the temporary
 * files are renamed over the targets, in order. When a step fails, it first puts back every target already replaced
 * (its old text, or no file if there was none), each on its own, then removes the temporary files, each on its own,
 * and throws a WriteFailure that says which targets it could not restore and which temporary files are left. A restore
 * file whose rename failed holds the previous text and is kept; the failure names it.
 */
export function writeAll(writes: PendingWrite[], ops: WriteOps = FS_OPS): void {
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const staged = writes.map((w) => ({ ...w, temp: `${w.path}.${tag}.tmp`, before: ops.readFile(w.path) }));
  const done: typeof staged = [];
  try {
    for (const w of staged) ops.writeFile(w.temp, w.text);
    for (const w of staged) {
      ops.rename(w.temp, w.path);
      done.push(w);
    }
  } catch (error) {
    const unrestored: { path: string; previous?: string }[] = [];
    const temps = staged.filter((w) => !done.includes(w)).map((w) => w.temp);
    for (const w of done.reverse()) {
      const back = `${w.path}.${tag}.restore.tmp`;
      if (w.before === undefined) {
        try { ops.remove(w.path); } catch { unrestored.push({ path: w.path, previous: "none" }); }
        continue;
      }
      try {
        ops.writeFile(back, w.before);
      } catch {
        temps.push(back); // a partial restore file holds nothing to keep
        unrestored.push({ path: w.path });
        continue;
      }
      // Once written, the restore file is the only copy of the previous text until the rename succeeds: never removed.
      try { ops.rename(back, w.path); } catch { unrestored.push({ path: w.path, previous: back }); }
    }
    const leftovers = temps.filter((temp) => {
      try {
        ops.remove(temp);
        return false;
      } catch {
        return true;
      }
    });
    throw new WriteFailure(error, unrestored, leftovers);
  }
}

interface Change { rule: string; file: string; live: number; baseline: number }

export function compare(ratchet: Ratchet, baseline: Counts, live: Counts): { worse: Change[]; better: Change[] } {
  const worse: Change[] = [];
  const better: Change[] = [];
  for (const rule of ruleOrder(ratchet, baseline, live)) {
    const before = baseline[rule] ?? {};
    const now = live[rule] ?? {};
    for (const file of [...new Set([...Object.keys(before), ...Object.keys(now)])].sort()) {
      const change = { rule, file, live: now[file] ?? 0, baseline: before[file] ?? 0 };
      if (change.live > change.baseline) worse.push(change);
      else if (change.live < change.baseline) better.push(change);
    }
  }
  return { worse, better };
}

const total = (files: Record<string, number> | undefined) => Object.values(files ?? {}).reduce((a, b) => a + b, 0);

function totals(ratchet: Ratchet, counts: Counts): string {
  const rules = ruleOrder(ratchet, counts);
  return rules.length ? rules.map((r) => `${r} ${total(counts[r])}`).join(", ") : "no hits";
}

function describeWorse(ratchet: Ratchet, worse: Change[], hits: Hit[]): string[] {
  const out: string[] = [];
  for (const rule of [...new Set(worse.map((c) => c.rule))]) {
    const ruleHits = hits.filter((h) => h.rule === rule);
    out.push(`${rule}: ${ratchet.explain(rule)}`);
    for (const c of worse.filter((c) => c.rule === rule)) {
      out.push(`  ${c.file}: ${c.live} (baseline ${c.baseline})`);
      for (const h of ruleHits.filter((h) => h.file === c.file)) out.push(`    ${h.file}:${h.line}  ${h.detail}`);
    }
  }
  return out;
}

/**
 * A check as the command line runs it, up to the point of writing: its exit code and text, and with --write, when
 * nothing stops it, `pending`: the baseline to write (writeAll) and the text that says it was written. scripts/lint.ts
 * runs two ratchets and writes both baselines or neither.
 */
export interface RatchetRun { code: number; output: string; pending?: PendingWrite & { done: string } }

/** Runs the check as the command line does; returns the exit code and the text to print. */
export function runRatchet(ratchet: Ratchet, args: string[], root: string, collect: (root: string) => Hit[], ops: WriteOps = FS_OPS): { code: number; output: string } {
  const run = checkRatchet(ratchet, args, root, collect);
  if (!run.pending) return run;
  try {
    writeAll([run.pending], ops);
  } catch (error) {
    if (error instanceof WriteFailure) return { code: 1, output: `${run.output}${error.describe(ratchet.name)}` };
    throw error;
  }
  return { code: 0, output: `${run.output}${run.pending.done}` };
}

/** The check without writing anything; see RatchetRun. */
export function checkRatchet(ratchet: Ratchet, args: string[], root: string, collect: (root: string) => Hit[]): RatchetRun {
  const { name, command, baselineFile } = ratchet;
  const write = args.includes("--write");
  const allowIncrease = args.includes("--allow-increase");
  const unknown = args.filter((a) => !["--write", "--allow-increase", "--list"].includes(a));
  if (unknown.length) return { code: 2, output: `Unknown arguments: ${unknown.join(" ")}\nUsage: ${command} [--list] [--write [--allow-increase]]\n` };

  let hits: Hit[];
  let baseline: Counts;
  try {
    hits = collect(root);
    baseline = readBaseline(root, ratchet);
  } catch (error) {
    return { code: 1, output: `${name}: cannot check.\n${error instanceof Error ? error.message : String(error)}\n` };
  }
  const live = countHits(hits, ratchet.rules);
  const { worse, better } = compare(ratchet, baseline, live);
  const out: string[] = [];

  if (args.includes("--list")) {
    for (const rule of ruleOrder(ratchet, live)) {
      const ruleHits = hits.filter((h) => h.rule === rule);
      out.push(`${rule} (${ruleHits.length})`);
      for (const h of ruleHits) out.push(`  ${h.file}:${h.line}  ${h.detail}`);
    }
    out.push("");
  }

  if (write) {
    if (worse.length && !allowIncrease) {
      out.push(`${name}: not writing the baseline, these counts went up. Fix them; if you only moved existing code, rerun with --allow-increase and say so in the PR.`, ...describeWorse(ratchet, worse, hits));
      return { code: 1, output: `${out.join("\n")}\n` };
    }
    const done = [`${name}: wrote ${baselineFile} (${totals(ratchet, live)}).`];
    if (worse.length) done.push("Raised for:", ...worse.map((c) => `  ${c.rule}  ${c.file}: ${c.baseline} -> ${c.live}`));
    return {
      code: 0,
      output: out.length ? `${out.join("\n")}\n` : "",
      pending: { path: join(root, baselineFile), text: baselineText(ratchet, live), done: `${done.join("\n")}\n` },
    };
  }

  if (!worse.length && !better.length) {
    out.push(`${name}: OK (${totals(ratchet, live)}).`);
    return { code: 0, output: `${out.join("\n")}\n` };
  }
  if (worse.length) {
    out.push(`${name}: these files have more hits than their baseline (${ratchet.seeAlso}):`, ...describeWorse(ratchet, worse, hits));
  }
  if (better.length) {
    if (worse.length) out.push("");
    out.push(`${name}: these files improved. Lock it in with \`${command} --write\` and commit ${baselineFile}:`);
    for (const c of better) out.push(`  ${c.rule}  ${c.file}: ${c.live} (baseline ${c.baseline})`);
  }
  return { code: 1, output: `${out.join("\n")}\n` };
}
