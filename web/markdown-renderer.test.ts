import { expect, test } from "bun:test";
import { MarkdownRenderer, type MarkdownAnswer, type MarkdownPort, type MarkdownRequest } from "./markdown-renderer";

/** A worker that answers only when told to, and timers that run only when told to. */
function fakes() {
  const ports: (MarkdownPort & { sent: MarkdownRequest[]; terminated: boolean; answer(message: MarkdownAnswer): void })[] = [];
  const timers = new Map<number, { run: () => void; ms: number }>();
  let next = 0;
  const spawn = () => {
    const port = {
      sent: [] as MarkdownRequest[], terminated: false, onmessage: null as MarkdownPort["onmessage"],
      postMessage(message: MarkdownRequest) { port.sent.push(message); },
      terminate() { port.terminated = true; },
      answer(message: MarkdownAnswer) { port.onmessage?.({ data: message }); },
    };
    ports.push(port);
    return port;
  };
  const clock = {
    setTimeout: (run: () => void, ms: number) => { timers.set(++next, { run, ms }); return next; },
    clearTimeout: (handle: unknown) => { timers.delete(handle as number); },
  };
  /** Runs the timers set for `ms`. */
  const elapse = (ms: number) => { for (const [handle, timer] of [...timers]) if (timer.ms === ms) { timers.delete(handle); timer.run(); } };
  return { ports, spawn, clock, elapse };
}
const OPTIONS = { budgetMs: 150, readyMs: 10_000, cacheSize: 3 };
const nodes = (v: string) => ({ nodes: [{ t: "p" as const, c: [{ t: "text" as const, v }] }] });

test("one message at a time, once the worker is ready; answers are kept per message and text", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const first = renderer.render("m1", "**a**"), second = renderer.render("m2", "b"), again = renderer.render("m1", "**a**");
  expect(ports).toHaveLength(1);
  expect(ports[0]!.sent).toEqual([]);
  ports[0]!.answer({ ready: true });
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "**a**" }]);
  ports[0]!.answer({ id: 1, ...nodes("a") });
  expect(await first).toEqual(nodes("a"));
  expect(await again).toEqual(nodes("a"));
  expect(ports[0]!.sent).toEqual([{ id: 1, text: "**a**" }, { id: 2, text: "b" }]);
  ports[0]!.answer({ id: 2, plain: true });
  expect(await second).toEqual({ plain: true });
  // Polling renders nothing again; an edited text is a new message.
  expect(renderer.cached("m1", "**a**")).toEqual(nodes("a"));
  void renderer.render("m1", "**a**");
  expect(ports[0]!.sent).toHaveLength(2);
  void renderer.render("m1", "**a** edited");
  expect(ports[0]!.sent).toHaveLength(3);
});

test("past its time budget the worker is stopped, the message is plain text, and a fresh worker takes the next", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  const slow = renderer.render("m1", "[a x x x"), next = renderer.render("m2", "ok");
  ports[0]!.answer({ ready: true });
  elapse(150);
  expect(await slow).toEqual({ plain: true });
  expect(ports[0]!.terminated).toBe(true);
  // A late answer from the stopped worker changes nothing.
  ports[0]!.answer({ id: 1, ...nodes("late") });
  expect(renderer.cached("m1", "[a x x x")).toEqual({ plain: true });
  expect(ports).toHaveLength(2);
  ports[1]!.answer({ ready: true });
  expect(ports[1]!.sent).toEqual([{ id: 2, text: "ok" }]);
  ports[1]!.answer({ id: 2, ...nodes("ok") });
  expect(await next).toEqual(nodes("ok"));
});

test("text over 64 KB, a worker that never starts or cannot be made: plain text", async () => {
  const { ports, spawn, clock, elapse } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  expect(await renderer.render("big", "x".repeat(64 * 1024 + 1))).toEqual({ plain: true });
  expect(ports).toHaveLength(0);
  const waiting = renderer.render("m1", "a");
  elapse(10_000);
  expect(await waiting).toEqual({ plain: true });
  expect(ports[0]!.terminated).toBe(true);
  const none = new MarkdownRenderer(() => { throw new Error("no worker"); }, clock, OPTIONS);
  expect(await none.render("m1", "a")).toEqual({ plain: true });
});

test("the cache keeps the most recent messages only", async () => {
  const { ports, spawn, clock } = fakes();
  const renderer = new MarkdownRenderer(spawn, clock, OPTIONS);
  for (const id of ["a", "b", "c", "d"]) {
    const done = renderer.render(id, id);
    if (ports[0] && ports[0].sent.length === 0) ports[0].answer({ ready: true });
    ports[0]!.answer({ id: ports[0]!.sent.at(-1)!.id, ...nodes(id) });
    await done;
  }
  expect(renderer.cached("a", "a")).toBeUndefined();
  expect(renderer.cached("d", "d")).toEqual(nodes("d"));
});

// The real worker (markdown-worker.ts), as the page runs it.
const real = () => new MarkdownRenderer(
  () => new Worker(new URL("./markdown-worker.ts", import.meta.url).href, { type: "module" }) as unknown as MarkdownPort,
  { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
);

test("what a parser is slow on, or that grows too big, ends as plain text within about 300 ms", async () => {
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
      await renderer.render(`warm-${name}`, "warm"); // a worker ready, as one is while the page is open
      const started = performance.now();
      const result = await renderer.render(name, text);
      expect([name, result, performance.now() - started < 300]).toEqual([name, { plain: true }, true]);
    }
  } finally {
    renderer.dispose();
  }
}, 30_000);

test("ordinary replies stay formatted", async () => {
  const renderer = real();
  const replies: Record<string, string> = {
    "fenced log": `\`\`\`\n${Array.from({ length: 150 }, (_, i) => `2026-12-20T10:00:${String(i % 60).padStart(2, "0")}Z INFO [worker_${i}] processed item_${i} in ${i * 3}ms <ok>`).join("\n")}\n\`\`\``,
    "snake_case Python": `\`\`\`python\n${Array.from({ length: 150 }, (_, i) => `def handle_item_${i}(some_value, other_value=None):\n    return [some_value * 2, other_value or {"key_${i}": True}]`).join("\n")}\n\`\`\``,
    JSON: `\`\`\`json\n${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item_${i}`, tags: ["a_b", "c"] })), null, 2)}\n\`\`\``,
    "long diff": `\`\`\`diff\n${Array.from({ length: 1100 }, (_, i) => (i % 3 === 0 ? `- old_line_${i} = [a, b]` : i % 3 === 1 ? `+ new_line_${i} = [a, b] * 2` : `  context_${i}`)).join("\n")}\n\`\`\``,
    "180-item report": `## Check report\n\n${Array.from({ length: 180 }, (_, i) => `- **Check ${i}:** \`src/module_${i}.ts\` passes; see _notes_ for [details](https://example.com/${i})`).join("\n")}`,
  };
  try {
    for (const [name, text] of Object.entries(replies)) {
      const result = await renderer.render(name, text);
      expect([name, "nodes" in result]).toEqual([name, true]);
      const tree = JSON.stringify(result);
      expect([name, name === "180-item report" ? tree.includes('"t":"b"') && tree.includes('"t":"a"') : tree.includes('"t":"pre"')]).toEqual([name, true]);
    }
  } finally {
    renderer.dispose();
  }
}, 30_000);
