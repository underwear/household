import type { PostedNotice } from "../core/channel";
import type { Admission, Chat, PostedCard } from "./chat";
import { connectorWriteCard, connectorWriteResult, type ApprovalCardHooks, type ConnectorWriteApproval } from "./connector-writes";
import { mailApprovalCard, mailApprovalResult } from "./mail-approval";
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
   * Ends that came before their card was up (cancelled while it was being posted): written when it is, never held in
   * `cards`. A card never posted leaves its end here: the oldest go beyond MAX_EARLY.
   */
  const early = new Map<string, { house: string; result: () => { text: string; line: string }; written?: (ref: string) => void }>();
  const posted = (house: string, id: string, hooks?: Pick<ApprovalCardHooks, "posted">, abandoned?: AbortSignal) => (notice: PostedCard) => {
    // A post given up for a fresh one (it hung) that lands after all: the chat closes it, and it is not its card.
    if (abandoned?.aborted) return;
    // Kept with its record: what ends it later needs nothing kept here (a restart in between).
    try { hooks?.posted({ channel: notice.channel ?? "", place: notice.place, ref: notice.ref, ...(notice.start !== undefined ? { start: notice.start } : {}), split: notice.split ?? false, format: notice.format ?? "html", headline: notice.headline ?? "" }); }
    catch { /* the card goes on without its record knowing it */ }
    const ended = early.get(id);
    early.delete(id);
    if (!ended) { cards.set(id, { house, notice }); return; }
    if (ended.house !== house) return;
    const { text, line } = ended.result();
    void chat.endCard(house, notice, text, line).then((done) => { if (done) ended.written?.(notice.ref); });
  };
  /**
   * Its card, until it is answered or closed by `signal` (decided elsewhere, expired, withdrawn). One that could not be
   * posted (`OwnerCard.unposted`) is posted again after each of `retryMs`, then only when a resend is asked for; one whose
   * post hangs is given up for a fresh one when a resend is asked for. Each post is reported (`hooks.delivery`). A card
   * only asks: a press decides through the approvals' service, so however many cards it took, it runs once.
   */
  const ask = async (house: string, pet: string, id: string, card: (posted: (notice: PostedCard) => void) => Parameters<Chat["ownerCard"]>[2], signal: AbortSignal, at?: Admission, hooks?: Pick<ApprovalCardHooks, "posted" | "delivery">, fresh?: { place: string; life?: string; channel?: string }) => {
    for (let attempt = 1; !signal.aborted; attempt++) {
      const given = new AbortController();
      let failed: string | undefined;
      hooks?.delivery?.({ attempt, posting: true, abandon: () => given.abort() });
      let answer: unknown;
      try {
        // Its end is written once, by `end`, whichever way it ends: never «the request closed» before «Expired». Where it
        // goes was taken as the bot asked (`at`): never the conversation of a turn that started while it was prepared. A
        // fresh one after a restart goes exactly where the first one was, or nowhere (`fresh`).
        const shown = { ...card(posted(house, id, hooks, given.signal)), endedElsewhere: true, unposted: (reason: string) => { failed = reason; } };
        const asking = AbortSignal.any([signal, given.signal]);
        answer = fresh ? await (chat.freshCard?.(house, pet, fresh.life, fresh.place, shown, asking, fresh.channel) ?? undefined) : await chat.ownerCard(house, pet, shown, asking, undefined, undefined, at);
      } catch (error) {
        cards.delete(id);
        throw error;
      }
      if (answer === "approved" || answer === "denied") return answer;
      // This post is over: should it land after all (its channel closed while it was on its way), it is not its card.
      const abandoned = given.signal.aborted;
      given.abort();
      // Closed by its signal, or for good (a fresh card that can't go where the first one was): nothing more is posted.
      if (signal.aborted || (failed === undefined && !abandoned)) {
        hooks?.delivery?.({ attempt, over: true });
        return undefined;
      }
      // Given up while it hung, for a fresh one asked for: posted now.
      if (failed === undefined) continue;
      const wait = retryMs[attempt - 1];
      const { promise: again, resolve } = Promise.withResolvers<void>();
      const timer = wait === undefined ? undefined : setTimeout(resolve, wait);
      timer?.unref?.();
      const ended = () => resolve();
      signal.addEventListener("abort", ended, { once: true });
      hooks?.delivery?.({ attempt, posting: false, reason: failed, ...(wait === undefined ? {} : { retryAt: now() + wait }), again: resolve });
      await again;
      clearTimeout(timer);
      signal.removeEventListener("abort", ended);
    }
    return undefined;
  };
  /**
   * The end of what card `id` asked: written on it, and the card forgotten (whether or not it was ever posted).
   * `written`: told the card's handle once its end is written (its record then knows it needs no closing later).
   */
  const end = (house: string, id: string, result: () => { text: string; line: string }, written?: (ref: string) => void) => {
    const card = cards.get(id);
    cards.delete(id);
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
      ask: (caller, write, signal, at, hooks) => ask(caller.house, caller.pet, write.id, (posted) => connectorWriteCard(write, now(), posted, hooks?.decide), signal, at, hooks),
      askAgain: (caller, write, place, signal, hooks) => ask(caller.house, caller.pet, write.id, (posted) => connectorWriteCard(write, now(), posted, hooks.decide), signal, undefined, hooks, place),
      settled: (caller, write, written) => end(caller.house, write.id, () => connectorWriteResult(write, new Date(now()), timezone()), written),
    },
    mail: {
      admit: (caller) => chat.admission?.(caller.house, caller.pet) ?? {},
      // Its presses go through the approvals' service too (`hooks.decide`), on the fingerprint its card shows.
      ask: (caller, send, signal, at, hooks) => ask(caller.house, caller.pet, send.id, (posted) => mailApprovalCard(send, now(), posted, hooks?.decide), signal, at, hooks),
      askAgain: (caller, send, place, signal, hooks) => ask(caller.house, caller.pet, send.id, (posted) => mailApprovalCard(send, now(), posted, hooks.decide), signal, undefined, hooks, place),
      settled: (caller, send, written) => end(caller.house, send.id, () => mailApprovalResult(send, new Date(now()), timezone()), written),
    },
  };
}
