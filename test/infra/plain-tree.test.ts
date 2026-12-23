import { expect, test } from "bun:test";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { copyOpen, copyPlainTree } from "../../src/infra/plain-tree";
import { printableLines } from "../../src/infra/event-log";
import { tempDir } from "../helpers";

test("a write that takes less than it is given: the rest is written after it, no hole left", () => {
  const dir = tempDir();
  const bytes = Buffer.from(Array.from({ length: 3_000_000 }, (_, at) => (at % 251) + 1));
  writeFileSync(join(dir, "in"), bytes);
  const fd = openSync(join(dir, "in"), "r");
  let calls = 0;
  try {
    copyOpen(fd, join(dir, "out"), ((out: number, buffer: Buffer, offset: number, length: number, position: number) => { calls++; return writeSync(out, buffer, offset, Math.min(length, 4096), position); }) as typeof writeSync);
  } finally {
    closeSync(fd);
  }
  expect(readFileSync(join(dir, "out")).equals(bytes)).toBe(true);
  expect(calls).toBeGreaterThan(3);
});

test("a folder of an archive's that cannot be read is said with its name shown escaped, never the raw OS error", () => {
  const from = tempDir();
  const odd = join(from, "x\u001b[2J");
  mkdirSync(odd);
  writeFileSync(join(odd, "f"), "x");
  chmodSync(odd, 0o000);
  try {
    expect(() => copyPlainTree(from, join(tempDir(), "to"))).toThrow(`"${odd.replace("\u001b", "\\u001b")}" cannot be read (EACCES)`);
  } finally {
    chmodSync(odd, 0o700);
  }
});

test("what the CLI prints keeps its lines and escapes every control in them", () => {
  expect(printableLines("would replace:\n  a\u001b[2Jb\n  c\u202e")).toBe("would replace:\n  a\\x1b[2Jb\n  c\\u{202e}");
});

test("a write that takes nothing at all is an error, never a loop without end", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "in"), "data");
  const fd = openSync(join(dir, "in"), "r");
  try {
    expect(() => copyOpen(fd, join(dir, "out"), (() => 0) as unknown as typeof writeSync)).toThrow("nothing could be written");
  } finally {
    closeSync(fd);
  }
});
