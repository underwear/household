// Household v0.23.1's own file, copied verbatim (but its imports) from the v0.23.1 tag: what a downgrade runs over the database.
import type { MessageOrigin, MessageStatus } from "../../../../src/core/message";

/** A message's status, changed: `from` is never `to`. */
export interface MessageStatusChange {
  id: number;
  origin: MessageOrigin;
  from: MessageStatus;
  to: MessageStatus;
}

/**
 * What a message's owner does when its status changes, inside the transaction of the change (its writes commit or roll
 * back with it; one that throws rolls the change back). Synchronous: the return type `undefined` makes an async
 * function a type error.
 */
export type MessageStatusListener = (change: MessageStatusChange) => undefined;

/**
 * The listeners to messages' status changes, by the messages' origin (contract §4.3: no trigger couples two owners'
 * tables; the owner of an origin's messages follows them here). The store that changes a status notifies them in the
 * transaction of the change.
 */
export class MessageStatusListeners {
  private readonly byOrigin = new Map<MessageOrigin, MessageStatusListener[]>();

  /** `listener` hears every status change of `origin`'s messages, after those registered before it. */
  on(origin: MessageOrigin, listener: MessageStatusListener): void {
    this.byOrigin.set(origin, [...(this.byOrigin.get(origin) ?? []), listener]);
  }

  /** Runs the listeners of the change's origin, in order. The caller is inside the change's transaction. */
  notify(change: MessageStatusChange): void {
    for (const listener of this.byOrigin.get(change.origin) ?? []) listener(change);
  }
}
