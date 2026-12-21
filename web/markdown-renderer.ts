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
  /** The most nodes the page shows as trees at once (`register`); past them, messages show as plain text. */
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

type Job = { key: string; text: string; done: (result: RenderedMarkdown) => void; attempt: number };

/** An entry of the page as the page budget sees it (`MarkdownRenderer.register`). */
export interface PageEntry {
  /** Its tree's size once known; undefined while it has none (rendering, or plain). */
  resize(size: number | undefined): void;
  /** How many messages are newer than it (0: the newest). */
  reorder(recency: number): void;
  /** It left the page. */
  release(): void;
}
interface Registered { seq: number; key: string; recency: number; size?: number; granted: boolean; onGrant: (granted: boolean) => void }

/**
 * Renders bots' Markdown for the web chat in a Worker (markdown-worker.ts), one message at a time, newest first, so
 * a message a parser is slow on can never hold up the page:
 * - past `budgetMs` the worker is stopped; the message is tried once more when the renderer is idle, then shows as
 *   plain text for good (its `render` answers only then);
 * - the worker itself gives up past its output budget (`MARKDOWN_BUDGET`);
 * - text over 64 KB is never sent;
 * - a worker that fails to start or errors drains what waits to plain text; `spawnFailures` in a row without a
 *   finished message and the page shows plain text for good;
 * - results are cached per message and exact text, bounded by messages and by nodes;
 * - the page budget (`register`): entries are granted their trees newest first while they fit in `pageNodes`, and
 *   told whenever that changes.
 */
export class MarkdownRenderer {
  private readonly cache = new Map<string, { text: string; result: RenderedMarkdown }>();
  private cachedNodes = 0;
  private readonly waiting = new Map<string, { text: string; promise: Promise<RenderedMarkdown>; subscribers: number }>();
  private readonly queue: Job[] = [];
  private readonly retries: Job[] = [];
  private readonly entries = new Set<Registered>();
  private worker?: { port: MarkdownPort; ready: boolean; timer?: unknown };
  private busy?: { id: number; job: Job };
  private next = 0;
  private registered = 0;
  private failures = 0;
  private disposed = false;

  constructor(
    private readonly spawn: () => MarkdownPort,
    private readonly timers: MarkdownTimers,
    private readonly options: MarkdownRendererOptions = MARKDOWN_RENDERER_OPTIONS,
  ) {}

  /** What `render` gave this message's exact text before, if anything; plain text for text too long to render. */
  cached(id: string, text: string): RenderedMarkdown | undefined {
    const key = markdownKey(id, text);
    if (key === undefined) return PLAIN;
    const kept = this.cache.get(key);
    return kept?.text === text ? kept.result : undefined;
  }

  render(id: string, text: string): Promise<RenderedMarkdown> {
    return this.request(id, text).promise;
  }

  /**
   * `render`, for a subscriber that may leave (a body that unmounts): `cancel` says it no longer wants the answer.
   * When the last one leaves, a message still waiting (queued, or to be retried) is dropped and answered with plain
   * text; one already in the worker finishes, and is kept.
   */
  request(id: string, text: string): { promise: Promise<RenderedMarkdown>; cancel: () => void } {
    const key = markdownKey(id, text);
    const answered = (result: RenderedMarkdown) => ({ promise: Promise.resolve(result), cancel: () => {} });
    if (key === undefined || this.disposed || this.broken) return answered(PLAIN);
    const known = this.cached(id, text);
    if (known) return answered(known);
    let pending = this.waiting.get(key);
    if (pending?.text !== text) {
      const promise = new Promise<RenderedMarkdown>((done) => this.queue.push({ key, text, done, attempt: 1 }));
      pending = { text, promise, subscribers: 0 };
      this.waiting.set(key, pending);
      this.pump();
    }
    const subscribed = pending;
    subscribed.subscribers++;
    let left = false;
    return {
      promise: subscribed.promise,
      cancel: () => {
        if (left) return;
        left = true;
        if (--subscribed.subscribers > 0 || this.waiting.get(key) !== subscribed) return;
        for (const list of [this.queue, this.retries]) {
          const at = list.findIndex((job) => job.key === key && job.text === text);
          if (at !== -1) this.finish(list.splice(at, 1)[0]!, PLAIN, false);
        }
      },
    };
  }

