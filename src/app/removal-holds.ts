/*
 * Names held for pending removals' decisions (p68-design.md §3.8, review M4): a record found at the start, or a removal
 * whose edit failed once its record was written. Each hold is scoped to the exact sources whose records hold the name:
 * a decision of another source never lets it go; the name is let go once every one of its sources is decided.
 */
export class RemovalHolds {
  private readonly holds = new Map<string, { waiting: Set<string>; deleted: boolean; done: ((deleted: boolean) => void)[] }>();

  /** Name `key` held until each of `sources` is decided; `done` hears whether any decided `deleted`. */
  hold(key: string, sources: readonly string[], done: (deleted: boolean) => void): void {
    const there = this.holds.get(key);
    if (there) { for (const source of sources) there.waiting.add(source); there.done.push(done); return; }
    this.holds.set(key, { waiting: new Set(sources), deleted: false, done: [done] });
  }

  /** Source `source`'s decision of `key`; resolves whether that let the name go. */
  decided(key: string, outcome: "kept" | "deleted", source: string): boolean {
    const hold = this.holds.get(key);
    if (!hold || !hold.waiting.delete(source)) return false;
    if (outcome === "deleted") hold.deleted = true;
    if (hold.waiting.size) return false;
    this.holds.delete(key);
    for (const done of hold.done) { try { done(hold.deleted); } catch { /* one listener's failure is never another's */ } }
    return true;
  }

  /** Whether `key` is held now. */
  has(key: string): boolean { return this.holds.has(key); }
}
