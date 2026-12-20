import type { ChatNode } from "../src/core/chat-view";
import { markdownSafe } from "../src/core/markdown-safe";

export interface MarkdownRequest { id: number; text: string }
export type MarkdownAnswer = { ready: true } | { id: number; nodes: ChatNode[] } | { id: number; plain: true };
/** What the renderer needs of a Worker (a test gives a fake). */
export interface MarkdownPort {
  postMessage(message: MarkdownRequest): void;
  terminate(): void;
  onmessage: ((event: { data: MarkdownAnswer }) => void) | null;
}
export interface MarkdownTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
/** A rendered message: its nodes, or plain text (too long, past its budget, or failing). */
export type RenderedMarkdown = { nodes: ChatNode[] } | { plain: true };

const PLAIN: RenderedMarkdown = { plain: true };

/**
 * Renders bots' Markdown for the web chat in a Worker (markdown-worker.ts), one message at a time, so a message that
 * a parser is slow on can never hold up the page: past `budgetMs` the worker is stopped (and a fresh one started)
 * and the message shows as plain text; the worker itself gives up past its output budget (`MARKDOWN_BUDGET`). Text
 * over 64 KB is never sent (`markdownSafe`). Results are kept per message and text (`cached`), so the page's
 * polling never renders one again.
 */
export class MarkdownRenderer {
  private readonly cache = new Map<string, RenderedMarkdown>();
  private readonly waiting = new Map<string, Promise<RenderedMarkdown>>();
  private readonly queue: { key: string; text: string; done: (result: RenderedMarkdown) => void }[] = [];
  private worker?: { port: MarkdownPort; ready: boolean; timer?: unknown };
  private busy?: { id: number; key: string; done: (result: RenderedMarkdown) => void };
  private next = 0;

  constructor(
    private readonly spawn: () => MarkdownPort,
    private readonly timers: MarkdownTimers,
    private readonly options: { budgetMs: number; readyMs: number; cacheSize: number } = { budgetMs: 150, readyMs: 10_000, cacheSize: 500 },
  ) {}

  /** What `render` gave this message's text before, if anything. */
  cached(id: string, text: string): RenderedMarkdown | undefined {
    return this.cache.get(keyOf(id, text));
  }

  render(id: string, text: string): Promise<RenderedMarkdown> {
    const key = keyOf(id, text), known = this.cache.get(key);
    if (known) return Promise.resolve(known);
    if (!markdownSafe(text)) return Promise.resolve(this.keep(key, PLAIN));
    const pending = this.waiting.get(key);
    if (pending) return pending;
    const promise = new Promise<RenderedMarkdown>((done) => this.queue.push({ key, text, done }));
    this.waiting.set(key, promise);
    this.pump();
    return promise;
  }

  /** Stops the worker; what is waiting shows as plain text. */
  dispose(): void {
    this.stop();
    for (const job of this.queue.splice(0)) this.finish(job.key, job.done, PLAIN);
  }

  private pump(): void {
    if (this.busy || this.queue.length === 0) return;
    const worker = this.worker ?? this.start();
    if (!worker) {
      // No worker to be had (none named, none allowed): everything shows as plain text.
      for (const job of this.queue.splice(0)) this.finish(job.key, job.done, PLAIN);
      return;
    }
    if (!worker.ready) return;
    const job = this.queue.shift()!, id = ++this.next;
    this.busy = { id, key: job.key, done: job.done };
    worker.timer = this.timers.setTimeout(() => {
      // Too slow: stopped, and a fresh worker for what comes next.
      this.stop();
      this.settle(PLAIN);
      this.pump();
    }, this.options.budgetMs);
    worker.port.postMessage({ id, text: job.text });
  }

  private start(): MarkdownRenderer["worker"] {
    let port: MarkdownPort;
    try { port = this.spawn(); } catch { return undefined; }
    const worker: NonNullable<MarkdownRenderer["worker"]> = { port, ready: false };
    this.worker = worker;
    worker.timer = this.timers.setTimeout(() => {
      // A worker that never starts: what waits shows as plain text, and the next message tries a fresh one.
      if (this.worker !== worker) return;
      this.stop();
      const job = this.queue.shift();
      if (job) this.finish(job.key, job.done, PLAIN);
      this.pump();
    }, this.options.readyMs);
    port.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      if ("ready" in data) {
        this.timers.clearTimeout(worker.timer);
        worker.ready = true;
        this.pump();
        return;
      }
      if (data.id !== this.busy?.id) return;
      this.timers.clearTimeout(worker.timer);
      this.settle("nodes" in data ? { nodes: data.nodes } : PLAIN);
      this.pump();
    };
    return worker;
  }

  private stop(): void {
    if (!this.worker) return;
    this.timers.clearTimeout(this.worker.timer);
    this.worker.port.onmessage = null;
    this.worker.port.terminate();
    this.worker = undefined;
  }

  private settle(result: RenderedMarkdown): void {
    const busy = this.busy;
    this.busy = undefined;
    if (busy) this.finish(busy.key, busy.done, result);
  }

  private finish(key: string, done: (result: RenderedMarkdown) => void, result: RenderedMarkdown): void {
    this.waiting.delete(key);
    done(this.keep(key, result));
  }

  private keep(key: string, result: RenderedMarkdown): RenderedMarkdown {
    this.cache.delete(key);
    this.cache.set(key, result);
    if (this.cache.size > this.options.cacheSize) this.cache.delete(this.cache.keys().next().value!);
    return result;
  }
}

/** A message's cache key: its id, and its text's length and FNV-1a hash. */
function keyOf(id: string, text: string): string {
  let hash = 0x811C9DC5;
  for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return `${id}\u0000${text.length}\u0000${(hash >>> 0).toString(36)}`;
}

/** The renderer the page uses: the worker script the bundle names in the page (`<meta name="markdown-worker">`). */
export function pageMarkdownRenderer(): MarkdownRenderer {
  const url = document.querySelector<HTMLMetaElement>('meta[name="markdown-worker"]')?.content;
  return new MarkdownRenderer(
    () => {
      if (!url) throw new Error("the page names no Markdown worker");
      return new Worker(url, { type: "module" }) as unknown as MarkdownPort;
    },
    { setTimeout: (run, ms) => window.setTimeout(run, ms), clearTimeout: (handle) => window.clearTimeout(handle as number) },
  );
}
