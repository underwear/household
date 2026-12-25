/*
 * What a plugin marks for redaction (`ctx.secrets.mark`, p4-design.md §2.4, M12): keyed slots, so a token that rotates
 * replaces its slot's value instead of piling up. The value replaced stays redacted until its expiry (when the plugin
 * gave one), else for an hour: a replaced access token is still valid that long. Beyond `SLOT_MAX` live slots, or
 * `SLOTS_MAX_BYTES` in all, the one marked longest ago goes first (kept like a replaced one while room allows), so the
 * current tokens of a busy plugin, always the most recently marked, are redacted for any uptime. Values Household
 * itself marks for a plugin (its host environment values) are pinned: never replaced by a slot, never evicted. A mark
 * never fails. Pure: the time, and how a slot's name is keyed (a digest of the whole name), are given.
 */

/** Values shorter than this are not marked: taking out every short match would garble the text. */
export const SLOT_MIN_CHARS = 8;
/** The most of one value kept (its first characters): a longer one is no token, and redacting its start suffices. */
export const SLOT_VALUE_MAX = 16 * 1024;
/** The most live slots one plugin keeps. */
export const SLOT_MAX = 10_000;
/**
 * The most characters one plugin's live values hold, and, apart, its replaced ones (pinned ones aside). Past the live
 * bound the slot marked longest ago is retired (still redacted, for its retirement time); past the replaced bound the
 * oldest replaced value goes. A live slot is never dropped outright.
 */
export const SLOTS_MAX_BYTES = 4 * 1024 * 1024;
/** How long a replaced value stays redacted when its expiry was not given. */
export const SLOT_RETIRED_MS = 60 * 60_000;
/** The most replaced values one plugin keeps redacted at once (the oldest goes first). */
export const RETIRED_MAX = 10_000;

interface Marked { value: string; expiresAt?: number }

export interface SlotLimits { slots?: number; retired?: number; retiredMs?: number; bytes?: number }

export class SecretSlots {
  /** By slot key, in the order they were last marked (a Map keeps it): the first is marked longest ago. */
  private readonly live = new Map<string, Marked>();
  /** Values replaced or evicted, each with when it stops being redacted, oldest first. */
  private readonly retired: { value: string; until: number }[] = [];
  /** Values Household marked for the plugin: never evicted, never replaced by a slot of the plugin's. */
  private readonly pinned = new Map<string, string>();
  /** Characters the live values hold, and the replaced ones. */
  private liveBytes = 0;
  private retiredBytes = 0;
  /** Changes with every change of what is redacted (a redactor built of `values` stays good until then). */
  private changes = 0;

  /** `keyOf`: a slot's key from its whole name (a digest, so no two names share one and a long name costs nothing). */
  constructor(private readonly now: () => number, private readonly limits: SlotLimits = {}, private readonly keyOf: (name: string) => string = (name) => name) {}

  /** `value` is `slot`'s now; its old value retired. Ignored when too short or not text; never throws. */
  mark(slot: unknown, value: unknown, expiresAt?: unknown): void {
    if (typeof value !== "string" || value.length < SLOT_MIN_CHARS) return;
    let key: string;
    try { key = this.keyOf(String(slot)); } catch { return; }
    const kept = value.slice(0, SLOT_VALUE_MAX);
    const expiry = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
    const old = this.live.get(key);
    if (old) { this.live.delete(key); this.liveBytes -= old.value.length; }
    this.live.set(key, { value: kept, ...(expiry === undefined ? {} : { expiresAt: expiry }) });
    this.liveBytes += kept.length;
    if (old?.value === kept) return;
    if (old) this.retire(old);
    this.trim();
    this.changes++;
  }

  /**
   * `slot` let go (a value Household marked for a flow that is over): its value is retired, redacted for its retirement
   * time still, then dropped. Nothing for a slot not held; never throws.
   */
  release(slot: unknown): void {
    let key: string;
    try { key = this.keyOf(String(slot)); } catch { return; }
    const old = this.live.get(key);
    if (!old) return;
    this.live.delete(key);
    this.liveBytes -= old.value.length;
    this.retire(old);
    this.trim();
    this.changes++;
  }

  /** A value Household marks for the plugin under `name` (its host environment's): redacted for as long as it is held. */
  pin(name: string, value: string): void {
    if (value.length < SLOT_MIN_CHARS || this.pinned.get(name) === value) return;
    this.pinned.set(name, value.slice(0, SLOT_VALUE_MAX));
    this.changes++;
  }

  private retire(marked: Marked): void {
    const at = this.now();
    const until = marked.expiresAt ?? at + (this.limits.retiredMs ?? SLOT_RETIRED_MS);
    if (until <= at) return;
    this.retired.push({ value: marked.value, until });
    this.retiredBytes += marked.value.length;
  }

  /**
   * Within the bounds: past the live slots' count or characters, the slot marked longest ago is retired (redacted on,
   * for its retirement time), never dropped; past the replaced values' count or characters, the oldest of those goes.
   */
  private trim(): void {
    const slots = this.limits.slots ?? SLOT_MAX, bytes = this.limits.bytes ?? SLOTS_MAX_BYTES, retired = this.limits.retired ?? RETIRED_MAX;
    for (const [oldest, marked] of this.live) {
      if (this.live.size <= slots && (this.liveBytes <= bytes || this.live.size <= 1)) break;
      this.live.delete(oldest);
      this.liveBytes -= marked.value.length;
      this.retire(marked);
    }
    while (this.retired.length > retired || (this.retiredBytes > bytes && this.retired.length > 0)) this.retiredBytes -= this.retired.shift()!.value.length;
  }

  /** What a version of `values` is: the same until a mark changes it or a retired value lapses. */
  version(): number {
    this.prune();
    return this.changes;
  }

  /** Every value redacted now: the pinned ones, the live slots' and those replaced but not yet lapsed. */
  values(): string[] {
    this.prune();
    return [...this.pinned.values(), ...[...this.live.values()].map((marked) => marked.value), ...this.retired.map((each) => each.value)];
  }

  private prune(): void {
    const at = this.now();
    if (!this.retired.some((each) => each.until <= at)) return;
    const kept = this.retired.filter((each) => each.until > at);
    for (const lapsed of this.retired) if (lapsed.until <= at) this.retiredBytes -= lapsed.value.length;
    this.retired.splice(0, this.retired.length, ...kept);
    this.changes++;
  }
}
