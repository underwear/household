import type { PostedNotice } from "../core/channel";
import type { Admission, Chat, PostedCard, UnpostedCard } from "./chat";
import { connectorWriteCard, connectorWriteReplaced, connectorWriteResult, type ApprovalCardHooks, type ConnectorWriteApproval } from "./connector-writes";
import { mailApprovalCard, mailApprovalReplaced, mailApprovalResult } from "./mail-approval";
import type { MailApproval } from "./mail-connectors";

/** Ends kept for cards not up yet, at most. */
const MAX_EARLY = 100;
/**
 * How long a card that could not be posted waits before it is posted again by itself, try after try; after the last,
 * only when one is asked for (`ApprovalService.resendCard`) or never, until its request ends.
 */
export const CARD_RETRY_MS: readonly number[] = [5_000, 30_000, 90_000];

/**
 * The owner's approval cards for what bots ask to do in outside accounts (a connector's change, an email): each put to
 * the bot's owner in its chat, and once what it asked for is over, whichever way (made, denied, expired, failed), its
 * result written at the end of the same card («Sent ✓ 09:41», in Household's `timezone`). Each card is forgotten then.
 */
export function approvalCards(chat: Pick<Chat, "ownerCard" | "endCard"> & Partial<Pick<Chat, "admission" | "freshCard">>, timezone: () => string, now: () => number = Date.now, retryMs: readonly number[] = CARD_RETRY_MS): { connector: ConnectorWriteApproval; mail: MailApproval; open: () => number } {
  const cards = new Map<string, { house: string; notice: PostedNotice }>();
  /**
   * Cards that were up and then replaced by a newer one for the same request (their channel closed in a reload): each
   * told at once, where its channel still takes an edit, to answer the newer card (its buttons gone); its end written on
   * it as well when the request ends. A press on one never moves anything (the chat no longer follows it).
   */
  const replaced = new Map<string, { house: string; notice: PostedNotice; closed?: true }[]>();
  /**
   * Ends that came before their card was up (cancelled while it was being posted): written when it is, never held in
   * `cards`. A card never posted leaves its end here: the oldest go beyond MAX_EARLY.
   */
  const early = new Map<string, { house: string; result: () => { text: string; line: string }; written?: (ref: string) => void }>();
  /**
   * What a post of the request's card does once it is up. `superseded`: aborted once that post was given up for a fresh
   * one (it hung, it failed, its channel closed): landing after that, it is not its card (the chat closes it with the
   * words `replacedWords` gives). A post that lands after its request ended (decided elsewhere meanwhile) is its card:
   * its real end is written on it (`early`).
   */
  const posted = (house: string, id: string, hooks: Pick<ApprovalCardHooks, "posted" | "closed"> | undefined, superseded: AbortSignal, replacedWords: () => { text: string; line: string }) => (notice: PostedCard) => {
    if (superseded.aborted) return;
    // Kept with its record: what ends it later needs nothing kept here (a restart in between).
    try { hooks?.posted({ channel: notice.channel ?? "", place: notice.place, ref: notice.ref, ...(notice.start !== undefined ? { start: notice.start } : {}), split: notice.split ?? false, format: notice.format ?? "html", headline: notice.headline ?? "" }); }
    catch { /* the card goes on without its record knowing it */ }
    // A card up before this one (its channel closed in a reload): replaced, said on it where its channel still takes it.
    const before = cards.get(id);
    if (before && before.notice.ref !== notice.ref) {
      const entry: { house: string; notice: PostedNotice; closed?: true } = { ...before };
      replaced.set(id, [...(replaced.get(id) ?? []), entry]);
      const { text, line } = replacedWords();
      void chat.endCard(before.house, before.notice, text, line).then((done) => { if (done) { entry.closed = true; hooks?.closed?.(before.notice.ref); } }, () => undefined);
    }
    const ended = early.get(id);
    early.delete(id);
    if (!ended) { cards.set(id, { house, notice }); return; }
    cards.delete(id);
    if (ended.house !== house) return;
    const { text, line } = ended.result();
    void chat.endCard(house, notice, text, line).then((done) => { if (done) ended.written?.(notice.ref); });
  };
  /**
   * Its card, until it is answered or closed by `signal` (decided elsewhere, expired, withdrawn). One that could not be
   * posted (`OwnerCard.unposted`) is posted again after each of `retryMs` (or later, when its messenger asked to wait
   * longer), then only when a resend is asked for; one its messenger did not answer in time (`uncertain`), or whose post
   * hangs, only when a resend is asked for (it may still land). No post starts while it is being decided, nor once it no
   * longer waits (`hooks.askable`). Each post is reported (`hooks.delivery`). A card only asks: a press decides through
   * the approvals' service, so however many cards it took, it runs once.
   */
  const ask = async (house: string, pet: string, id: string, card: (posted: (notice: PostedCard) => void) => Parameters<Chat["ownerCard"]>[2], replacedWords: () => { text: string; line: string }, signal: AbortSignal, at?: Admission, hooks?: Pick<ApprovalCardHooks, "posted" | "delivery" | "closed" | "askable">, fresh?: { place: string; life?: string; channel?: string }) => {
    for (let attempt = 1; !signal.aborted; attempt++) {
      // Not while it is being decided (a press under way: its outcome decides whether a card is still wanted), nor once
      // it no longer waits (claimed, ended).
      if (attempt > 1 && hooks?.askable) {
        let askable = hooks.askable();
        while (askable === "deciding" && !signal.aborted) {
          await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 500); timer.unref?.(); });
          askable = hooks.askable();
        }
        if (askable === "no" || signal.aborted) { hooks.delivery?.({ attempt, over: true }); return undefined; }
      }
      const superseded = new AbortController();
      let failed: UnpostedCard | undefined;
      hooks?.delivery?.({ attempt, posting: true, abandon: () => superseded.abort() });
      let answer: unknown;
      try {
        // Its end is written once, by `end`, whichever way it ends: never «the request closed» before «Expired». Where it
        // goes was taken as the bot asked (`at`): never the conversation of a turn that started while it was prepared. A
        // fresh one after a restart goes exactly where the first one was, or nowhere (`fresh`).
        const own = card(posted(house, id, hooks, superseded.signal, replacedWords));
        const shown = {
          ...own, endedElsewhere: true,
          // A copy given up for a fresh one, closed by the chat (landing late, or its channel gone): it points to the newer card.
          cancelledText: () => (superseded.signal.aborted ? replacedWords().text : own.cancelledText?.() ?? replacedWords().text),
          cancelledLine: () => (superseded.signal.aborted ? replacedWords().line : own.cancelledLine?.()),
          unposted: (why: UnpostedCard) => { failed = why; },
        };
        const asking = AbortSignal.any([signal, superseded.signal]);
        answer = fresh ? await (chat.freshCard?.(house, pet, fresh.life, fresh.place, shown, asking, fresh.channel) ?? undefined) : await chat.ownerCard(house, pet, shown, asking, undefined, undefined, at);
      } catch (error) {
        cards.delete(id);
        throw error;
      }
      if (answer === "approved" || answer === "denied") return answer;
      // Closed by its signal (decided elsewhere, ended), or for good (a fresh card that can't go where the first one
      // was): nothing more is posted; a post of it landing late is still its card (its real end goes on it).
      if (signal.aborted || (failed === undefined && !superseded.signal.aborted)) {
        hooks?.delivery?.({ attempt, over: true });
        return undefined;
      }
      // This post is given up: should it land after all, it is not its card.
      superseded.abort();
      // Given up while it hung, for a fresh one asked for: posted now.
      if (failed === undefined) continue;
      // Tried again by itself after its turn's wait, never sooner than its messenger asked; not at all once the waits are
      // used up, nor for a post that may have landed (`uncertain`): then only a resend asked for wakes it.
      const step = failed.problem === "uncertain" ? undefined : retryMs[attempt - 1];
      const wait = step === undefined ? undefined : Math.max(step, failed.waitMs ?? 0);
      const { promise: again, resolve } = Promise.withResolvers<void>();
      const timer = wait === undefined ? undefined : setTimeout(resolve, wait);
      timer?.unref?.();
      const ended = () => resolve();
      signal.addEventListener("abort", ended, { once: true });
      hooks?.delivery?.({ attempt, posting: false, problem: failed.problem, detail: failed.detail, ...(failed.waitMs !== undefined ? { waitMs: failed.waitMs } : {}), ...(wait === undefined ? {} : { retryAt: now() + wait }), again: resolve });
      await again;
      clearTimeout(timer);
      signal.removeEventListener("abort", ended);
    }
    return undefined;
  };
  /**
   * The end of what card `id` asked: written on it, and on every card it replaced, and the cards forgotten (whether or
   * not one was ever posted). `written`: told each card's handle once its end is written (its record then knows it needs
   * no closing later).
   */
  const end = (house: string, id: string, result: () => { text: string; line: string }, written?: (ref: string) => void) => {
    const card = cards.get(id);
    cards.delete(id);
    const older = replaced.get(id) ?? [];
    replaced.delete(id);
    for (const each of older) {
      if (each.closed || each.house !== house) continue;
      const { text, line } = result();
      void chat.endCard(house, each.notice, text, line).then((done) => { if (done) written?.(each.notice.ref); }, () => undefined);
    }
    if (!card) {
      early.set(id, { house, result, ...(written ? { written } : {}) });
      for (const key of early.keys()) { if (early.size <= MAX_EARLY) break; early.delete(key); }
      return;
    }
    if (card.house === house) {
      const { text, line } = result();
      void chat.endCard(house, card.notice, text, line).then((done) => { if (done) written?.(card.notice.ref); });
    }
  };
  return {
    /** Cards up and waiting for their end. */
    open: () => cards.size,
    connector: {
      admit: (caller) => chat.admission?.(caller.house, caller.pet) ?? {},
      // Its presses go through the approvals' service (`hooks.decide`): what is claimed, denied or refused, and why.
      ask: (caller, write, signal, at, hooks) => ask(caller.house, caller.pet, write.id, (posted) => connectorWriteCard(write, now(), posted, hooks?.decide), () => connectorWriteReplaced(write, now()), signal, at, hooks),
      askAgain: (caller, write, place, signal, hooks) => ask(caller.house, caller.pet, write.id, (posted) => connectorWriteCard(write, now(), posted, hooks.decide), () => connectorWriteReplaced(write, now()), signal, undefined, hooks, place),
      settled: (caller, write, written) => end(caller.house, write.id, () => connectorWriteResult(write, new Date(now()), timezone()), written),
    },
    mail: {
      admit: (caller) => chat.admission?.(caller.house, caller.pet) ?? {},
      // Its presses go through the approvals' service too (`hooks.decide`), on the fingerprint its card shows.
      ask: (caller, send, signal, at, hooks) => ask(caller.house, caller.pet, send.id, (posted) => mailApprovalCard(send, now(), posted, hooks?.decide), () => mailApprovalReplaced(send, now()), signal, at, hooks),
      askAgain: (caller, send, place, signal, hooks) => ask(caller.house, caller.pet, send.id, (posted) => mailApprovalCard(send, now(), posted, hooks.decide), () => mailApprovalReplaced(send, now()), signal, undefined, hooks, place),
      settled: (caller, send, written) => end(caller.house, send.id, () => mailApprovalResult(send, new Date(now()), timezone()), written),
    },
  };
}
