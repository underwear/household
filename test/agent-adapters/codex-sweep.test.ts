import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepLegacy } from "../../src/agent-adapters/codex-app-server/sweep";
import { tempDir } from "../helpers";
import { storeText } from "./codex-store-fixture";

const lock = <T>(_name: string, job: () => Promise<T>) => job();
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** A source folder with key `k`'s store and the host refresher's scratch as a crash left it. */
function rig() {
  const root = join(tempDir(), "codex-auth");
  const key = join(root, "k");
  mkdirSync(key, { recursive: true });
  const canonical = storeText({ expiresAt: Date.now() + 3_600_000 });
  writeFileSync(join(key, "auth.json"), canonical, { mode: 0o600 });
  const scratch = (suffix: string) => { const path = join(key, `.household-auth-refresh-${suffix}`); mkdirSync(join(path, "home"), { recursive: true }); return path; };
  return { root, key, canonical, scratch };
}

test("H8: the old refresher's scratch: a link left in it goes (never followed), and so does a copy identical to the store", async () => {
  const { root, key, canonical, scratch } = rig();
  const linked = scratch("Abc123");
  symlinkSync(join(key, "auth.json"), join(linked, "home", "auth.json"));
  const copy = scratch("Def456");
  writeFileSync(join(copy, "home", "auth.json"), canonical);
  const logs: string[] = [];
  await sweepLegacy(root, { lock, log: (text) => logs.push(text) });
  expect([exists(linked), exists(copy), readFileSync(join(key, "auth.json"), "utf8") === canonical, logs]).toEqual([false, false, true, []]);
});

test("H8: a distinct store left in the scratch (a rotation a crash cut off) is kept where it is, said once, never adopted", async () => {
  const { root, key, canonical, scratch } = rig();
  const left = scratch("Ghi789");
  const rotated = storeText({ expiresAt: Date.now() + 9e8, refresh: "refresh-rotated" });
  writeFileSync(join(left, "home", "auth.json"), rotated, { mode: 0o600 });
  const logs: string[] = [];
  await sweepLegacy(root, { lock, log: (text) => logs.push(text) });
  expect(readFileSync(join(left, "home", "auth.json"), "utf8")).toBe(rotated);
  expect(readFileSync(join(key, "auth.json"), "utf8")).toBe(canonical);
  expect(logs).toEqual(["ChatGPT sign-in 'k': an older renewal left a copy of its sign-in in its folder; Household kept it"]);
});

test("H8: a key being removed is left to core's deletion; a linked source folder or key folder is never swept through", async () => {
  const { root, scratch } = rig();
  const left = scratch("Jkl012");
  await sweepLegacy(root, { lock, removing: (name) => (name === "k" ? "being removed" : undefined) });
  expect(exists(left)).toBe(true);
  // The source folder is a link: nothing is touched through it.
  const elsewhere = rig();
  const target = elsewhere.scratch("Mno345");
  const linkedRoot = join(tempDir(), "codex-auth");
  symlinkSync(elsewhere.root, linkedRoot);
  await sweepLegacy(linkedRoot, { lock });
  expect(exists(target)).toBe(true);
  // A key folder that is a link: the same.
  const outer = join(tempDir(), "codex-auth");
  mkdirSync(outer);
  symlinkSync(elsewhere.key, join(outer, "k"));
  await sweepLegacy(outer, { lock });
  expect(exists(target)).toBe(true);
});

test("H8: attempts a stop left go (a link as a link); names that are not legacy ones are never touched", async () => {
  const root = join(tempDir(), "codex-auth");
  mkdirSync(join(root, ".signin-Pqr678"), { recursive: true });
  writeFileSync(join(root, ".signin-Pqr678", "auth.json"), "{}");
  const outside = tempDir();
  writeFileSync(join(outside, "keep"), "x");
  symlinkSync(outside, join(root, ".signin-Stu901"));
  mkdirSync(join(root, ".signin-not-legacy-name"));
  await sweepLegacy(root, { lock });
  expect([exists(join(root, ".signin-Pqr678")), exists(join(root, ".signin-Stu901")), existsSync(join(outside, "keep")), exists(join(root, ".signin-not-legacy-name"))]).toEqual([false, false, true, true]);
});

test("H8: each key's sweep holds its store's lock", async () => {
  const { root, scratch } = rig();
  scratch("Vwx234");
  const locked: string[] = [];
  await sweepLegacy(root, { lock: async (name, job) => { locked.push(name); return job(); } });
  expect(locked).toEqual(["k"]);
});
