import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { removeKeyFolder } from "../../src/infra/key-folders";
import { readPlainFile, removePlainEntry, writePlainFile } from "../../src/infra/plain-folder";
import { tempDir } from "../helpers";

/*
 * The rules of the sign-in stores on disk (p6-design.md §4.5, §9's Linux row): plain folders and files only, nothing followed,
 * names matched exactly, a file with one name, at most 1 MiB, written whole (wx, 0600, folders 0700). Written to hold on
 * a case-insensitive disk (macOS) and a case-sensitive one (Linux, CI's ubuntu leg) alike.
 */

const FILE_MAX_BYTES = 1024 ** 2;
const mode = (path: string) => lstatSync(path).mode & 0o777;

function rig() {
  const config = tempDir();
  const root = join(config, "fixture-auth");
  const outside = tempDir();
  writeFileSync(join(outside, "secret"), "outside-secret");
  return { config, root, outside };
}

const caseInsensitive = (dir: string) => {
  writeFileSync(join(dir, "CaseProbe"), "");
  return existsSync(join(dir, "caseprobe"));
};

test("write then read: folders 0700, the file 0600 even under umask 000, whole; an existing folder made private", async () => {
  const { root, config } = rig();
  const previous = process.umask(0);
  try {
    await writePlainFile(root, ["k", "credentials.json"], "tokens", "fixture-auth/k/credentials.json");
  } finally { process.umask(previous); }
  expect(mode(root)).toBe(0o700);
  expect(mode(join(root, "k"))).toBe(0o700);
  expect(mode(join(root, "k", "credentials.json"))).toBe(0o600);
  expect(await readPlainFile(root, ["k", "credentials.json"], FILE_MAX_BYTES, "x")).toBe("tokens");
  // Nothing but the file is left beside it (its temporary file renamed).
  expect(readdirSync(join(root, "k"))).toEqual(["credentials.json"]);
  chmodSync(root, 0o755);
  await writePlainFile(root, ["k", "credentials.json"], "rotated", "x");
  expect(mode(root)).toBe(0o700);
  expect(readFileSync(join(root, "k", "credentials.json"), "utf8")).toBe("rotated");
  // Missing: undefined, never a throw; and nothing made by a read.
  expect(await readPlainFile(root, ["j", "credentials.json"], FILE_MAX_BYTES, "x")).toBeUndefined();
  expect(existsSync(join(root, "j"))).toBe(false);
  expect(await readPlainFile(join(config, "none-auth"), ["k", "a"], FILE_MAX_BYTES, "x")).toBeUndefined();
});

test("symlinks: the folder, a key folder or the file a link is refused for every use; nothing written where it points; remove unlinks only the link", async () => {
  const { config, root, outside } = rig();
  // The granted folder itself a link to outside.
  symlinkSync(outside, root);
  await expect(readPlainFile(root, ["secret"], FILE_MAX_BYTES, "x")).rejects.toThrow("not a plain folder or file");
  await expect(writePlainFile(root, ["k", "a.json"], "x", "x")).rejects.toThrow("not a plain folder or file");
  await expect(removePlainEntry(root, ["secret"], "x")).rejects.toThrow("not a plain folder or file");
  expect(readdirSync(outside)).toEqual(["secret"]);
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");

  const real = join(config, "real-auth");
  mkdirSync(real, { mode: 0o700 });
  // A key folder a link to outside.
  symlinkSync(outside, join(real, "k"));
  await expect(readPlainFile(real, ["k", "secret"], FILE_MAX_BYTES, "x")).rejects.toThrow("not a plain folder or file");
  await expect(writePlainFile(real, ["k", "secret"], "overwritten", "x")).rejects.toThrow("not a plain folder or file");
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");
  // The link goes as a link; what it points to stays.
  await removePlainEntry(real, ["k"], "x");
  expect(existsSync(join(real, "k"))).toBe(false);
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");

  // The file itself a link: read refused, write refused (never written through), remove unlinks the link.
  mkdirSync(join(real, "j"), { mode: 0o700 });
  symlinkSync(join(outside, "secret"), join(real, "j", "auth.json"));
  await expect(readPlainFile(real, ["j", "auth.json"], FILE_MAX_BYTES, "x")).rejects.toThrow("not a plain folder or file");
  await expect(writePlainFile(real, ["j", "auth.json"], "overwritten", "x")).rejects.toThrow("not a plain folder or file");
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");
  // A link inside a folder removed whole goes as a link.
  symlinkSync(outside, join(real, "j", "inner"));
  await removePlainEntry(real, ["j"], "x");
  expect(existsSync(join(real, "j"))).toBe(false);
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");
  // And core's deletion of a key folder: a root that is a link is refused, never followed.
  await expect(removeKeyFolder(root, "secret")).rejects.toThrow("not a plain folder");
  expect(existsSync(join(outside, "secret"))).toBe(true);
});