  /**
   * An entry joins the page budget, plain until granted: `onGrant` is told (only) when its grant changes. Trees go
   * to the newest entries whose size is known, while they fit in `pageNodes`; an older one never takes room a newer
   * one is waiting for.
   */
  register(key: string, recency: number, onGrant: (granted: boolean) => void): PageEntry {
    const entry: Registered = { seq: ++this.registered, key, recency, granted: false, onGrant };
    this.entries.add(entry);
    return {
      resize: (size) => { if (this.entries.has(entry) && entry.size !== size) { entry.size = size; this.arbitrate(); } },
      reorder: (recency) => { if (this.entries.has(entry) && entry.recency !== recency) { entry.recency = recency; this.arbitrate(); } },
      release: () => { if (this.entries.delete(entry)) this.arbitrate(); },
    };
  }

  /** Stops the worker; what is waiting, and anything asked later, shows as plain text. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.drain();
  }

  private arbitrate(): void {
    let room = this.options.pageNodes, full = false;
    const changed: Registered[] = [];
    // Newest first; of two as new, the later to join.
    for (const entry of [...this.entries].sort((a, b) => a.recency - b.recency || b.seq - a.seq)) {
      let granted = false;
      if (entry.size !== undefined) {
        granted = !full && entry.size <= room;
        if (granted) room -= entry.size;
        else full = true;
      }
      if (granted !== entry.granted) { entry.granted = granted; changed.push(entry); }
    }
    for (const entry of changed) entry.onGrant(entry.granted);
  }

  private get broken(): boolean {
    return this.failures >= this.options.spawnFailures;
  }

  private pump(): void {
    if (this.busy || this.disposed) return;
    if (this.queue.length === 0 && this.retries.length === 0) return;
    if (this.broken) { this.drain(); return; }
    const worker = this.worker ?? this.start();
    if (!worker) { this.failed(); return; }
    if (!worker.ready) return;
    // The newest message first; a retry only when nothing else waits.
    const job = this.queue.pop() ?? this.retries.shift()!, id = ++this.next;
    this.busy = { id, job };
    worker.timer = this.timers.setTimeout(() => {
      // Too slow: stopped, and a fresh worker for what comes next. Tried once more when idle, then plain for good.
      this.stop();
      this.busy = undefined;
      // A retry only for a message someone still waits for.
      if (job.attempt === 1 && (this.waiting.get(job.key)?.subscribers ?? 0) > 0) this.retries.push({ ...job, attempt: 2 });
      else this.finish(job, PLAIN, job.attempt > 1);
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
        this.pump();
        return;
      }
      if (data.id !== this.busy?.id) return;
      this.timers.clearTimeout(worker.timer);
      // A worker counts as working once it finished a message, not when it says it is ready.
      this.failures = 0;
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
    for (const job of [...this.queue.splice(0), ...this.retries.splice(0)]) this.finish(job, PLAIN, false);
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
    if (this.waiting.get(job.key)?.text === job.text) this.waiting.delete(job.key);
    if (keep) this.keep(job.key, job.text, result);
    job.done(result);
  }

  private keep(key: string, text: string, result: RenderedMarkdown): void {
    const size = (each: RenderedMarkdown) => "nodes" in each ? each.size : 1;
    const old = this.cache.get(key);
    if (old) { this.cache.delete(key); this.cachedNodes -= size(old.result); }
    this.cache.set(key, { text, result });
    this.cachedNodes += size(result);
    // Past either bound the oldest go, first those the page does not show as trees; the newest always stays.
    const over = () => this.cache.size > this.options.cacheEntries || this.cachedNodes > this.options.cacheNodes;
    const shown = new Set([...this.entries].filter((entry) => entry.granted).map((entry) => entry.key));
    for (const spare of [true, false]) {
      for (const [oldest, value] of this.cache) {
        if (!over()) return;
        if (oldest === key || (spare && shown.has(oldest))) continue;
        this.cache.delete(oldest);
        this.cachedNodes -= size(value.result);
      }
    }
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
