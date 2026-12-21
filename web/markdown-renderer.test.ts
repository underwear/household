import { expect, test } from "bun:test";
import { MARKDOWN_RENDERER_OPTIONS, MarkdownRenderer, markdownKey, type MarkdownAnswer, type MarkdownPort, type MarkdownRequest } from "./markdown-renderer";

type FakePort = MarkdownPort & { sent: MarkdownRequest[]; terminated: boolean; answer(message: MarkdownAnswer): void; fail(): void };

/** Workers that answer only when told to, and a clock that moves only when told to. */
function fakes(spawnable = true) {
  const ports: FakePort[] = [];
  const timers = new Map<number, { run: () => void; at: number }>();
  let next = 0, now = 0;
  const spawn = () => {
    if (!spawnable) throw new Error("no worker");
    const port: FakePort = {
      sent: [], terminated: false, onmessage: null, onerror: null, onmessageerror: null,
      postMessage(message) { port.sent.push(message); },
      terminate() { port.terminated = true; },
      answer(message) { port.onmessage?.({ data: message }); },
      fail() { port.onerror?.(new Error("load failed")); },
    };
    ports.push(port);
    return port;
  };
  const clock = {
    setTimeout: (run: () => void, ms: number) => { timers.set(++next, { run, at: now + ms }); return next; },
    clearTimeout: (handle: unknown) => { timers.delete(handle as number); },
  };
  /** Moves the clock on by `ms`, running what falls due. */
  const elapse = (ms: number) => {
    now += ms;
    for (const [handle, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now && timers.has(handle)) { timers.delete(handle); timer.run(); }
  };
  return { ports, spawn, clock, elapse };
}
const OPTIONS = { ...MARKDOWN_RENDERER_OPTIONS, cacheEntries: 3 };
const tree = (v: string) => [{ t: "p" as const, c: [{ t: "text" as const, v }] }];
const rendered = (v: string) => ({ nodes: tree(v), size: 2 });
const settled = async <T>(promise: Promise<T>) => Promise.race([promise, new Promise<"pending">((done) => setTimeout(() => done("pending"), 5))]);

test("one message at a time once the worker is ready, newest first; answers kept per message and text", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const first = renderer.render("m1", "**a**"), second = renderer.render("m2", "b"), again = renderer.render("m1", "**a**");
  expect(ports).toHaveLength(1);
  expect(ports[0]!.sent).toEqual([]);
  ports[0]!.answer({ ready: true });
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "b" }]);
  ports[0]!.answer({ id: 1, nodes: tree("b") });
  expect(await second).toEqual(rendered("b"));
  ports[0]!.answer({ id: 2, nodes: tree("a") });
  expect(await first).toEqual(rendered("a"));
  expect(await again).toEqual(rendered("a"));
  expect(renderer.cached("m1", "**a**")).toEqual(rendered("a"));
  void renderer.render("m1", "**a**");
  expect(ports[0]!.sent).toHaveLength(2);
  void renderer.render("m1", "**a** edited");
  expect(ports[0]!.sent).toHaveLength(3);
});

test("the deadline: at 150 ms the worker is stopped; the message is retried once when idle, and only then answered", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const slow = renderer.render("m1", "slow"), other = renderer.render("m2", "other");
  ports[0]!.answer({ ready: true });
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "other" }]); // newest first
  ports[0]!.answer({ id: 1, nodes: tree("other") });
  await other;
  expect(ports[0]!.sent.at(-1)).toEqual({ id: 2, text: "slow" });
  elapse(149);
  expect(await settled(slow)).toBe("pending");
  elapse(1);
  expect(ports[0]!.terminated).toBe(true);
  ports[0]!.answer({ id: 2, nodes: tree("late") }); // a stopped worker's answer changes nothing
  expect(await settled(slow)).toBe("pending");
  // Something new goes first; the retry follows once nothing else waits.
  const fresh = renderer.render("m3", "fresh");
  ports[1]!.answer({ ready: true });
  expect(ports[1]!.sent).toEqual([{ id: 3, text: "fresh" }]);
  ports[1]!.answer({ id: 3, nodes: tree("fresh") });
  await fresh;
  expect(ports[1]!.sent.at(-1)).toEqual({ id: 4, text: "slow" });
  // In time now: the entry gets its tree without asking again.
  ports[1]!.answer({ id: 4, nodes: tree("slow") });
  expect(await slow).toEqual(rendered("slow"));
  // Slow twice: plain for good.
  const twice = renderer.render("m4", "twice");
  elapse(150);
  ports[2]!.answer({ ready: true });
  elapse(150);
  expect(await twice).toEqual({ plain: true });
  expect(renderer.cached("m4", "twice")).toEqual({ plain: true });
});

