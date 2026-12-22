/**
 * The providers that are not working now: a connector, or a source of bots' tools, that failed on its own. One that
 * fails is marked here (degraded) with why, in the owner's words, and the others carry on; status, `house doctor` and
 * the admin's Connectors page show the marks. A reload that finds it working again clears its mark.
 *
 * A reason is a fixed phrase of what failed, never the error itself: what an error says may hold a secret or a value,
 * and goes only to the log, redacted.
 */
export interface ProviderTrouble {
  /** What is not working, in the owner's words: "connector Email", "bot tools (memory)". */
  what: string;
  /** Why, in the owner's words: what failed, and what that means for its bots. */
  reason: string;
}

/** A connector's mark, by its kind. */
export const connectorKey = (provider: string) => `connector:${provider}`;
/** A tool provider's mark, by its id (`ToolProvider.id`). */
export const toolsKey = (id: string) => `tools:${id}`;

export class ProviderHealth {
  private readonly marks = new Map<string, ProviderTrouble>();

  /** Marks `key` degraded (its reason replaced if it was already); true when it was working until now. */
  degrade(key: string, what: string, reason: string): boolean {
    const was = this.marks.has(key);
    this.marks.set(key, { what, reason });
    return !was;
  }

  /** Clears the mark of `key`: it works again. True when it had one. */
  recover(key: string): boolean {
    return this.marks.delete(key);
  }

  degraded(key: string): boolean {
    return this.marks.has(key);
  }

  /** Why `key` is not working now, or nothing while it works. */
  reason(key: string): string | undefined {
    return this.marks.get(key)?.reason;
  }

  /** Every provider not working now, in the order they were marked. */
  list(): ProviderTrouble[] {
    return [...this.marks.values()].map((trouble) => ({ ...trouble }));
  }
}

/** One line of status or `house doctor` on a provider not working now. */
export const troubleLine = ({ what, reason }: ProviderTrouble) => `${what}: not working: ${reason}`;
