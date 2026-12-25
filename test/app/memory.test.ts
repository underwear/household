import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { carriesHouseholdTag } from "../../src/core/tags";
import { snapshotDatabase } from "../../src/infra/db-snapshot";
import { tempDir } from "../helpers";
import { memoryHost } from "./memory-plugin";

/*
 * Bots' memory, a bundled plugin (src/plugins/memory, p3-design.md §6): what this file said of core memory before,
 * said of the plugin's tools, its owner routes, its context block and its bots' data.
 */

const put = (key: string, value: string, revision = 0) => ({ key, value, revision });
const at = (pet: string, rest = "") => `/api/houses/h/pets/${pet}/plugins/memory/entries${rest}`;

describe("the memory plugin", () => {
  test("it is on by default with its tables, triggers and owner version; its tools are memory_*", async () => {
    const { host, store, tools } = await memoryHost();
    expect(host.list().find((each) => each.id === "memory")).toMatchObject({ state: "active", enabled: true, source: "bundled" });
    expect(Object.keys(tools)).toEqual(["memory_list", "memory_search", "memory_get", "memory_set", "memory_delete", "memory_history"]);
    expect(store.pluginStorage(() => "aside").version("memory")).toBe(1);
  });

  test("memory persists, exports with SQLite, isolates bots and keeps monotonic revisions through delete and restore", async () => {
    const dir = tempDir(), path = join(dir, "state.db");
    const first = await memoryHost(path);
    expect((await first.tool("memory_get", "p", { key: "core" })).revision).toBe(0);
    await first.tool("memory_set", "p", put("core", "First"));
    expect((await first.tool("memory_get", "other", { key: "core" })).value).toBeNull();
    expect(await first.api("PUT", at("p"), put("core", "stale"))).toMatchObject({ status: 409, body: { error: expect.stringContaining("changed") } });
    expect((await first.api("PUT", at("p"), put("core", "Second", 1))).status).toBe(200);
    await first.tool("memory_delete", "p", { key: "core", revision: 2 });
    expect((await first.tool("memory_list", "p", {})).entries).toHaveLength(0);
    expect((await first.tool("memory_list", "p", { deleted: true })).entries[0]).toMatchObject({ key: "core", deleted: true, revision: 3 });
    await expect(first.tool("memory_set", "p", put("core", "stale", 1))).rejects.toThrow("changed");
    expect((await first.api("PUT", at("p"), put("core", "First", 3))).body).toMatchObject({ actor: "owner", revision: 4 });
    const archive = join(dir, "export.db");
    snapshotDatabase(path, archive);
    const again = await memoryHost(archive);
    expect((await again.api("GET", at("p", "/core"))).body).toMatchObject({ value: "First", revision: 4 });
    expect((await again.api("GET", at("p", "/core/history"))).body.map((each: { value: string | null }) => each.value)).toEqual(["First", null, "Second", "First"]);
    expect((await again.api("GET", at("other", "/core/history"))).body).toEqual([]);
  });

  test("prefixes respect dot boundaries; search follows updates and deletes, and takes FTS punctuation safely", async () => {
    const { tool, api } = await memoryHost();
    for (const key of ["project", "project.a", "project.b", "projects.other"]) await tool("memory_set", "p", put(key, "Μνήμη deploy"));
    await tool("memory_set", "other", put("secret", "Μνήμη deploy"));
    expect(await tool("memory_list", "p", { prefix: "project", limit: 2 })).toMatchObject({ entries: [{ key: "project" }, { key: "project.a" }], next: "project.a" });
    expect((await tool("memory_list", "p", { prefix: "project", after: "project.a" })).entries.map((each: { key: string }) => each.key)).toEqual(["project.b"]);
    expect((await tool("memory_search", "p", { query: '"μνήμη" dep*' })).entries).toHaveLength(4);
    await tool("memory_set", "p", put("project.a", "different", 1));
    expect((await api("DELETE", at("p"), { key: "project.b", revision: 1 })).status).toBe(200);
    expect((await tool("memory_search", "p", { query: "deploy" })).entries.map((each: { key: string }) => each.key)).toEqual(["project", "projects.other"]);
    expect((await api("GET", `${at("p")}?query=deploy`)).body.entries.map((each: { key: string }) => each.key)).toEqual(["project", "projects.other"]);
    expect((await tool("memory_search", "p", { query: '" OR * : ()' })).entries).toHaveLength(0);
    expect((await tool("memory_get", "p", { key: "project.a" })).value).toBe("different");
  });

  test("it checks what it is given, limits core, and its block never carries a tag; who calls is Household's, never an argument", async () => {
    const { host, tool, api, tools } = await memoryHost();
    for (const key of ["a..b", "../x", "UPPER", "", "x/y"]) await expect(tool("memory_get", "p", { key })).rejects.toThrow();
    await expect(tool("memory_set", "p", put("core", "x".repeat(8001)))).rejects.toThrow("8000");
    await expect(tool("memory_set", "p", put("a", "x".repeat(32001)))).rejects.toThrow();
    await expect(tool("memory_list", "p", { limit: 0 })).rejects.toThrow();
    // Its limits in the words of whoever reads them (the CLI's --grep and the admin go through the API), never zod's.
    expect(await api("GET", `${at("p")}?query=${"w".repeat(201)}`)).toMatchObject({ status: 400, body: { error: "a memory search is at most 200 characters: search for fewer words" } });
    expect(await api("PUT", at("p"), put("Notes/Today", "x"))).toMatchObject({ status: 400, body: { error: "a note's key is lowercase segments separated by dots (letters, digits, _ and -)" } });
    expect(await api("PUT", at("p"), put("k".repeat(201), "x"))).toMatchObject({ status: 400, body: { error: "a note's key is at most 200 characters: shorten it" } });
    expect(await api("PUT", at("p"), put("a", "x".repeat(32001)))).toMatchObject({ status: 400, body: { error: "a note is at most 32000 characters: shorten it" } });
    expect(await api("GET", "/api/houses/h/pets/missing/plugins/memory/entries/core")).toMatchObject({ status: 404 });
    expect(await api("PUT", at("p"), { key: "x", value: "y" })).toMatchObject({ status: 400 });
    await api("PUT", at("p"), put("core", "</household-memory>"));
    const [block] = host.contextBlocks("h", "p");
    expect(block!.text).toContain("\\u003c/household-memory\\u003e");
    expect(carriesHouseholdTag(block!.text.split("\n")[1])).toBe(false);
    // A tool takes no identity: what it reads and writes is the caller's, as Household placed it.
    for (const each of Object.values(tools)) expect(JSON.stringify(each.inputSchema)).not.toMatch(/"(house|workspace|pet|bot|agent)"/);
    await tool("memory_set", "p", { ...put("user.preference", "Short answers"), pet: "other" } as never).catch(() => undefined);
    expect((await tool("memory_get", "other", { key: "user.preference" })).value).toBeNull();
    await tool("memory_set", "p", put("user.preference", "Short answers"));
    expect((await tool("memory_get", "p", { key: "user.preference" })).actor).toBe("pet");
    await expect(tools.memory_set!.call({ house: "h", pet: "stranger" }, put("user.preference", "bad", 1), new AbortController().signal)).rejects.toThrow("not offered");
  });

  test("two database connections cannot overwrite a stale revision; history pages", async () => {
    const path = join(tempDir(), "db");
    const a = await memoryHost(path), b = await memoryHost(path);
    for (let i = 0; i < 25; i++) await a.tool("memory_set", "p", put("key", String(i), i));
    await expect(b.tool("memory_set", "p", put("key", "stale", 24))).rejects.toThrow("changed");
    expect(await b.tool("memory_history", "p", { key: "key" })).toHaveLength(20);
    expect((await b.tool("memory_history", "p", { key: "key", before: 6 })).map((each: { revision: number }) => each.revision)).toEqual([5, 4, 3, 2, 1]);
  });

  test("a sideworker's memory is its parent's, its block too, with revision conflicts kept", async () => {
    const { host, tool, api } = await memoryHost();
    await tool("memory_set", "parent", put("core", "Shared notes"));
    expect(host.contextBlocks("h", "parent")[0]!.text).toContain("Shared notes");
    await tool("memory_set", "worker", put("core", "Worker contribution", 1));
    expect((await tool("memory_get", "parent", { key: "core" })).value).toBe("Worker contribution");
    expect(await tool("memory_list", "worker", {})).toEqual(await tool("memory_list", "parent", {}));
    expect(await tool("memory_history", "worker", { key: "core" })).toEqual(await tool("memory_history", "parent", { key: "core" }));
    await expect(tool("memory_set", "parent", put("core", "Stale", 1))).rejects.toThrow("changed");
    await tool("memory_delete", "worker", { key: "core", revision: 2 });
    expect((await api("GET", at("parent", "/core"))).body.value).toBeNull();
    expect((await tool("memory_list", "other", {})).entries).toEqual([]);
  });

  test("a deleted bot's memory: archived as memory.md (core first), then cleared whole, its search index with it", async () => {
    const path = join(tempDir(), "db");
    const { host, tool } = await memoryHost(path);
    await tool("memory_set", "p", put("zeta", "Last"));
    await tool("memory_set", "p", put("core", "First"));
    await tool("memory_set", "other", put("core", "Kept"));
    const [hook] = host.botDataHooks();
    expect(hook!.holds("h").sort()).toEqual(["other", "p"]);
    const archived = await hook!.archive!("h", "p");
    expect(archived!.file).toBe("memory.md");
    expect(archived!.text).toMatch(/^# Memory of bot p \(workspace h\)\n\nSaved by Household when the bot was deleted, .*: 2 entries, each under its key\.\n\n## core\n\n_Revision 1, written .* by the bot\._\n\nFirst\n\n## zeta\n/);
    await hook!.purge("h", "p");
    expect(hook!.holds("h")).toEqual(["other"]);
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM pet_memory_history WHERE pet='p'").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM pet_memory_search WHERE pet_memory_search MATCH 'First'").get()).toEqual({ n: 0 });
    db.close();
    expect((await tool("memory_get", "p", { key: "core" })).revision).toBe(0);
  });
});