test("dispose in the middle of a parse answers it with plain text, and the renderer takes no more work", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const busy = renderer.render("m1", "a"), queued = renderer.render("m2", "b");
  ports[0]!.answer({ ready: true });
  renderer.dispose();
  expect(await busy).toEqual({ plain: true });
  expect(await queued).toEqual({ plain: true });
  expect(ports[0]!.terminated).toBe(true);
  expect(await renderer.render("m3", "c")).toEqual({ plain: true });
  expect(ports).toHaveLength(1);
});

test("a worker that fails to load, errors or never starts drains to plain text at once; after two in a row, plain for good", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const a = renderer.render("m1", "a"), b = renderer.render("m2", "b");
  ports[0]!.fail();
  expect(await a).toEqual({ plain: true });
  expect(await b).toEqual({ plain: true });
  expect(renderer.cached("m1", "a")).toBeUndefined();
  // One that starts resets the count.
  const c = renderer.render("m3", "c");
  ports[1]!.answer({ ready: true });
  ports[1]!.answer({ id: 1, nodes: tree("c") });
  expect(await c).toEqual(rendered("c"));
  ports[1]!.onmessageerror?.(new Error("bad message"));
  const d = renderer.render("m4", "d");
  elapse(10_000); // never ready
  expect(await d).toEqual({ plain: true });
  expect(await renderer.render("m5", "e")).toEqual({ plain: true });
  expect(ports).toHaveLength(3);
  const none = new MarkdownRenderer(fakes(false).spawn, clock, OPTIONS);
  expect(await none.render("m1", "a")).toEqual({ plain: true });
  expect(await none.render("m2", "b")).toEqual({ plain: true });
});

test("text over 64 KB is never hashed or sent; the cache keeps the newest by messages and by nodes", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, { ...OPTIONS, cacheEntries: 10, cacheNodes: 5 });
  const long = "x".repeat(64 * 1024 + 1);
  expect(markdownKey("big", long)).toBeUndefined();
  expect(renderer.cached("big", long)).toEqual({ plain: true });
  expect(await renderer.render("big", long)).toEqual({ plain: true });
  expect(ports).toHaveLength(0);
  for (const id of ["a", "b", "c", "d"]) {
    const done = renderer.render(id, id);
    if (!ports[0]!.sent.length) ports[0]!.answer({ ready: true });
    ports[0]!.answer({ id: ports[0]!.sent.at(-1)!.id, nodes: tree(id) });
    await done;
  }
  // Two nodes each, five at most: the two newest stay.
  expect(["a", "b", "c", "d"].map((id) => renderer.cached(id, id) !== undefined)).toEqual([false, false, true, true]);
});

test("page budget: a warm remount grants the newest entries, whatever order they join in", () => {
  const { spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, { ...OPTIONS, pageNodes: 100 });
  const grants = new Map<number, boolean>();
  // Mounted oldest first (as the page lays them out), each with its size known at once (cached).
  const entries = [4, 3, 2, 1, 0].map((recency) => {
    const entry = renderer.register(`k${recency}`, recency, (granted) => grants.set(recency, granted));
    entry.resize(30);
    return entry;
  });
  expect([0, 1, 2, 3, 4].map((recency) => grants.get(recency) ?? false)).toEqual([true, true, true, false, false]);
  for (const entry of entries) entry.release();
});

