import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RenamedNotSynced, replacePlainEntry, sha256Hex } from "../../src/infra/plain-folder";
import { tempDir } from "../helpers";

/*
 * The checked cross-folder rename (p68-design.md §3.3): the source's bytes by digest, the destination absent or by
 * digest, no link followed, no hard link taken, a name in another case at either end a conflict, both folders synced
 * (a sync failure after the rename told apart).
 */

function store() {
  const root = tempDir();
  mkdirSync(join(root, "k", ".stage"), { recursive: true });
  writeFileSync(join(root, "k", ".stage", "f.json"), "new");
  return root;
}
const expectNew = { source: sha256Hex("new"), destination: "absent" as const, max: 1024 };

test("renames a staged file into place when the source is the checked bytes and the destination absent", async () => {
  const root = store();
  await replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], expectNew, "f");
  expect(readFileSync(join(root, "k", "f.json"), "utf8")).toBe("new");
  expect(existsSync(join(root, "k", ".stage", "f.json"))).toBe(false);
});

test("a truncated or foreign source, a destination there (or not the expected bytes), a case alias, a link or a hard link: refused, nothing renamed", async () => {
  const root = store();
  await expect(replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], { ...expectNew, source: sha256Hex("ne") }, "f")).rejects.toThrow("not the file that was checked");
  writeFileSync(join(root, "k", "f.json"), "old");
  await expect(replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], expectNew, "f")).rejects.toThrow("already there");
  await expect(replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], { ...expectNew, destination: sha256Hex("older") }, "f")).rejects.toThrow("changed");
  await replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], { ...expectNew, destination: sha256Hex("old") }, "f");
  expect(readFileSync(join(root, "k", "f.json"), "utf8")).toBe("new");

  const alias = store();
  writeFileSync(join(alias, "k", "F.json"), "other");
  await expect(replacePlainEntry(alias, ["k", ".stage", "f.json"], ["k", "f.json"], expectNew, "f")).rejects.toThrow("another case");

  const linked = store();
  writeFileSync(join(linked, "outside"), "new");
  symlinkSync(join(linked, "outside"), join(linked, "k", ".stage", "g.json"));
  await expect(replacePlainEntry(linked, ["k", ".stage", "g.json"], ["k", "g.json"], expectNew, "g")).rejects.toThrow();
  linkSync(join(linked, "outside"), join(linked, "k", ".stage", "h.json"));
  await expect(replacePlainEntry(linked, ["k", ".stage", "h.json"], ["k", "h.json"], expectNew, "h")).rejects.toThrow("more than one name");
  expect(existsSync(join(linked, "k", "g.json")) || existsSync(join(linked, "k", "h.json"))).toBe(false);
});

test("a sync that fails after the rename is told apart from a rename not done", async () => {
  const root = store();
  const done = replacePlainEntry(root, ["k", ".stage", "f.json"], ["k", "f.json"], expectNew, "f", { sync: () => { throw Object.assign(new Error("io"), { code: "EIO" }); } });
  await expect(done).rejects.toBeInstanceOf(RenamedNotSynced);
  expect(readFileSync(join(root, "k", "f.json"), "utf8")).toBe("new");
});
