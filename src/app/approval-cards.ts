import type { PostedNotice } from "../core/channel";
import type { Chat } from "./chat";
import { connectorWriteCard, connectorWriteResult, type ConnectorWriteApproval } from "./connector-writes";
import { mailApprovalCard, mailApprovalResult } from "./mail-approval";
import type { MailApproval } from "./mail-connectors";

/**
 * The owner's approval cards for what bots ask to do in outside accounts (a connector's change, an email): each put to
 * the bot's owner in its chat, and once what it asked for is over, whichever way (made, denied, expired, failed), its
 * result written at the end of the same card («Sent ✓ 09:41», in Household's `timezone`). Each card is forgotten then.
 */
export function approvalCards(chat: Pick<Chat, "ownerCard" | "endCard">, timezone: () => string, now: () => number = Date.now): { connector: ConnectorWriteApproval; mail: MailApproval } {
  const cards = new Map<string, { house: string; notice: PostedNotice }>();
  const ask = async (house: string, pet: string, id: string, card: (posted: (notice: PostedNotice) => void) => Parameters<Chat["ownerCard"]>[2], signal: AbortSignal) => {
    try {
      const answer = await chat.ownerCard(house, pet, card((notice) => cards.set(id, { house, notice })), signal);
      return answer === "approved" || answer === "denied" ? answer : undefined;
    } catch (error) {
      cards.delete(id);
      throw error;
    }
  };
  /** The end of what card `id` asked: written on it, and the card forgotten (whether or not it was ever posted). */
  const end = (house: string, id: string, result: () => { text: string; line: string }) => {
    const card = cards.get(id);
    cards.delete(id);
    if (card?.house === house) {
      const { text, line } = result();
      void chat.endCard(house, card.notice, text, line);
    }
  };
  return {
    connector: {
      ask: (caller, write, signal) => ask(caller.house, caller.pet, write.id, (posted) => connectorWriteCard(write, now(), posted), signal),
      settled: (caller, write) => end(caller.house, write.id, () => connectorWriteResult(write, new Date(now()), timezone())),
    },
    mail: {
      ask: (caller, send, signal) => ask(caller.house, caller.pet, send.id, (posted) => mailApprovalCard(send, now(), posted), signal),
      settled: (caller, send, approved) => end(caller.house, send.id, () => mailApprovalResult(send, new Date(now()), timezone(), approved)),
    },
  };
}
