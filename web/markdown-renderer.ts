import type { ChatNode } from "../src/core/chat-view";
import { MAX_MARKDOWN } from "../src/core/markdown-safe";

export interface MarkdownRequest { id: number; text: string }
export type MarkdownAnswer = { ready: true } | { id: number; nodes: ChatNode[] } | { id: number; plain: true };
/** What the renderer needs of a Worker (a test gives a fake). */
export interface MarkdownPort {
  postMessage(message: MarkdownRequest): void;
  terminate(): void;
  onmessage: ((event: { data: MarkdownAnswer }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
}
export interface MarkdownTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
/** A rendered message: its nodes (`size` of them), or plain text (too long, past its budget, or failing). */
export type RenderedMarkdown = { nodes: ChatNode[]; size: number } | { plain: true };

export interface MarkdownRendererOptions {
  /** How long one message may take in the worker. */
  budgetMs: number;
  /** How long a worker may take to start. */
  readyMs: number;
  /** The most messages, and nodes in all, the cache keeps. */
  cacheEntries: number;
  cacheNodes: number;
  /** The most nodes the page shows as trees at once (`mount`); past them, messages show as plain text. */
  pageNodes: number;
  /** Workers that fail to start (or error) in a row before the page gives up on them for good. */
  spawnFailures: number;
}
export const MARKDOWN_RENDERER_OPTIONS: MarkdownRendererOptions = { budgetMs: 150, readyMs: 10_000, cacheEntries: 500, cacheNodes: 100_000, pageNodes: 60_000, spawnFailures: 2 };

const PLAIN: RenderedMarkdown = { plain: true };

/** A message's key: its id, and its text's length and FNV-1a hash; none for text too long to render (never hashed). */
export function markdownKey(id: string, text: string): string | undefined {
  if (text.length > MAX_MARKDOWN) return undefined;
  let hash = 0x811C9DC5;
  for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return `${id}\u0000${text.length}\u0000${(hash >>> 0).toString(36)}`;
}

type Job = { key: string; text: string; done: (result: RenderedMarkdown) => void };

/**
 * Renders bots' Markdown for the web chat in a Worker (markdown-worker.ts), one message at a time, newest first, so
 * a message a parser is slow on can never hold up the page:
 * - past `budgetMs` the worker is stopped and the message shows as plain text; it is tried once more when the
 *   renderer is idle, then stays plain;
 * - the worker itself gives up past its output budget (`MARKDOWN_BUDGET`);
 * - text over 64 KB is never sent;
 * - a worker that fails to start or errors drains what waits to plain text; after `spawnFailures` in a row the page
 *   shows plain text for good;
 * - results are cached per message and text (`markdownKey`), bounded by messages and by nodes;
 * - `mount` keeps the page's trees under `pageNodes` in all.
 */
export class MarkdownRenderer {
  private readonly cache = new Map<string, RenderedMarkdown>();
  private cachedNodes = 0;
  private readonly waiting = new Map<string, Promise<RenderedMarkdown>>();
  private readonly queue: Job[] = [];
  private readonly timeouts = new Map<string, number>();
  private worker?: { port: MarkdownPort; ready: boolean; timer?: unknown };
  private busy?: { id: number; job: Job };
  private next = 0;
  private failures = 0;
  private mountedNodes = 0;
  private disposed = false;

  constructor(
    private readonly spawn: () => MarkdownPort,
    private readonly timers: MarkdownTimers,
    private readonly options: MarkdownRendererOptions = MARKDOWN_RENDERER_OPTIONS,
  ) {}

  /** What `render` gave this message's text before, if anything; plain text for text too long to render. */
  cached(id: string, text: string): RenderedMarkdown | undefined {
    const key = markdownKey(id, text);
    return key === undefined ? PLAIN : this.cache.get(key);
  }

  render(id: string, text: string): Promise<RenderedMarkdown> {
    const key = markdownKey(id, text);
    if (key === undefined || this.disposed || this.broken) return Promise.resolve(PLAIN);
    const known = this.cache.get(key);
    if (known) return Promise.resolve(known);
    const pending = this.waiting.get(key);
    if (pending) return pending;
    const timedOut = this.timeouts.get(key) ?? 0;
    if (timedOut >= 2) return Promise.resolve(this.keep(key, PLAIN));
    // Slow once: tried again only when nothing else waits.
    if (timedOut === 1 && (this.busy || this.queue.length > 0)) return Promise.resolve(PLAIN);
    const promise = new Promise<RenderedMarkdown>((done) => this.queue.push({ key, text, done }));
    this.waiting.set(key, promise);
    this.pump();
    return promise;
  }

  /**
   * Room for a tree of `size` nodes on the page: a release to call when it leaves the page, or undefined when the
   * page already shows its most (`pageNodes`) and this message should show as plain text.
   */
  mount(size: number): (() => void) | undefined {
    if (this.mountedNodes + size > this.options.pageNodes) return undefined;
    this.mountedNodes += size;
    let released = false;
    return () => { if (!released) { released = true; this.mountedNodes -= size; } };
  }

  /** Stops the worker; what is waiting, and anything asked later, shows as plain text. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.drain();
  }

  private get broken(): boolean {
    return this.failures >= this.options.spawnFailures;
  }

  private pump(): void {
    if (this.busy || this.queue.length === 0 || this.disposed) return;
    if (this.broken) { this.drain(); return; }
    const worker = this.worker ?? this.start();
    if (!worker) { this.failed(); return; }
    if (!worker.ready) return;
    const job = this.queue.pop()!, id = ++this.next;
    this.busy = { id, job };
    worker.timer = this.timers.setTimeout(() => {
      // Too slow: stopped, not kept as plain (once more when idle), and a fresh worker for what comes next.
      this.stop();
      this.timeouts.set(job.key, (this.timeouts.get(job.key) ?? 0) + 1);
      this.settle(PLAIN, false);
      this.pump();
    }, this.options.budgetMs);
    worker.port.postMessage({ id, text: job.text });
  }

  private start(): MarkdownRenderer["worker"] {
    let port: MarkdownPort;
    try { port = this.spawn(); } catch { return undefined; }
    const worker: NonNullable<MarkdownRenderer["worker"]> = { port, ready: false };
    this.worker = worker;
    worker.timer = this.timers.setTimeout(() => { if (this.worker === worker) this.failed(); }, this.options.readyMs);
    const error = () => { if (this.worker === worker) this.failed(); };
    port.onerror = error;
    port.onmessageerror = error;
    port.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      if ("ready" in data) {
        this.timers.clearTimeout(worker.timer);
        worker.ready = true;
        this.failures = 0;
        this.pump();
        return;
      }
      if (data.id !== this.busy?.id) return;
      this.timers.clearTimeout(worker.timer);
      this.settle("nodes" in data ? { nodes: data.nodes, size: count(data.nodes) } : PLAIN, true);
      this.pump();
    };
    return worker;
  }

  /** The worker did not start, or errored: stopped, what waits shows as plain text, and one more failure counted. */
  private failed(): void {
    this.stop();
    this.failures++;
    this.drain();
  }

  /** What waits, and the message in the worker, answered with plain text (not kept: it is no fault of theirs). */
  private drain(): void {
    this.settle(PLAIN, false);
    for (const job of this.queue.splice(0)) this.finish(job, PLAIN, false);
  }

  private stop(): void {
    if (!this.worker) return;
    const { port, timer } = this.worker;
    this.timers.clearTimeout(timer);
    port.onmessage = null;
    port.onerror = null;
    port.onmessageerror = null;
    port.terminate();
    this.worker = undefined;
  }

  private settle(result: RenderedMarkdown, keep: boolean): void {
    const busy = this.busy;
    this.busy = undefined;
    if (busy) this.finish(busy.job, result, keep);
  }

  private finish(job: Job, result: RenderedMarkdown, keep: boolean): void {
    this.waiting.delete(job.key);
    job.done(keep ? this.keep(job.key, result) : result);
  }

  private keep(key: string, result: RenderedMarkdown): RenderedMarkdown {
    const size = (each: RenderedMarkdown) => "nodes" in each ? each.size : 1;
    const old = this.cache.get(key);
    if (old) { this.cache.delete(key); this.cachedNodes -= size(old); }
    this.cache.set(key, result);
    this.cachedNodes += size(result);
    // The oldest go first, past either bound; the newest always stays.
    for (const [oldest, value] of this.cache) {
      if (oldest === key || (this.cache.size <= this.options.cacheEntries && this.cachedNodes <= this.options.cacheNodes)) break;
      this.cache.delete(oldest);
      this.cachedNodes -= size(value);
    }
    return result;
  }
}

/** How many nodes a tree has. */
function count(nodes: readonly ChatNode[]): number {
  let total = 0;
  for (const node of nodes) total += 1 + ("c" in node ? count(node.c) : 0);
  return total;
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
