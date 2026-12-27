// Household v0.23.1's own message queue (src/infra/sqlite-store.ts at the v0.23.1 tag): its row and `toMessage`, and the
// two methods its delivery reads and writes the queue with (`unfinished`, `setStatus`), copied verbatim (but their
// imports) into a class of their own: what a downgrade delivers held turns with. Its `statuses` are v0.23.1's
// listeners (message-status.ts), where its scheduled tasks follow their runs (cron-store.ts).
import type { Database } from "bun:sqlite";
import type { Attachment } from "../../../../src/core/attachment";
import type { External, MessageRef } from "../../../../src/core/channel";
import type { Header } from "../../../../src/core/header";
import type { Message, MessageStatus } from "../../../../src/core/message";
import type { MessageStatusListeners } from "./message-status";

interface Row {
  id: number;
  pet: string;
  text: string;
  status: MessageStatus;
  origin: Message["origin"];
  ref: string | null;
  edits: string | null;
  meta: string | null;
  place: string | null;
  facts: string | null;
  attachments: string | null;
}

const toMessage = ({ id, text, status, origin, ref, edits, meta, place, facts, attachments }: Row): Message => ({
  id,
  text,
  status,
  origin,
  ...(ref === null ? {} : { ref: ref as MessageRef }),
  ...(edits === null ? {} : { edits: edits as MessageRef }),
  ...(meta === null ? {} : { header: JSON.parse(meta) as Header }),
  ...(place === null ? {} : { place }),
  ...(facts === null ? {} : { facts: JSON.parse(facts) as External }),
  ...(attachments === null ? {} : { attachments: JSON.parse(attachments) as Attachment[] }),
});

export class MessageQueue {
  constructor(private readonly db: Database, private readonly statuses: MessageStatusListeners) {}

  setStatus(id: number, status: MessageStatus, expected?: MessageStatus): boolean {
    // The status read and written under one write lock (`BEGIN IMMEDIATE`, as the single UPDATE took it), with what
    // the listeners write: a change that rolls back takes theirs with it.
    return this.db.transaction((): boolean => {
      const before = this.db.query<{ origin: Message["origin"]; status: MessageStatus }, [number]>("SELECT origin, status FROM messages WHERE id = ?").get(id);
      if (!before || (expected !== undefined && before.status !== expected)) return false;
      this.db.run("UPDATE messages SET status = ?, updated = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE id = ?", [status, id]);
      if (before.status !== status) this.statuses.notify({ id, origin: before.origin, from: before.status, to: status });
      return true;
    }).immediate();
  }

  unfinished(house: string, pet: string): Message[] {
    return this.db
      .query<Row, [string, string]>(
        "SELECT * FROM messages WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered') ORDER BY id",
      )
      .all(house, pet)
      .map(toMessage);
  }
}
