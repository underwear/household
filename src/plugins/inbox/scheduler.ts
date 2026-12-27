import { createHash, randomUUID } from "node:crypto";
import type { InboxCheck, InboxEnvelope, InboxItem, PluginInboxes, PluginKv } from "../../plugin-api/index.ts";
import type { Journal } from "./journal.ts";
import { readState, stateKey, wireItem, type InboxState } from "./state.ts";

/*
 * The inboxes' poll loop (p5-design.md §4.3), as Household ran it before inboxes were a plugin, byte for byte in what it
 * keeps: which inboxes are due, each check's poll, the events' ids, the queue of events to post and deliver, the
 * operational notices, the backoff. Everything that carries a decision is Household's, through `ctx.inbox`: which inboxes
 * there are (envelopes only, never a source's field), whether a check may run now and for which incarnation (`check`),
 * the read (masked), the save (bound to that incarnation), the audience, the post and the delivery (their sender, trust
 * and frame). Source progress and pending delivery are saved before any chat or VM work.
 */

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** What a failed check says when nothing more particular may be said (it names nothing of the source). */
export const GENERIC_FAILURE = "Check or delivery failed. Verify credentials, source format, channel and bot placement; pending events will retry.";

/** A poll's refusal, in Household's words (masked; fit for the owner and the bots alike). */
class PollFailed extends Error {}

export interface SchedulerDeps {
  inbox: PluginInboxes;
  kv: Pick<PluginKv, "get">;
  journal?: Journal;
  now(): number;
}

export class InboxScheduler {
  /** The checks of this loop Household admitted and are under way, by inbox: at most four at once, as before. */
  private readonly running = new Set<string>();

  constructor(private readonly deps: SchedulerDeps) {}

  /** The inbox as it is now (its envelope), if a running workspace with inboxes on has it. */
  private envelope(house: string, name: string): InboxEnvelope | undefined {
    return this.deps.inbox.list(house).find((each) => each.name === name);
  }

  /** Its state, by core's fingerprint of its source now; none while no one describes its kind (what is kept is left alone). */
  private due(house: string, envelope: InboxEnvelope): boolean {
    if (envelope.fingerprint === null) return false;
    return readState(this.deps.kv, house, envelope.name, envelope.fingerprint).nextCheck <= this.deps.now();
  }

  /**
   * One tick (each second): every inbox due is checked, at most four at once. One Household does not admit now (waiting
   * for its bot, being edited, its source unavailable) is passed over without an error or a backoff, as before.
   */
  tick(): void {
    for (const house of this.deps.inbox.houses()) for (const envelope of this.deps.inbox.list(house)) {
      if (this.running.size >= 4) return;
      const key = stateKey(house, envelope.name);
      if (!envelope.enabled || envelope.generation === undefined || !envelope.available || this.running.has(key)) continue;
      let due: boolean;
      try { due = this.due(house, envelope); } catch { continue; }
      if (due) void this.run(house, envelope.name).catch(() => {});
    }
  }

  /** One check of inbox `name` now (a tick's, or the owner's "Check now"): refused in Household's words when it may not run. */
  async run(house: string, name: string): Promise<void> {
    const key = stateKey(house, name);
    // Counted only once Household admitted it (synchronously, as the check starts): one refused (waiting for its bot,
    // already checked by another run) takes no slot and clears no other run's (P5.6 review M1).
    await this.deps.inbox.check(house, name, async (check) => {
      this.running.add(key);
      try {
        await this.checkWith(house, name, check);
      } finally {
        this.running.delete(key);
      }
    });
  }