test("a swap between the check and the open or the rename: refused, nothing outside read or written", async () => {
  const { root, outside } = rig();
  await writePlainFile(root, ["k", "auth.json"], "mine", "x");
  // Read: the file checked, then replaced by a link before it is opened.
  const swapToLink = (path: string) => { renameSync(path, `${path}.moved`); symlinkSync(join(outside, "secret"), path); };
  await expect(readPlainFile(root, ["k", "auth.json"], FILE_MAX_BYTES, "x", { checked: (path) => swapToLink(path) })).rejects.toThrow("not a plain folder or file");
  // Read: replaced by another plain file (another inode) before it is opened.
  await writePlainFile(root, ["j", "auth.json"], "mine", "x");
  await expect(readPlainFile(root, ["j", "auth.json"], FILE_MAX_BYTES, "x", { checked: (path) => { renameSync(path, `${path}.old`); writeFileSync(path, "planted"); } })).rejects.toThrow("changed while it was read");
  // Write: a folder planted under the name before the rename (after the final guard, which is the last thing before it:
  // P6.8a H5): the rename itself refuses it (a file never replaces a folder), nothing written.
  await expect(writePlainFile(root, ["m", "auth.json"], "mine", "x", { checked: (path) => { mkdirSync(path); } })).rejects.toThrow();
  expect(readdirSync(join(root, "m"))).toEqual(["auth.json"]); // its temporary file gone with the failure
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");
});

test("hard links: a file with two names is never read; a write replaces the name, the other name keeps its content", async () => {
  const { root, outside } = rig();
  mkdirSync(join(root, "k"), { recursive: true, mode: 0o700 });
  linkSync(join(outside, "secret"), join(root, "k", "auth.json"));
  await expect(readPlainFile(root, ["k", "auth.json"], FILE_MAX_BYTES, "x")).rejects.toThrow("more than one name");
  await writePlainFile(root, ["k", "auth.json"], "mine", "x");
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside-secret");
  expect(await readPlainFile(root, ["k", "auth.json"], FILE_MAX_BYTES, "x")).toBe("mine");
});