test("page budget: room that frees up goes to the newest waiting entries, and they are told", () => {
  const { spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, { ...OPTIONS, pageNodes: 100 });
  const grants = new Map<string, boolean[]>();
  const join = (name: string, recency: number, size?: number) => {
    const entry = renderer.register(name, recency, (granted) => grants.set(name, [...grants.get(name) ?? [], granted]));
    if (size !== undefined) entry.resize(size);
    return entry;
  };
  const newest = join("newest", 0, 60), newer = join("newer", 1, 30);
  const waiting = join("waiting", 2, 40), older = join("older", 3, 10);
  expect(Object.fromEntries(grants)).toEqual({ newest: [true], newer: [true] });
  // A full budget keeps an older entry plain, even a small one, until room frees.
  newer.release();
  expect(grants.get("waiting")).toEqual([true]);
  expect(grants.get("older")).toBeUndefined();
  // Dropping entries (the page pages them out) upgrades what waits behind them.
  newest.release();
  expect(grants.get("older")).toEqual([true]);
  // A newer message arriving takes its room back from older ones.
  const arrived = join("arrived", 0, 90);
  waiting.reorder(1);
  older.reorder(2);
  expect(grants.get("arrived")).toEqual([true]);
  expect(grants.get("waiting")).toEqual([true, false]);
  expect(grants.get("older")).toEqual([true, false]);
  // A size not yet known waits without blocking anyone.
  const pending = join("pending", 0);
  expect(grants.get("pending")).toBeUndefined();
  expect(grants.get("arrived")).toEqual([true]);
  for (const entry of [arrived, waiting, older, pending]) entry.release();
});

test("the failure count resets only once a worker finished a message: workers that start and then error trip the breaker", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  for (let round = 0; round < 4; round++) {
    const done = renderer.render(`m${round}`, `text ${round}`);
    if (ports[round]) { ports[round]!.answer({ ready: true }); ports[round]!.onmessageerror?.(new Error("bad message")); }
    expect(await done).toEqual({ plain: true });
  }
  expect(ports).toHaveLength(2);
});

test("a cache hit is the exact text, never another of the same length and hash", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const done = renderer.render("m1", "abc");
  ports[0]!.answer({ ready: true });
  ports[0]!.answer({ id: 1, nodes: tree("abc") });
  await done;
  expect(renderer.cached("m1", "abc")).toEqual(rendered("abc"));
  // Forced: the same key for another text.
  const kept = (renderer as unknown as { cache: Map<string, { text: string }> }).cache;
  kept.get(markdownKey("m1", "abc")!)!.text = "abd";
  expect(renderer.cached("m1", "abc")).toBeUndefined();
});

test("a request whose last subscriber leaves is dropped from the queue and the retries, and answered with plain text", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const first = renderer.request("m1", "a"), second = renderer.request("m1", "a"), other = renderer.request("m2", "b");
  first.cancel();
  first.cancel(); // once only
  expect(await settled(first.promise)).toBe("pending"); // someone still waits
  second.cancel();
  expect(await first.promise).toEqual({ plain: true });
  expect(renderer.cached("m1", "a")).toBeUndefined();
  ports[0]!.answer({ ready: true });
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "b" }]);
  // Timed out, waiting for its retry: leaving drops the retry too.
  elapse(150);
  expect(await settled(other.promise)).toBe("pending");
  other.cancel();
  expect(await other.promise).toEqual({ plain: true });
  void renderer.render("m3", "c");
  ports[1]!.answer({ ready: true });
  expect(ports[1]!.sent).toEqual([{ id: 2, text: "c" }]);
  ports[1]!.answer({ id: 2, nodes: tree("c") });
  expect(ports[1]!.sent).toHaveLength(1); // no abandoned retry runs after it
});

test("a message that times out after everyone left is not retried", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const left = renderer.request("m1", "slow");
  ports[0]!.answer({ ready: true });
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "slow" }]);
  left.cancel(); // in the worker already: it runs on
  elapse(150);
  expect(await left.promise).toEqual({ plain: true });
  expect(renderer.cached("m1", "slow")).toBeUndefined();
  void renderer.render("m2", "next");
  ports[1]!.answer({ ready: true });
  ports[1]!.answer({ id: 2, nodes: tree("next") });
  expect(ports[1]!.sent).toEqual([{ id: 2, text: "next" }]); // no retry of "slow" follows
});