  /** The check itself, within Household's admission: everything it saves, posts and delivers is for `check.generation`. */
  private async checkWith(house: string, name: string, check: InboxCheck): Promise<void> {
    const { inbox, journal } = this.deps;
    const envelope = this.envelope(house, name);
    if (!envelope) throw new Error("Inbox not found");
    const state = readState(this.deps.kv, house, name, check.fingerprint);
    const generation = check.generation;
    // Retired while it runs (removed, or made again): its incarnation is no longer live, and nothing is written (false).
    const save = () => inbox.save(house, name, generation, JSON.stringify(state));
    const current = () => {
      check.signal.throwIfAborted();
      const now = this.envelope(house, name);
      // Its incarnation no longer live (removed, made again): nothing more of it goes out.
      if (now?.generation !== generation) throw new Error("Inbox removed or made again during poll");
      if (JSON.stringify(now) !== JSON.stringify(envelope)) throw new Error("Inbox changed during poll");
    };
    try {
      state.lastCheck = new Date(this.deps.now()).toISOString();
      save();
      // Drain first: a failed channel cannot consume unbounded source pages.
      await this.drain(house, envelope, state, save, current, generation);
      current();
      // Through Household's seam: its provider called with its own source alone, every item it gives masked (§3.7 b).
      let result;
      try { result = await inbox.poll(house, name, state.cursor, check.signal); } catch (error) { throw new PollFailed(error instanceof Error ? error.message : GENERIC_FAILURE); }
      current();
      const baseline = !state.initialized && envelope.initial === "new" && !result.baselineHandled;
      const seen = new Set(state.seen);
      // Recorded in the journal only once the state that queues them is saved (H3): never a history row without its
      // pending delivery, its seen id and the cursor past it.
      const received: { item: InboxItem; at: number; pets: string[] }[] = [];
      for (const raw of result.items) {
        // Its id is its incarnation's (the generation, its source's fingerprint, the source's own id): what a removed
        // inbox of the same id posted, queued or withdrew is never taken for it. An incarnation the upgrade gave an inbox
        // that went on keeps the ids it had (the fingerprint and the source's id alone): never one posted again.
        const id = check.legacyIds ? hash([state.fingerprint, raw.id]) : hash([generation, state.fingerprint, raw.id]);
        if (seen.has(id)) continue;
        seen.add(id);
        if (baseline) continue;
        // Masked as the seam took it in: masking it again would change nothing. Source ids never reach a VM.
        const item = { ...raw, id };
        const at = this.deps.now();
        const pets = inbox.audience(house, name);
        received.push({ item, at, pets });
        state.pending.push({ receivedAt: new Date(at).toISOString(), item, channel: envelope.channel, pets, delivery: envelope.delivery, delivered: [] });
        state.recent.unshift({ id, title: item.title, at: new Date(this.deps.now()).toISOString(), status: "queued" });
      }
      state.seen = [...seen].slice(-5000);
      state.recent = state.recent.slice(0, 50);
      state.cursor = result.cursor;
      state.initialized = true;
      state.lastSuccess = new Date(this.deps.now()).toISOString();
      if (save()) for (const { item, at, pets } of received) journal?.record(house, { name, title: envelope.title, kind: envelope.kind, channel: envelope.channel, delivery: envelope.delivery, pets }, item, at);
      await this.drain(house, envelope, state, save, current, generation);
      if (state.incident) this.notifyProblem(house, envelope, state, "recovered");
      state.error = undefined;
      state.failures = 0;
      state.problemSince = undefined;
      state.incident = undefined;
    } catch (error) {
      // Never a provider's or a transport's own words (they can carry credentials): Household's, or the generic line.
      if (!check.signal.aborted) {
        state.error = error instanceof PollFailed ? error.message : GENERIC_FAILURE;
        state.problemSince ??= new Date(this.deps.now()).toISOString();
        state.failures += 1;
        if (state.failures >= 3 && !state.incident) {
          state.incident = randomUUID();
          this.notifyProblem(house, envelope, state, "failed");
        }
      }
    } finally {
      state.nextCheck = this.deps.now() + Math.max(envelope.intervalSeconds, Math.min(3600, envelope.intervalSeconds * Math.max(1, Math.min(8, 2 ** state.failures)))) * 1000;
      // Respect intervals longer than the retry cap on successful polls.
      if (!state.failures) state.nextCheck = this.deps.now() + envelope.intervalSeconds * 1000;
      save();
      // Operational notices bypass the source-event queue and messenger network delivery.
      // A broken channel post must not prevent subscribed bots learning about the outage.
      if (!check.signal.aborted && state.notifications?.length) {
        const notices = { ...state, pending: state.notifications, recent: [] };
        try { await this.drain(house, envelope, notices, save, current, generation); } catch { /* durable retry on next check */ }
      }
    }
  }

