import { randomUUID } from "node:crypto";

/*
 * Name fences across sign-in sources (p68-design.md §3.1): per key name, whichever source's, at most one operation at a
 * time that may write its sign-in or its key. Set synchronously, released by the operation's own fence (a late release
 * never lets a successor go). A second operation on a fenced name is refused in plain words, never queued.
 *
 * | Operation                          | Fence                          | Refused while                                  |
 * | sign-in begin                      | attempt (→ resetting → saving) | any other fence                                |
 * | reset (A2), removal                | resetting / removing           | saving, adding, startup, stuck; an attempt of another action is ended |
 * | commit                             | saving (from the attempt)      | —                                              |
 * | config add, paste, setup's adds    | adding                         | any other fence (a commit's own add passes by its permit) |
 * | start                              | startup                        | everything, until its operations resolved      |
 * | a save neither finished nor undone | stuck                          | everything, until a restart recovers it (M2)    |
 */

export type FenceKind = "attempt" | "saving" | "resetting" | "removing" | "adding" | "startup" | "stuck";

/** An operation's hold on a name: released by this very object. */
export interface Fence {
  readonly id: string;
  readonly name: string;
  kind: FenceKind;
  /** The source whose operation it is (a built-in source's device attempt included); none for core's own (an add, a removal). */
  readonly source?: string;
  /** In order of taking: a removal ends only attempts that began before it. */
  readonly seq: number;
  /** Called when another owner action ends this attempt (a removal): it ends what it runs, at once. */
  readonly ended?: () => void;
  /** The stuck fence an owner's repair took the name over from (round 3 #7): put back unless the repair is done. */
  readonly over?: Fence;
  /** The repair is done (the old data moved aside or removed): the stuck fence it took over is not put back. */
  repaired?: true;
}

/** What a fenced name is said as to whoever is refused. */
export function fencedWords(name: string, kind: FenceKind): string {
  switch (kind) {
    case "attempt": return `a sign-in of key '${name}' is under way: finish or cancel it first`;
    case "saving": return `key '${name}' is still being saved: try again in a moment`;
    case "resetting": return `key '${name}' is being signed in again: try again in a moment`;
    case "removing": return `key '${name}' is being removed: try again in a moment`;
    case "adding": return `key '${name}' is being added: try again in a moment`;
    case "startup": return `key '${name}' is still being checked as Household starts: try again in a moment`;
    case "stuck": return `key '${name}': its sign-in data is left from a save that could neither be finished nor undone: remove the key (house key rm ${name}) or sign it in again`;
  }
}

/** A commit's own key add, let through its own `saving` fence (§3.1's private permit). */
export interface FencePermit { readonly fence: Fence; readonly source: string; readonly name: string; readonly marker: string }

export class SigninFences {
  private readonly held = new Map<string, Fence>();
  private seq = 0;

  /** The fence on `name` now, if any. */
  of(name: string): Fence | undefined { return this.held.get(name); }

  /**
   * `kind` taken on `name` for an operation of `source` (none: core's own), or the words that refuse it. A removal or a
   * reset ends an attempt of another action first (its `ended`, synchronously), then takes the name.
   */
  take(name: string, kind: Exclude<FenceKind, "stuck">, options: { source?: string; ended?: () => void } = {}): Fence | { refused: string } {
    const there = this.held.get(name);
    // An owner's repair (a removal, or a sign-in that resets) may take over a stuck name: it is put back unless the
    // repair moves the old data aside or removes it (round 3 #7: no restart needed to repair).
    const repairs = there?.kind === "stuck" && (kind === "removing" || kind === "attempt");
    if (there && !repairs) {
      const ends = (kind === "removing" || kind === "resetting") && there.kind === "attempt";
      if (!ends) return { refused: fencedWords(name, there.kind) };
      this.held.delete(name);
      try { there.ended?.(); } catch { /* its end is its own; the name is taken all the same */ }
    }
    const over = repairs ? there : there?.over;
    const fence: Fence = { id: randomUUID(), name, kind, seq: ++this.seq, ...(options.source === undefined ? {} : { source: options.source }), ...(options.ended ? { ended: options.ended } : {}), ...(over ? { over } : {}) };
    this.held.set(name, fence);
    return fence;
  }

  /** Whether `fence` is still the one on its name. */
  holds(fence: Fence): boolean { return this.held.get(fence.name) === fence; }

  /** `fence` moves on to `kind` (an attempt to resetting, then saving): false when it no longer holds its name. */
  move(fence: Fence, kind: FenceKind): boolean {
    if (!this.holds(fence)) return false;
    fence.kind = kind;
    return true;
  }

  /** `fence` let go; a fence no longer on its name changes nothing (a late release never frees a successor). */
  release(fence: Fence): void {
    // A stuck save's name stays unavailable until a repair or a restart's recovery (M2), whoever lets its fence go.
    if (fence.kind === "stuck") return;
    if (this.held.get(fence.name) !== fence) return;
    if (fence.over && !fence.repaired) this.held.set(fence.name, fence.over);
    else this.held.delete(fence.name);
  }

  /** `fence`'s repair is done: a stuck fence it took over is not put back at its release. */
  repaired(fence: Fence): void { fence.repaired = true; }

  /** The words refusing a key add of `name` (`adding` or anything else), or undefined; `permit`: a commit's own add. */
  addRefusal(name: string, permit?: FencePermit): string | undefined {
    const there = this.held.get(name);
    if (!there) return undefined;
    if (permit && permit.fence === there && permit.name === name && permit.source === there.source && there.kind === "saving") return undefined;
    return fencedWords(name, there.kind);
  }

  /**
   * Why an operation of `source` on `name` must not go on (a built-in source's start and save, A9): a fence of another
   * source's operation or of core's own; its own source's attempt is not in its way.
   */
  foreignRefusal(name: string, source: string): string | undefined {
    const there = this.held.get(name);
    if (!there || there.source === source) return undefined;
    return fencedWords(name, there.kind);
  }

  /** Whether any fence of these kinds holds a name. */
  any(kinds: readonly FenceKind[]): boolean { return [...this.held.values()].some((fence) => kinds.includes(fence.kind)); }
}
