import type { PostedNotice } from "../core/channel";
import type { Admission, Chat, PostedCard } from "./chat";
import { connectorWriteCard, connectorWriteResult, type ApprovalCardHooks, type ConnectorWriteApproval } from "./connector-writes";
import { mailApprovalCard, mailApprovalResult } from "./mail-approval";
import type { MailApproval } from "./mail-connectors";

/** Ends kept for cards not up yet, at most. */
const MAX_EARLY = 100;

/**
 * The owner's approval cards for what bots ask to do in outside accounts (a connector's change, an email): each put to
 * the bot's owner in its chat, and once what it asked for is over, whichever way (made, denied, expired, failed), its
 * result written at the end of the same card («Sent ✓ 09:41», in Household's `timezone`). Each card is forgotten then.
 */
export function approvalCards(chat: Pick<Chat, "ownerCard" | "endCard"> & Partial<Pick<Chat, "admission" | "freshCard">>, timezone: () => string, now: () => number = Date.now): { connector: ConnectorWriteApproval; mail: MailApproval; open: () => number } {
  const cards = new Map<string, { house: string; notice: PostedNotice }>();
  /**
   * Ends that came before their card was up (cancelled while it was being posted): written when it is, never held in
   * `cards`. A card never posted leaves its end here: the oldest go beyond MAX_EARLY.
   */
  const early = new Map<string, { house: string; result: () => { text: string; line: string }; written?: (ref: string) => void }>();
  const posted = (house: string, id: string, hooks?: Pick<ApprovalCardHooks, "posted">) => (notice: PostedCard) => {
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
  const ask = async (house: string, pet: string, id: string, card: (posted: (notice: PostedCard) => void) => Parameters<Chat["ownerCard"]>[2], signal: AbortSignal, at?: Admission, hooks?: Pick<ApprovalCardHooks, "posted">, fresh?: { place: string; life?: string; channel?: string }) => {
    try {
      // Its end is written once, by `end`, whichever way it ends: never «the request closed» before «Expired». Where it
      // goes was taken as the bot asked (`at`): never the conversation of a turn that started while it was prepared. A
      // fresh one after a restart goes exactly where the first one was, or nowhere (`fresh`).
      const shown = { ...card(posted(house, id, hooks)), endedElsewhere: true };
      const answer = fresh ? await (chat.freshCard?.(house, pet, fresh.life, fresh.place, shown, signal, fresh.channel) ?? undefined) : await chat.ownerCard(house, pet, shown, signal, undefined, undefined, at);
      return answer === "approved" || answer === "denied" ? answer : undefined;
    } catch (error) {
      cards.delete(id);
      throw error;
    }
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
