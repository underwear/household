import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { actorWord, MemoryPanel, MemoryTree, memoryTree } from "./components/bot-memory";
import { SkillPreview } from "./components/skills";
import { routeOf, botPath } from "./router";
import { api } from "./api";

test("memory routes remain per bot; the tree keeps a parent that is a note selectable, once, and leaves core out", () => {
  expect(routeOf(botPath("work", "owl", "memory"))).toEqual({ page: "bot", workspace: "work", bot: "owl", tab: "memory" });
  const entries = ["core", "projects", "projects.household", "projects.household.deploy", "people.anya"].map((key) => ({ key, revision: 1, updated: "", actor: "bot", deleted: false, excerpt: "" }));
  const nodes = memoryTree(entries);
  expect(nodes.map(({ key }) => key)).toEqual(["projects", "people"]); // core is pinned above the tree
  expect(nodes[1]!.entry).toBeUndefined(); // people: only a namespace
  const html = renderToStaticMarkup(<MemoryTree nodes={nodes} selected="projects.household" collapsed={new Set()} toggle={() => {}} select={() => {}} />);
  expect(html.match(/class="memory-key"/g)).toHaveLength(5); // projects, household, deploy, people, anya: each once
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(html).toContain('<div class="memory-row group"'); // people
  const folded = renderToStaticMarkup(<MemoryTree nodes={nodes} collapsed={new Set(["projects"])} toggle={() => {}} select={() => {}} />);
  expect(folded).not.toContain(">deploy<");
});
test("memory preview preserves arbitrary frontmatter and cannot load remote images or raw HTML",()=>{
  const html=renderToStaticMarkup(<SkillPreview parseFrontmatter={false} content={'---\nimportant: keep me\n---\n![secret](https://example.test/track)\n<script>alert(1)</script>'}/>);
  expect(html).toContain("important: keep me");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<script");
});

test("a memory revision's author in the owner's words: you, or the bot (its records say pet)", () => {
  expect([actorWord("owner"), actorWord("pet")]).toEqual(["you", "the bot"]);
});

test("a bot's memory is the memory plugin's: the tab reads and writes it under the bot's plugins/memory path; its refusal (the plugin off) is said as the API says it", async () => {
  const original = globalThis.fetch;
  const asked: string[] = [];
  try {
    globalThis.fetch = (async (path, options) => {
      asked.push(`${options?.method} ${String(path)}${options?.body ? ` ${String(options.body)}` : ""}`);
      if (String(path).endsWith("/history")) return Response.json([]);
      if (options?.method === "GET" && String(path).includes("?")) return Response.json({ entries: [] });
      return Response.json({ key: "core", value: null, revision: 0, updated: "", actor: "" });
    }) as typeof fetch;
    await api.memories("my workspace", "my/bot", { query: "deploy", deleted: true });
    await api.memory("my workspace", "my/bot", "user.notes");
    await api.saveMemory("my workspace", "my/bot", "core", "Notes", 0);
    await api.deleteMemory("my workspace", "my/bot", "core", 1);
    await api.memoryHistory("my workspace", "my/bot", "core", 3);
    const at = "/api/houses/my%20workspace/pets/my%2Fbot/plugins/memory/entries";
    expect(asked).toEqual([
      `GET ${at}?query=deploy&deleted=true`,
      `GET ${at}/user.notes`,
      `PUT ${at} {"key":"core","value":"Notes","revision":0}`,
      `DELETE ${at} {"key":"core","revision":1}`,
      `GET ${at}/core/history?before=3`,
    ]);
    const off = "plugin Memory is off: the bots' memory is kept; turn it on first (Settings → Plugins, or `house plugin enable memory`)";
    globalThis.fetch = (async () => Response.json({ error: off }, { status: 409 })) as unknown as typeof fetch;
    await expect(api.memories("work", "owl")).rejects.toThrow(off);
  } finally { globalThis.fetch = original; }
});

test("memory off (its notes cannot be listed): the tab says that alone, never an empty-looking list or a New note beside it", () => {
  const off = "plugin Memory is off: the bots' memory is kept; turn it on first (Settings → Plugins, or `house plugin enable memory`)";
  const list = <div><span>core</span><span>Not written yet</span><p>No other notes yet.</p><button type="button">New note</button></div>;
  const shown = renderToStaticMarkup(<MemoryPanel listError={off}>{list}</MemoryPanel>);
  expect(shown).toContain("plugin Memory is off: the bots&#x27; memory is kept");
  for (const word of ["Not written yet", "No other notes yet", "New note"]) expect(shown).not.toContain(word);
  expect(renderToStaticMarkup(<MemoryPanel listError="">{list}</MemoryPanel>)).toContain("Not written yet");
});

test("only memory not there (the daemon's 409) replaces the tab; any other listing failure is said in the list, the search kept", async () => {
  const { ApiError } = await import("./api");
  const { memoryOff } = await import("./components/bot-memory");
  expect(memoryOff(new ApiError("plugin Memory is off: …", 409, undefined))).toBe(true);
  expect(memoryOff(new ApiError("a search of at most 200 characters", 400, undefined))).toBe(false);
  expect(memoryOff(new Error("Failed to fetch"))).toBe(false);
});

test("the memory search takes at most 200 characters, as the daemon does", async () => {
  const { BotMemory } = await import("./components/bot-memory");
  const page = renderToStaticMarkup(<BotMemory house="work" pet="sibling" />);
  expect(page).toMatch(/<input type="search" aria-label="Search memory"[^>]*maxLength="200"/);
});
