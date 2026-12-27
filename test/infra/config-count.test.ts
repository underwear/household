import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownChannelKinds } from "../../src/app/kinds";
import { bumpConfigCount, COUNT_HEADROOM, countFileOf, parseConfigCount, preflightConfigCount, preflightRecoveryCount, readConfigCount, readConfigCountAsync, replaceConfigWhole } from "../../src/infra/config-count";
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

const config = () => join(tempDir(), "household.yaml");

test("a write count is read by one strict rule: a whole number (a newline after it), safe; nothing else", () => {
  for (const [text, count] of [["0", 0], ["0\n", 0], ["7", 7], ["123\n", 123], [`${Number.MAX_SAFE_INTEGER}`, Number.MAX_SAFE_INTEGER]] as const) expect([text, parseConfigCount(text)]).toEqual([text, count]);
  for (const text of ["", "\n", "-1", "1.5", "1.0", "1e3", " 3", "3 ", "3\n\n", "03", "0x10", "abc", "9007199254740993", "99999999999999999999"]) {
    expect([text, typeof parseConfigCount(text)]).toEqual([text, "object"]);
  }
});

test("only a count file that is not there reads as 0: an empty, damaged or unreadable one refuses, sync and async alike, never guessed", async () => {
  const path = config();
  expect(readConfigCount(path)).toBe(0);
  expect(await readConfigCountAsync(path)).toBe(0);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("42\n")]);
  for (const text of ["", "\n", "-2", "4.5", "1.0", "1e3", " 3", "03", "12abc", "9007199254740993", bom, new Uint8Array([0xff, 0x0a])]) {
    writeFileSync(countFileOf(path), text);
    expect(() => readConfigCount(path)).toThrow("(the config's write count) is damaged");
    // Never a number suggested for it: none is known to be above what it held.
    expect(() => readConfigCount(path)).toThrow("Put that file back as it was (from a backup of this folder)");
    expect(() => readConfigCount(path)).not.toThrow("Write into it");
    await expect(readConfigCountAsync(path)).rejects.toThrow("(the config's write count) is damaged");
  }
  // One that cannot be read at all (a folder in its place).
  const other = config();
  mkdirSync(countFileOf(other));
  expect(() => readConfigCount(other)).toThrow("it cannot be read");
  await expect(readConfigCountAsync(other)).rejects.toThrow("it cannot be read");
});

test("a store refuses to read or write over a damaged count; its writes count from the count there", async () => {
  const path = config();
  const store = new ConfigStore(path, knownChannelKinds, []);
  await store.createHouse("work");
  expect(readFileSync(countFileOf(path), "utf8")).toBe("1\n");
  writeFileSync(countFileOf(path), "two");
  await expect(store.createHouse("home")).rejects.toThrow("is damaged");
  expect(() => store.loadSync()).toThrow("is damaged");
  await expect(store.load()).rejects.toThrow("is damaged");
  writeFileSync(countFileOf(path), "41\n");
  await store.createHouse("home");
  expect(readFileSync(countFileOf(path), "utf8")).toBe("42\n");
});

test("a whole replacement counts a write, a removal too; no room left refuses before anything changes", () => {
  const path = config();
  writeFileSync(path, "houses: {}\n");
  replaceConfigWhole(path, new TextEncoder().encode("version: 1\n"));
  expect([readFileSync(path, "utf8"), readConfigCount(path)]).toEqual(["version: 1\n", 1]);
  replaceConfigWhole(path, undefined);
  expect(() => readFileSync(path)).toThrow();
  expect(readConfigCount(path)).toBe(2);
  // A restore or an import needs COUNT_HEADROOM writes left (exactly that many will do); a recovery, one.
  writeFileSync(countFileOf(path), `${Number.MAX_SAFE_INTEGER - COUNT_HEADROOM}\n`);
  preflightConfigCount(path);
  writeFileSync(countFileOf(path), `${Number.MAX_SAFE_INTEGER - COUNT_HEADROOM + 1}\n`);
  expect(() => preflightConfigCount(path)).toThrow(`has only ${COUNT_HEADROOM - 1} writes left before the largest count Household keeps; a restore or an import begins only with at least ${COUNT_HEADROOM} left`);
  preflightRecoveryCount(path);
  writeFileSync(countFileOf(path), `${Number.MAX_SAFE_INTEGER - 1}\n`);
  preflightRecoveryCount(path);
  writeFileSync(countFileOf(path), `${Number.MAX_SAFE_INTEGER}\n`);
  expect(() => preflightRecoveryCount(path)).toThrow("is at the largest count Household keeps: no more writes of the config can be counted, so none is made");
  writeFileSync(countFileOf(path), `${Number.MAX_SAFE_INTEGER}\n`);
  writeFileSync(path, "kept\n");
  expect(() => replaceConfigWhole(path, new TextEncoder().encode("lost\n"))).toThrow("is at the largest count Household keeps");
  expect(readFileSync(path, "utf8")).toBe("kept\n");
  writeFileSync(countFileOf(path), "3\n");
  expect(bumpConfigCount(path)).toBe(4);
  preflightConfigCount(path);
});