test("the cache evicts what the page does not show as a tree before what it does", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, { ...OPTIONS, cacheEntries: 2 });
  const shown = renderer.register(markdownKey("a", "a")!, 0, () => {});
  for (const id of ["a", "b", "c"]) {
    const done = renderer.render(id, id);
    if (!ports[0]!.sent.length) ports[0]!.answer({ ready: true });
    ports[0]!.answer({ id: ports[0]!.sent.at(-1)!.id, nodes: tree(id) });
    await done;
    if (id === "a") shown.resize(2);
  }
  expect(["a", "b", "c"].map((id) => renderer.cached(id, id) !== undefined)).toEqual([true, false, true]);
  shown.release();
});

// The real worker (markdown-worker.ts), as the page runs it.
const real = (budgetMs = 150) => new MarkdownRenderer(
  () => new Worker(new URL("./markdown-worker.ts", import.meta.url).href, { type: "module" }) as unknown as MarkdownPort,
  { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  { ...MARKDOWN_RENDERER_OPTIONS, budgetMs },
);

test("with the real worker, what a parser is slow on or that grows too big ends as plain text, well within a second", async () => {
  const renderer = real();
  const inputs: Record<string, string> = {
    "stray [ then 64 KB": `[a${" x".repeat(32_000)}`,
    "prose with one [": `see [the docs ${"and some words here, ".repeat(3000)}`,
    "[a then <x": `[a${"<x".repeat(32_000)}`,
    "image openers then <x": `${"![".repeat(999)}a${"<x".repeat(31_000)}`,
    "footnote references": `${"[^a".repeat(999)}${" x".repeat(30_000)}`,
    "wide sparse table": `${"|a".repeat(7500)}\n${"|-".repeat(7500)}\n${"a\n".repeat(1990)}`,
    "setext headings": "a\n=\n".repeat(16_000),
    "lazy block quotes": "a\n> b\n".repeat(10_000),
    "deep list": `${"- ".repeat(6000)}x`,
  };
  try {
    for (const [name, text] of Object.entries(inputs)) {
      const started = performance.now();
      const result = await renderer.render(name, text);
      expect([name, result, performance.now() - started < 1000]).toEqual([name, { plain: true }, true]);
    }
  } finally {
    renderer.dispose();
  }
}, 30_000);

test("with the real worker, ordinary replies stay formatted, and entities cannot bring back hidden characters", async () => {
  const renderer = real(5000);
  const replies: Record<string, string> = {
    "fenced log": `\`\`\`\n${Array.from({ length: 150 }, (_, i) => `2026-12-20T10:00:${String(i % 60).padStart(2, "0")}Z INFO [worker_${i}] processed item_${i} in ${i * 3}ms <ok>`).join("\n")}\n\`\`\``,
    "snake_case Python": `\`\`\`python\n${Array.from({ length: 150 }, (_, i) => `def handle_item_${i}(some_value, other_value=None):\n    return [some_value * 2, other_value or {"key_${i}": True}]`).join("\n")}\n\`\`\``,
    JSON: `\`\`\`json\n${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item_${i}`, tags: ["a_b", "c"] })), null, 2)}\n\`\`\``,
    "long diff": `\`\`\`diff\n${Array.from({ length: 1100 }, (_, i) => (i % 3 === 0 ? `- old_line_${i} = [a, b]` : i % 3 === 1 ? `+ new_line_${i} = [a, b] * 2` : `  context_${i}`)).join("\n")}\n\`\`\``,
    "180-item report": `## Check report\n\n${Array.from({ length: 180 }, (_, i) => `- **Check ${i}:** \`src/module_${i}.ts\` passes`).join("\n")}`,
  };
  try {
    for (const [name, text] of Object.entries(replies)) {
      const result = await renderer.render(name, text);
      expect([name, "nodes" in result]).toEqual([name, true]);
      const tree = JSON.stringify(result);
      expect([name, name === "180-item report" ? tree.includes('"t":"b"') : tree.includes('"t":"pre"')]).toEqual([name, true]);
    }
    const spoofed = JSON.stringify(await renderer.render("bidi", "invoice&#x202E;fdp.exe a&ZeroWidthSpace;b"));
    expect(spoofed).toContain("⟨U+202E⟩");
    expect(spoofed).toContain("⟨U+200B⟩");
    expect(spoofed).not.toContain("‮");
  } finally {
    renderer.dispose();
  }
}, 30_000);
