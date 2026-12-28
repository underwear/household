import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepLegacy } from "../../src/infra/legacy-sweep";
import type { LegacySweepSpec } from "../../src/core/credential-source";
import { tempDir } from "../helpers";

/** The Codex source's spec (its `LEGACY`), as data. */
const SPEC: LegacySweepSpec = {
  attempts: /^\.signin-[A-Za-z0-9]{6}$/, scratch: /^\.household-auth-refresh-[A-Za-z0-9]{6}$/,
  store: "auth.json", scratchStore: ["home", "auth.json"], keptPrefix: ".household-auth-kept-", max: 65_536,
};
const lock = <T>(_key: string, job: () => Promise<T>) => job();
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const CANONICAL = '{"auth_mode":"chatgpt","tokens":{"refresh_token":"refresh-canonical"}}\n';

/** A source folder with key `k`'s store, and a maker of the old refresher's scratch as a crash left it. */
function rig() {
  const root = join(tempDir(), "codex-auth");
  const key = join(root, "k");
  mkdirSync(key, { recursive: true });
  writeFileSync(join(key, "auth.json"), CANONICAL, { mode: 0o600 });
  const scratch = (suffix: string) => { const path = join(key, `.household-auth-refresh-${suffix}`); mkdirSync(join(path, "home"), { recursive: true }); return path; };
  return { root, key, scratch };
}
const sweep = async (root: string, extra: { removing?: (key: string) => string | undefined } = {}) => {
  const kept: string[] = [];
  await sweepLegacy(root, SPEC, { lock, kept: (key) => kept.push(key), ...extra });
  return kept;
};

test("H8: a leaf link goes as a link (never followed), an identical copy goes, Codex's own other files go with their scratch", async () => {
  const { root, key, scratch } = rig();
  const linked = scratch("Abc123");
  symlinkSync(join(key, "auth.json"), join(linked, "home", "auth.json"));
  const copy = scratch("Def456");
  writeFileSync(join(copy, "home", "auth.json"), CANONICAL);
  writeFileSync(join(copy, "home", "log.txt"), "codex's own log");
  expect(await sweep(root)).toEqual([]);
  expect([exists(linked), exists(copy), readFileSync(join(key, "auth.json"), "utf8")]).toEqual([false, false, CANONICAL]);
});

test("review H3 (GPT's repro, Opus m-3): a scratch whose `home` links to the key's folder never reaches the store through it: the link goes, the store stays", async () => {
  const { root, key } = rig();
  const scratch = join(key, ".household-auth-refresh-Ghi789");
  mkdirSync(scratch);
  symlinkSync(key, join(scratch, "home"));
  expect(await sweep(root)).toEqual([]);
  expect(readFileSync(join(key, "auth.json"), "utf8")).toBe(CANONICAL);
  expect(exists(scratch)).toBe(false);
});

test("review H3 (GPT's repro): copies are compared as bytes: two distinct bytes that decode alike are no proof, the copy is kept", async () => {
  const { root, key, scratch } = rig();
  writeFileSync(join(key, "auth.json"), Buffer.from([0xfe]));
  const left = scratch("Jkl012");
  writeFileSync(join(left, "home", "auth.json"), Buffer.from([0xff]));
  expect(await sweep(root)).toEqual(["k"]);
  expect(readdirSync(key).filter((name) => name.startsWith(".household-auth-kept-"))).toEqual([".household-auth-kept-Jkl012"]);
});

test("H8 (Opus m-4): a distinct store is kept once, renamed, said once: a later start says nothing more", async () => {
  const { root, key, scratch } = rig();
  const left = scratch("Mno345");
  writeFileSync(join(left, "home", "auth.json"), '{"rotated":true}\n');
  expect(await sweep(root)).toEqual(["k"]);
  expect(readFileSync(join(key, ".household-auth-kept-Mno345", "home", "auth.json"), "utf8")).toBe('{"rotated":true}\n');
  expect(readFileSync(join(key, "auth.json"), "utf8")).toBe(CANONICAL);
  expect(await sweep(root)).toEqual([]);
  expect(exists(join(key, ".household-auth-kept-Mno345"))).toBe(true);
});

test("H8: a key being removed is left to core's deletion; a linked source folder or key folder is never swept through; names are key names only", async () => {
  const { root, scratch } = rig();
  const left = scratch("Pqr678");
  await sweep(root, { removing: (key) => (key === "k" ? "being removed" : undefined) });
  expect(exists(left)).toBe(true);
  const elsewhere = rig();
  const target = elsewhere.scratch("Stu901");
  const linkedRoot = join(tempDir(), "codex-auth");
  symlinkSync(elsewhere.root, linkedRoot);
  await sweep(linkedRoot);
  expect(exists(target)).toBe(true);
  const outer = join(tempDir(), "codex-auth");
  mkdirSync(outer);
  symlinkSync(elsewhere.key, join(outer, "k"));
  await sweep(outer);
  expect(exists(target)).toBe(true);
  // A folder named past the key-name rule (63 characters) is no key's: untouched.
  const long = "a".repeat(40);
  mkdirSync(join(outer, long, ".household-auth-refresh-Vwx234", "home"), { recursive: true });
  await sweep(outer);
  expect(exists(join(outer, long, ".household-auth-refresh-Vwx234"))).toBe(true);
});

test("H8: attempts never promoted are removed whole (a link as a link); names that are not legacy ones are never touched", async () => {
  const root = join(tempDir(), "codex-auth");
  mkdirSync(join(root, ".signin-Abc123"), { recursive: true });
  writeFileSync(join(root, ".signin-Abc123", "auth.json"), "{}");
  const outside = tempDir();
  writeFileSync(join(outside, "keep"), "x");
  symlinkSync(outside, join(root, ".signin-Def456"));
  mkdirSync(join(root, ".signin-not-legacy-name"));
  await sweep(root);
  expect([exists(join(root, ".signin-Abc123")), exists(join(root, ".signin-Def456")), existsSync(join(outside, "keep")), exists(join(root, ".signin-not-legacy-name"))]).toEqual([false, false, true, true]);
});

test("H8: each key's sweep holds its store's lock", async () => {
  const { root, scratch } = rig();
  scratch("Yza567");
  const locked: string[] = [];
  await sweepLegacy(root, SPEC, { lock: async (key, job) => { locked.push(key); return job(); } });
  expect(locked).toEqual(["k"]);
});

test("round 3 high (GPT's repros): a copy that can't be read (mode 000) or is past the bound is never taken for an empty store's copy: kept", async () => {
  const { chmodSync } = await import("node:fs");
  for (const variant of ["unreadable", "oversized"] as const) {
    const { root, key, scratch } = rig();
    writeFileSync(join(key, "auth.json"), "");
    const left = scratch(variant === "unreadable" ? "Unr000" : "Big999");
    const copy = join(left, "home", "auth.json");
    writeFileSync(copy, variant === "unreadable" ? '{"rotated":"only copy"}\n' : `{"pad":"${"x".repeat(65_540)}"}\n`);
    if (variant === "unreadable") chmodSync(copy, 0o000);
    expect([variant, await sweep(root)]).toEqual([variant, ["k"]]);
    const kept = readdirSync(key).filter((name) => name.startsWith(".household-auth-kept-"));
    expect([variant, kept.length]).toEqual([variant, 1]);
    if (variant === "unreadable") chmodSync(join(key, kept[0]!, "home", "auth.json"), 0o600);
    expect(readFileSync(join(key, kept[0]!, "home", "auth.json"), "utf8").length > 10).toBe(true);
  }
});