test("case: an entry named in another case is no match (missing to a read, refused to a write, left by a removal) on either kind of disk", async () => {
  const { root } = rig();
  mkdirSync(join(root, "K"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "K", "auth.json"), "upper");
  const insensitive = caseInsensitive(root);
  expect(await readPlainFile(root, ["k", "auth.json"], FILE_MAX_BYTES, "x")).toBeUndefined();
  if (insensitive) await expect(writePlainFile(root, ["k", "auth.json"], "lower", "x")).rejects.toThrow("another case");
  else await writePlainFile(root, ["k", "auth.json"], "lower", "x");
  expect(readFileSync(join(root, "K", "auth.json"), "utf8")).toBe("upper");
  // A removal takes it for a conflict, never for gone: refused where the disk matches it. Where it can't, `k` is its
  // own folder (the write above made it): that one goes, and the alias `K` is left untouched.
  if (insensitive) await expect(removePlainEntry(root, ["k"], "x")).rejects.toThrow("another case");
  else expect(await removePlainEntry(root, ["k"], "x")).toBe("removed");
  expect(readFileSync(join(root, "K", "auth.json"), "utf8")).toBe("upper");
  // A name whose only spelling on disk is another case (`M`): refused, or absent where the disk tells them apart.
  mkdirSync(join(root, "M"), { mode: 0o700 });
  writeFileSync(join(root, "M", "auth.json"), "upper");
  if (insensitive) await expect(removePlainEntry(root, ["m"], "x")).rejects.toThrow("another case");
  else expect(await removePlainEntry(root, ["m"], "x")).toBe("absent");
  expect(readFileSync(join(root, "M", "auth.json"), "utf8")).toBe("upper");
  // The folder named right and the file in another case: the same, file by file.
  mkdirSync(join(root, "j"), { mode: 0o700 });
  writeFileSync(join(root, "j", "AUTH.json"), "upper");
  expect(await readPlainFile(root, ["j", "auth.json"], FILE_MAX_BYTES, "x")).toBeUndefined();
  if (insensitive) await expect(writePlainFile(root, ["j", "auth.json"], "lower", "x")).rejects.toThrow("another case");
  else await writePlainFile(root, ["j", "auth.json"], "lower", "x");
  expect(readFileSync(join(root, "j", "AUTH.json"), "utf8")).toBe("upper");
  // And core's deletion of a key folder matches the name exactly too.
  if (insensitive) await expect(removeKeyFolder(root, "m")).rejects.toThrow("named in another case");
  else expect(await removeKeyFolder(root, "m")).toBe("absent");
  expect(readFileSync(join(root, "M", "auth.json"), "utf8")).toBe("upper");
  // The source's folder itself named in another case: a conflict too, never "nothing there".
  const config = join(root, "..");
  mkdirSync(join(config, "Other-Auth", "k"), { recursive: true });
  if (caseInsensitive(config)) await expect(removeKeyFolder(join(config, "other-auth"), "k")).rejects.toThrow("named in another case");
  else expect(await removeKeyFolder(join(config, "other-auth"), "k")).toBe("absent");
  expect(existsSync(join(config, "Other-Auth", "k"))).toBe(true);
  expect(existsSync(join(root, "K", "auth.json"))).toBe(true);
});

