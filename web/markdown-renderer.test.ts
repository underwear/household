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

test("the deadline: at 150 ms the worker is stopped and the message is plain text, not kept; tried once more when idle", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const slow = renderer.render("m1", "slow");
  ports[0]!.answer({ ready: true });
  elapse(149);
  expect(await settled(slow)).toBe("pending");
  elapse(1);
  expect(await slow).toEqual({ plain: true });
  expect(ports[0]!.terminated).toBe(true);
  ports[0]!.answer({ id: 1, nodes: tree("late") });
  expect(renderer.cached("m1", "slow")).toBeUndefined();
  // While something else waits it is not tried again.
  const other = renderer.render("m2", "other");
  expect(await renderer.render("m1", "slow")).toEqual({ plain: true });
  ports[1]!.answer({ ready: true });
  ports[1]!.answer({ id: 2, nodes: tree("other") });
  await other;
  // Idle: once more; slow again, it stays plain for good.
  const retry = renderer.render("m1", "slow");
  expect(ports[1]!.sent.at(-1)).toEqual({ id: 3, text: "slow" });
  elapse(150);
  expect(await retry).toEqual({ plain: true });
  expect(await renderer.render("m1", "slow")).toEqual({ plain: true });
  expect(renderer.cached("m1", "slow")).toEqual({ plain: true });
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

test("the page shows at most so many nodes as trees; what does not fit is plain until room is released", () => {
  const { spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, { ...OPTIONS, pageNodes: 100 });
  const first = renderer.mount(60)!;
  expect(first).toBeFunction();
  expect(renderer.mount(50)).toBeUndefined();
  const second = renderer.mount(40)!;
  first();
  first();
  expect(renderer.mount(60)).toBeFunction();
  second();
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
