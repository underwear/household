/**
 * What the chat's scrolling needs of its log: where it is scrolled to, how tall its content and its window are, and its
 * messages, each with where it is in the content (from the content's top, whatever the scroll) and how tall.
 */
export interface ScrollBox {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  /** Its messages (not the "Load earlier" button or a placeholder line), each once, in order. */
  items(): readonly { key: unknown; top: number; height: number }[];
}

/** How close to the end counts as there (px). */
const NEAR = 40;

/**
 * The chat log's scrolling, as the owner reads it:
 * - while the owner is at the newest message (and at the start), it keeps to it, whatever is added or grows later (a
 *   message's markdown rendered after it was laid out);
 * - once the owner scrolls up, it never moves them: what is added below or grows below stays below, and what grows or is
 *   loaded above (Load earlier, a message rendered later) keeps the first message they see where it was;
 * - scrolling back down to the end follows again.
 * Its own scrolls (`pinned`) never count as the owner's. `scrolled` is told every scroll event, `changed` every change
 * of the content (a render, a size).
 */
export class ChatScroll {
  /** The owner is at the newest message: what comes keeps them there. */
  following = true;
  /** Where it last scrolled the log itself: a scroll event there is its own. */
  private pinned: number | undefined;
  /** Where the log was at the last scroll event the owner made, to tell up from down. */
  private lastTop = 0;
  /** The first message the owner sees, and how far below the log's top it is. */
  private anchor: { key: unknown; offset: number } | undefined;

  constructor(private readonly box: ScrollBox) {}

  /** A scroll event: the owner's, unless it is where this last put the log. */
  scrolled(): void {
    const top = this.box.scrollTop;
    if (this.pinned !== undefined && Math.abs(top - this.pinned) < 1) { this.remember(); return; }
    this.pinned = undefined;
    const end = this.box.scrollHeight - this.box.clientHeight;
    if (top >= end - 1) this.following = true; // at the very end (a shrink that clamped it too)
    else if (top < this.lastTop - 0.5) this.following = false; // moved up: reading back
    else if (end - top < NEAR) this.following = true; // came back down near the end
    this.remember();
  }

  /** The content changed (rendered, grown, added to, an earlier page put in front): the owner kept where they were. */
  changed(): void {
    if (this.following) {
      this.set(this.box.scrollHeight);
    } else if (this.anchor) {
      const { key, offset } = this.anchor;
      const now = this.box.items().find((item) => item.key === key);
      if (now && Math.abs(now.top - offset - this.box.scrollTop) >= 1) this.set(now.top - offset);
    }
    this.remember();
  }

  private set(top: number): void {
    this.box.scrollTop = top;
    this.pinned = this.box.scrollTop;
  }

  private remember(): void {
    const top = this.box.scrollTop;
    this.lastTop = top;
    const first = this.box.items().find((item) => item.top + item.height > top);
    this.anchor = first ? { key: first.key, offset: first.top - top } : undefined;
  }
}

/** The log's own DOM as a `ScrollBox`: its children but the "Load earlier" button and placeholder lines. */
export function domScrollBox(log: HTMLElement): ScrollBox {
  return {
    get scrollTop() { return log.scrollTop; },
    set scrollTop(top: number) { log.scrollTop = top; },
    get scrollHeight() { return log.scrollHeight; },
    get clientHeight() { return log.clientHeight; },
    items: () => {
      const origin = log.getBoundingClientRect().top - log.scrollTop;
      return Array.from(log.children).filter((child) => !child.matches(".chat-earlier, .chat-empty")).map((child) => {
        const rect = child.getBoundingClientRect();
        return { key: child, top: rect.top - origin, height: rect.height };
      });
    },
  };
}