  /** A notice to the subscribers that this inbox needs attention, or recovered: by its name, never its address. */
  private notifyProblem(house: string, envelope: InboxEnvelope, state: InboxState, status: "failed" | "recovered"): void {
    const at = new Date(this.deps.now()).toISOString();
    const botError = state.error;
    const item: InboxItem = {
      // One word: Household's refs take no colon (a notice kept from before has one: `wireItem` hands it on so).
      id: `poller-status.${state.incident}.${status}`,
      title: status === "failed" ? `«${envelope.title}» needs attention` : `«${envelope.title}» recovered`,
      text: status === "failed"
        ? `${state.failures} consecutive checks failed. New data may be delayed. ${botError ? `${botError.replace(/\.?$/, ".")} ` : ""}Automatic retries continue; review this inbox in the workspace's Inboxes.`
        : "Checks and event delivery are working again. Polling has resumed normally.",
      occurredAt: at,
      metadata: { kind: "poller_status", status, consecutiveFailures: state.failures, problemSince: state.problemSince ?? at },
    };
    (state.notifications ??= []).push({ item, channel: envelope.channel, pets: this.deps.inbox.audience(house, envelope.name), delivery: "silent", receivedAt: at, delivered: [] });
  }

  private async drain(house: string, envelope: InboxEnvelope, state: InboxState, save: () => void, current: () => void, generation: number): Promise<void> {
    const { inbox, journal } = this.deps;
    const name = envelope.name;
    while (state.pending.length) {
      current();
      const pending = state.pending[0]!;
      // Explicit destination changes affect future events only. Never silently reroute an old message.
      if (pending.channel !== envelope.channel) throw new Error("Pending events belong to the previous channel");
      const admitted = new Set(inbox.audience(house, name));
      const delivery = pending.delivery ?? "announce";
      journal?.record(house, { name, title: envelope.title, kind: envelope.kind, channel: envelope.channel, delivery, pets: pending.pets.filter((pet) => admitted.has(pet)) }, pending.item, Date.parse(pending.receivedAt ?? state.recent.find(e => e.id === pending.item.id)?.at ?? new Date(this.deps.now()).toISOString()));
      // As Household's refs take it: a notice kept from before under its old id is posted (again: idempotent by its
      // ref) under the new one before it is delivered, so its deliveries find their post.
      const wire = wireItem(pending.item);
      if (!pending.posted || wire.id !== pending.item.id) {
        // Through Household's seam: the inbox, its switch, its incarnation and the item checked, the item masked again.
        await inbox.post(house, name, wire, { generation, delivery });
        pending.posted = true; save();
      }
      for (const pet of pending.pets) {
        current();
        if (pending.delivered.includes(pet) || !envelope.pets.includes(pet) || !admitted.has(pet)) continue;
        // A quiet subscriber has the event in its history (recorded above) and is not woken for it.
        if (envelope.quiet.includes(pet)) { pending.delivered.push(pet); save(); continue; }
        // Whose it is, Household's audience says, by the inbox's own config (a bot no longer of the workspace is not in it):
        // never the workspace as its bots were last placed, which a reload still placing them has not passed yet. One
        // being placed is in it: the channel refuses its delivery until then, and the check retries it (re-check 2, H1).
        // Through Household's seam too: the audience checked again there (subscribed, not quiet, its incarnation live).
        inbox.deliver(house, name, pet, wire, pending.receivedAt ?? state.recent.find(e => e.id === pending.item.id)?.at, { generation, delivery });
        pending.delivered.push(pet); save();
      }
      const recent = state.recent.find(i => i.id === pending.item.id);
      if (recent) recent.status = "delivered";
      state.pending.shift(); save();
    }
  }

  /** How each inbox of `house` stands, from its kept state (the plugin's status route). */
  status(house: string): { name: string; pendingCount: number; initialized: boolean; lastCheck?: string; lastSuccess?: string; nextCheck: number; failures: number; error?: string; running: boolean; available: boolean }[] {
    return this.deps.inbox.list(house).map((envelope) => {
      // A kind no one describes now: its state as kept (its counts stay what they were, review M6), never started over.
      const state = (() => {
        try {
          if (envelope.fingerprint !== null) return readState(this.deps.kv, house, envelope.name, envelope.fingerprint);
          const raw = this.deps.kv.get(stateKey(house, envelope.name));
          return raw ? JSON.parse(raw) as InboxState : undefined;
        } catch { return undefined; }
      })();
      return {
        name: envelope.name, pendingCount: state?.pending.length ?? 0, initialized: state?.initialized ?? false,
        ...(state?.lastCheck ? { lastCheck: state.lastCheck } : {}), ...(state?.lastSuccess ? { lastSuccess: state.lastSuccess } : {}),
        nextCheck: state?.nextCheck ?? 0, failures: state?.failures ?? 0, ...(state?.error ? { error: state.error } : {}),
        running: this.running.has(stateKey(house, envelope.name)), available: envelope.available,
      };
    });
  }
}