test("FIFOs and sockets in place of a file or a folder are refused (a FIFO put there after the check never holds the open)", async () => {
  const { root } = rig();
  mkdirSync(join(root, "k"), { recursive: true, mode: 0o700 });
  expect(Bun.spawnSync(["mkfifo", join(root, "k", "auth.json")]).exitCode).toBe(0);
  await expect(readPlainFile(root, ["k", "auth.json"], FILE_MAX_BYTES, "x")).rejects.toThrow("not a plain folder or file");
  await expect(writePlainFile(root, ["k", "auth.json"], "x", "x")).rejects.toThrow("not a plain folder or file");
  await writePlainFile(root, ["j", "auth.json"], "mine", "x");
  const fifo = (path: string) => { renameSync(path, `${path}.old`); expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0); };
  await expect(readPlainFile(root, ["j", "auth.json"], FILE_MAX_BYTES, "x", { checked: fifo })).rejects.toThrow("changed while it was read");
  const socket = join(root, "s");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    await expect(writePlainFile(root, ["s", "auth.json"], "x", "x")).rejects.toThrow("not a plain folder or file");
    await expect(readPlainFile(root, ["s"], FILE_MAX_BYTES, "x")).rejects.toThrow("not a plain folder or file");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("size: exactly the bound is read, a byte more is not", async () => {
  const { root } = rig();
  await writePlainFile(root, ["k", "a"], "x".repeat(FILE_MAX_BYTES), "x");
  expect((await readPlainFile(root, ["k", "a"], FILE_MAX_BYTES, "x"))!.length).toBe(FILE_MAX_BYTES);
  writeFileSync(join(root, "k", "b"), "x".repeat(FILE_MAX_BYTES + 1));
  await expect(readPlainFile(root, ["k", "b"], FILE_MAX_BYTES, "x")).rejects.toThrow("larger than");
  // One that grows past the bound after it was checked: the read itself stops at the bound and a byte.
  await writePlainFile(root, ["k", "c"], "x".repeat(10), "x");
  await expect(readPlainFile(root, ["k", "c"], FILE_MAX_BYTES, "x", { checked: (path) => { appendFileSync(path, "y".repeat(FILE_MAX_BYTES)); } })).rejects.toThrow("larger than");
  // And one that grows after it was opened and checked again: the read stops at the bound and a byte.
  await writePlainFile(root, ["k", "d"], "x".repeat(10), "x");
  await expect(readPlainFile(root, ["k", "d"], FILE_MAX_BYTES, "x", { checked: (path, step) => { if (step === "read") appendFileSync(path, "y".repeat(FILE_MAX_BYTES)); } })).rejects.toThrow("larger than");
});

test("temporary files: made wx (never followed); only a stale one of exactly that name and a whole UUID goes, never a fresh one, another file's or a folder", async () => {
  const { root } = rig();
  mkdirSync(join(root, "k"), { recursive: true, mode: 0o700 });
  const old = new Date(Date.now() - 10 * 60_000);
  const stale = join(root, "k", ".auth.json.00000000-0000-4000-8000-000000000000.tmp");
  const fresh = join(root, "k", ".auth.json.11111111-1111-4111-8111-111111111111.tmp");
  const other = join(root, "k", ".account.json.22222222-2222-4222-8222-222222222222.tmp");
  const partial = join(root, "k", ".auth.json.333.tmp");
  const folder = join(root, "k", ".auth.json.44444444-4444-4444-8444-444444444444.tmp");
  writeFileSync(stale, "crash");
  writeFileSync(fresh, "another write under way");
  writeFileSync(other, "crash");
  writeFileSync(partial, "crash");
  mkdirSync(folder);
  for (const path of [stale, other, partial, folder]) utimesSync(path, old, old);
  await writePlainFile(root, ["k", "auth.json"], "mine", "x");
  expect([stale, fresh, other, partial, folder].map((path) => existsSync(path))).toEqual([false, true, true, true, true]);
  // A planted link where a temporary file would go is never followed: wx refuses any existing name.
  expect(() => writeFileSync(fresh, "x", { flag: "wx" })).toThrow();
});

test("two writes of one file at once: each its own temporary file, the file whole (one or the other), nothing left beside it", async () => {
  const { root } = rig();
  const a = "a".repeat(200_000), b = "b".repeat(200_000);
  await Promise.all([writePlainFile(root, ["k", "auth.json"], a, "x"), writePlainFile(root, ["k", "auth.json"], b, "x")]);
  expect([a, b]).toContain(readFileSync(join(root, "k", "auth.json"), "utf8"));
  expect(readdirSync(join(root, "k"))).toEqual(["auth.json"]);
});

test("staggered first writes of one file in fresh folders: none taken for a name in another case (what is there is looked at before its name is read)", async () => {
  const { root } = rig();
  const outcomes = await Promise.all(Array.from({ length: 30 }, (_, folder) => Promise.all(Array.from({ length: 10 }, async (_, writer) => {
    await Bun.sleep(writer % 3);
    return writePlainFile(root, [`k${folder}`, "auth.json"], `w${writer}`, "x").then(() => "ok", (error: Error) => error.message);
  }))));
  expect(outcomes.flat().filter((outcome) => outcome !== "ok")).toEqual([]);
});

test("a folder's sync that fails is surfaced (the change not taken as done), unless the file system can't sync folders at all", async () => {
  const { root } = rig();
  const failing = (code: string) => ({ sync: () => { throw Object.assign(new Error(code), { code }); } });
  await expect(writePlainFile(root, ["k", "auth.json"], "x", "x", failing("EIO"))).rejects.toThrow("could not be synced to disk (EIO)");
  await writePlainFile(root, ["k", "auth.json"], "x", "x", failing("EINVAL"));
  await expect(removePlainEntry(root, ["k"], "x", failing("EIO"))).rejects.toThrow("could not be synced to disk (EIO)");
  // Its entry already gone, the next removal syncs the folder again before saying so.
  expect(existsSync(join(root, "k"))).toBe(false);
  await expect(removePlainEntry(root, ["k"], "x", failing("EIO"))).rejects.toThrow("could not be synced to disk (EIO)");
  expect(await removePlainEntry(root, ["k"], "x", failing("ENOTSUP"))).toBe("absent");
});

test("remove: a folder with everything in it, a file, nothing there; never the granted folder itself", async () => {
  const { root } = rig();
  await writePlainFile(root, ["k", "a"], "x", "x");
  await writePlainFile(root, ["k", "deep", "b"], "x", "x");
  await removePlainEntry(root, ["k", "a"], "x");
  expect(existsSync(join(root, "k", "a"))).toBe(false);
  await removePlainEntry(root, ["k"], "x");
  expect(existsSync(join(root, "k"))).toBe(false);
  await removePlainEntry(root, ["none"], "x");
  await expect(removePlainEntry(root, [], "x")).rejects.toThrow("one of its folders");
  expect(existsSync(root)).toBe(true);
});

test("H1: a key's store is read and written only by the plain-folder rules: linked source or key folder, hard link, oversize, a bad name refused", async () => {
  const { readKeyFile, writeKeyFile } = await import("../../src/infra/key-folders");
  const { linkSync, mkdirSync: mkdir, statSync: stat, symlinkSync: link, writeFileSync: write } = await import("node:fs");
  const { join: at } = await import("node:path");
  const root = at(tempDir(), "codex-auth");
  await writeKeyFile(root, "k", "auth.json", "{\"a\":1}");
  expect(await readKeyFile(root, "k", "auth.json", 1024)).toBe("{\"a\":1}");
  expect([stat(at(root, "k")).mode & 0o777, stat(at(root, "k", "auth.json")).mode & 0o777]).toEqual([0o700, 0o600]);
  expect(await readKeyFile(root, "none", "auth.json", 1024)).toBeUndefined();
  await expect(readKeyFile(root, "k", "auth.json", 3)).rejects.toThrow("larger than 3 bytes");
  // A second name for the file (a hard link): refused.
  linkSync(at(root, "k", "auth.json"), at(root, "k", "other"));
  await expect(readKeyFile(root, "k", "auth.json", 1024)).rejects.toThrow("more than one name");
  // A key folder that is a link, a source folder that is a link: never read through.
  const elsewhere = tempDir();
  mkdir(at(elsewhere, "j"));
  write(at(elsewhere, "j", "auth.json"), "{}");
  link(at(elsewhere, "j"), at(root, "j"));
  await expect(readKeyFile(root, "j", "auth.json", 1024)).rejects.toThrow();
  const linkedRoot = at(tempDir(), "linked-root");
  link(elsewhere, linkedRoot);
  await expect(readKeyFile(linkedRoot, "j", "auth.json", 1024)).rejects.toThrow();
  await expect(writeKeyFile(linkedRoot, "j", "auth.json", "{}")).rejects.toThrow();
  await expect(readKeyFile(root, "../x", "auth.json", 1024)).rejects.toThrow();
  await expect(readKeyFile(root, "k", "../auth.json", 1024)).rejects.toThrow();
});

test("review M5 (GPT's repro): a key's store with a byte that isn't UTF-8 is refused, never repaired into U+FFFD; a BOM is kept for the caller to refuse; the sync read follows the same rules", async () => {
  const { readKeyFile, readKeyFileSync, writeKeyFile } = await import("../../src/infra/key-folders");
  const { writeFileSync: write, symlinkSync: link, mkdirSync: mkdir } = await import("node:fs");
  const { join: at } = await import("node:path");
  const root = at(tempDir(), "codex-auth");
  await writeKeyFile(root, "k", "auth.json", "{}");
  write(at(root, "k", "auth.json"), Buffer.concat([Buffer.from('{"tokens":{"refresh_token":"r'), Buffer.from([0xff]), Buffer.from('"}}')]));
  await expect(readKeyFile(root, "k", "auth.json", 1024)).rejects.toThrow("is not UTF-8 text");
  expect(readKeyFileSync(root, "k", "auth.json", 1024)).toBeUndefined();
  write(at(root, "k", "auth.json"), "\uFEFF{}");
  expect(await readKeyFile(root, "k", "auth.json", 1024)).toBe("\uFEFF{}");
  write(at(root, "k", "auth.json"), "{\"a\":1}");
  expect(readKeyFileSync(root, "k", "auth.json", 1024)).toBe("{\"a\":1}");
  expect(readKeyFileSync(root, "k", "auth.json", 3)).toBeUndefined();
  const elsewhere = tempDir();
  mkdir(at(elsewhere, "j"));
  write(at(elsewhere, "j", "auth.json"), "{}");
  link(at(elsewhere, "j"), at(root, "j"));
  expect(readKeyFileSync(root, "j", "auth.json", 1024)).toBeUndefined();
  expect(readKeyFileSync(root, "none", "auth.json", 1024)).toBeUndefined();
});
