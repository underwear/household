/*
 * What a plugin marks for redaction (`ctx.secrets.mark`, p4-design.md §2.4, M12): keyed slots, so a token that rotates
 * replaces its slot's value instead of piling up. The value replaced stays redacted until its expiry (when the plugin
 * gave one), else for an hour: a replaced access token is still valid that long. Beyond `SLOT_MAX` live slots the one
 * marked longest ago goes first (kept like a replaced one), so the current tokens of a busy plugin, always the most
 * recently marked, are redacted for any uptime. A mark never fails. Pure: the time is given.
 */

/** Values shorter than this are not marked: taking out every short match would garble the text. */
export const SLOT_MIN_CHARS = 8;
/** The most live slots one plugin keeps. */
export const SLOT_MAX = 10_000;
/** How long a replaced value stays redacted when its expiry was not given. */
export const SLOT_RETIRED_MS = 60 * 60_000;
/** The most replaced values one plugin keeps redacted at once (the oldest goes first). */
export const RETIRED_MAX = 10_000;
/** The longest slot name kept (longer ones are cut, so a name never grows the memory). */
const SLOT_NAME_MAX = 200;

interface Marked { value: string; expiresAt?: number }

export class SecretSlots {
  /** By slot, in the order they were last marked (a Map keeps it): the first is marked longest ago. */
  private readonly live = new Map<string, Marked>();
  /** Values replaced or evicted, each with when it stops being redacted, oldest first. */
  private readonly retired: { value: string; until: number }[] = [];
  /** Changes with every mark that changes what is redacted (a redactor built of `values` stays good until then). */
  private changes = 0;

  constructor(private readonly now: () => number, private readonly limits: { slots?: number; retired?: number; retiredMs?: number } = {}) {}

  /** `value` is `slot`'s now; its old value retired. Ignored when too short or not text; never throws. */
  mark(slot: unknown, value: unknown, expiresAt?: unknown): void {
    if (typeof value !== "string" || value.length < SLOT_MIN_CHARS) return;
    const name = String(slot).slice(0, SLOT_NAME_MAX);
    const expiry = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
    const old = this.live.get(name);
    this.live.delete(name);
    this.live.set(name, { value, ...(expiry === undefined ? {} : { expiresAt: expiry }) });
    if (old?.value === value) return;
    if (old) this.retire(old);
    for (const [oldest, marked] of this.live) {
      if (this.live.size <= (this.limits.slots ?? SLOT_MAX)) break;
      this.live.delete(oldest);
      this.retire(marked);
    }
    this.changes++;
  }

  private retire(marked: Marked): void {
    const at = this.now();
    const until = marked.expiresAt ?? at + (this.limits.retiredMs ?? SLOT_RETIRED_MS);
    if (until <= at) return;
    this.retired.push({ value: marked.value, until });
    while (this.retired.length > (this.limits.retired ?? RETIRED_MAX)) this.retired.shift();
  }

  /** What a version of `values` is: the same until a mark changes it or a retired value lapses. */
  version(): number {
    this.prune();
    return this.changes;
  }

  /** Every value redacted now: the live slots' and those replaced but not yet lapsed. */
  values(): string[] {
    this.prune();
    return [...[...this.live.values()].map((marked) => marked.value), ...this.retired.map((each) => each.value)];
  }

  private prune(): void {
    const at = this.now();
    const before = this.retired.length;
    for (let index = this.retired.length - 1; index >= 0; index--) if (this.retired[index]!.until <= at) this.retired.splice(index, 1);
    if (this.retired.length !== before) this.changes++;
  }
}
