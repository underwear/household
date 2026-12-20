import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PetInstructions, DEFAULT_AGENT_INSTRUCTIONS } from "../../src/infra/pet-instructions";
import { tempDir } from "../helpers";
import type { HomeVolume } from "../../src/core/names";

test("instructions share one document through native adapter paths and reject stale saves", async () => {
  const root = tempDir(), store = new PetInstructions(root);
  const first = await store.read("household.work.pet.home" as HomeVolume, ".codex/AGENTS.md");
  expect(first.content).toBe(DEFAULT_AGENT_INSTRUCTIONS);
  const home = join(root, "household.work.pet.home");
  expect(readlinkSync(join(home, first.path))).toBe("../.household/AGENTS.md");
  const saved = await store.write("household.work.pet.home" as HomeVolume, first.path, [], "# Custom\n", first.revision);
  expect(readFileSync(join(home, first.path), "utf8")).toBe(saved.content);
  expect((await store.read("household.work.pet.home" as HomeVolume, ".claude/CLAUDE.md")).content).toBe(saved.content);
  expect((await store.read("household.work.other.home" as HomeVolume, first.path)).content).toBe(DEFAULT_AGENT_INSTRUCTIONS);
  await expect(store.write("household.work.pet.home" as HomeVolume, first.path, [], "stale", first.revision)).rejects.toMatchObject({status:409});
  await expect(store.write("household.work.pet.home" as HomeVolume, first.path, [], "é".repeat(20000), saved.revision)).rejects.toMatchObject({status:400});
});

test("existing native instructions migrate with a backup; conflicting originals stay intact", async () => {
  const root = tempDir(), store = new PetInstructions(root), dir = join(root, "household.work.pet.home/.claude");
  mkdirSync(dir, {recursive:true}); writeFileSync(join(dir,"CLAUDE.md"), "original");
  expect((await store.read("household.work.pet.home" as HomeVolume,".claude/CLAUDE.md")).content).toBe("original");
  expect(readdirSync(dir).some(n=>n.startsWith("CLAUDE.md.before-household-"))).toBe(true);
  const codex = join(root,"household.work.pet.home/.codex"); mkdirSync(codex);
  writeFileSync(join(codex,"AGENTS.md"),"different");
  await expect(store.read("household.work.pet.home" as HomeVolume,".codex/AGENTS.md")).rejects.toThrow("differ");
  expect(readFileSync(join(codex,"AGENTS.md"),"utf8")).toBe("different");
});

test("guest symlinks and native overrides cannot redirect or hide the edited document", async () => {
  const root = tempDir(), outside = tempDir(), store = new PetInstructions(root);
  symlinkSync(outside, join(root,"household.work.escape.home"));
  await expect(store.read("household.work.escape.home" as HomeVolume,".codex/AGENTS.md")).rejects.toMatchObject({status:400});
  const home = join(root,"household.work.pet.home"); mkdirSync(home);
  symlinkSync(outside, join(home,".household"));
  await expect(store.read("household.work.pet.home" as HomeVolume,".codex/AGENTS.md")).rejects.toMatchObject({status:400});
  expect(readdirSync(outside)).toEqual([]);
  const native = join(root,"household.work.override.home/.codex"); mkdirSync(native,{recursive:true});
  writeFileSync(join(native,"AGENTS.override.md"),"override");
  await expect(store.read("household.work.override.home" as HomeVolume,".codex/AGENTS.md",[".codex/AGENTS.override.md"])).rejects.toThrow("override");
});

test("a move retires only Household's own former links, once the new one is in place", async () => {
  const root = tempDir(), store = new PetInstructions(root), home = join(root, "household.work.pet.home");
  const first = await store.read("household.work.pet.home" as HomeVolume, ".claude/CLAUDE.md");
  await store.write("household.work.pet.home" as HomeVolume, first.path, [], "# Mine\n", first.revision);
  mkdirSync(join(home, ".codex")); symlinkSync("../somewhere/else.md", join(home, ".codex/AGENTS.md"));
  const moved = await store.read("household.work.pet.home" as HomeVolume, "work/CLAUDE.md", [], [".claude/CLAUDE.md", ".codex/AGENTS.md", "work/AGENTS.md", ".gone/AGENTS.md", "work/CLAUDE.md"]);
  expect(moved).toMatchObject({ path: "work/CLAUDE.md", content: "# Mine\n", retired: [".claude/CLAUDE.md"] });
  expect(readlinkSync(join(home, "work/CLAUDE.md"))).toBe("../.household/AGENTS.md");
  expect(existsSync(join(home, ".claude/CLAUDE.md"))).toBe(false);
  expect(readlinkSync(join(home, ".codex/AGENTS.md"))).toBe("../somewhere/else.md"); // not Household's link: left
  expect(existsSync(join(home, ".gone"))).toBe(false); // a former folder is never made
  const outside = tempDir(); symlinkSync(outside, join(home, ".linked"));
  symlinkSync("../.household/AGENTS.md", join(outside, "AGENTS.md"));
  expect((await store.read("household.work.pet.home" as HomeVolume, "work/CLAUDE.md", [], [".linked/AGENTS.md"])).retired).toEqual([]); // never through a link
  expect(lstatSync(join(outside, "AGENTS.md")).isSymbolicLink()).toBe(true);
  expect((await store.read("household.work.pet.home" as HomeVolume, "work/CLAUDE.md", [], [".claude/CLAUDE.md"])).retired).toEqual([]);
});

test("a move that fails retires nothing: the bot keeps the link it has", async () => {
  const root = tempDir(), store = new PetInstructions(root), home = join(root, "household.work.pet.home");
  await store.read("household.work.pet.home" as HomeVolume, ".claude/CLAUDE.md");
  mkdirSync(join(home, "work")); writeFileSync(join(home, "work/CLAUDE.md"), "a project file of the human's");
  await expect(store.read("household.work.pet.home" as HomeVolume, "work/CLAUDE.md", [], [".claude/CLAUDE.md"])).rejects.toThrow("differ");
  expect(lstatSync(join(home, ".claude/CLAUDE.md")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(home, "work/CLAUDE.md"), "utf8")).toBe("a project file of the human's");
});
