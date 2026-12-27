import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import type { SenderRef } from "../../src/core/channel";
import type { ChatRecord } from "../../src/core/message";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { ref } from "../app/fake-channel";

/** Sibling's thread in work's private chat, and its inbox (channel c1 once minted). */
export const V22_SIBLING = "pet:sibling@telegram-private:1";
export const V22_INBOX = "inbox@telegram-private:1";

/**
 * A database as schema 22 left it (before W1's looks), holding what a live one does: a queued message, Oleg's question
 * (edited since), sibling's two-piece answer with buttons (pressed), Household's notice and an inbox's event (in no
 * journal, in sibling's), a last place, sibling's incarnation. Written by today's store, then taken back to 22 exactly:
 * migrations 23 to 25 undone.
 * Resolves to its records as they read then (ids m1…m4 of channel c1), to compare with what an upgrade reads.
 */
export function v22Database(path: string): ChatRecord[] {
  const store = new SqliteStore(path);
  const oleg = { kind: "person" as const, ref: "telegram.user.1" as SenderRef, name: "Oleg" };
  store.add("work", "sibling", { text: "still queued", origin: "chat", ref: ref("t.1.20"), place: V22_SIBLING });
  store.remember("work", { refs: ["t.1.7"], place: V22_SIBLING, pet: "sibling", journals: ["sibling"], sender: oleg, text: "Buy an elephant?", excerpt: "Buy an elephant?", facts: { shown: { username: "oleg" } } });
  store.revise("work", "t.1.7", "t.1.7.1", "Buy a giraffe?", "Buy a giraffe?", { shown: { username: "oleg" } });
  store.remember("work", {
    refs: ["t.1.8", "t.1.9"], place: V22_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" },
    text: "Which one? A tall one", excerpt: "Which one? A tall one", outgoing: { format: "regular", parts: 2, buttons: [["Tall"], ["Short"]] },
  });
  store.markResolved("work", "t.1.9");
  store.remember("work", { refs: ["t.1.10"], place: V22_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Sibling started.", excerpt: "Sibling started." });
  store.remember("work", { refs: ["t.1.11", "house-inbox:mail:1"], place: V22_INBOX, pet: "sibling", journals: ["sibling"], sender: { kind: "household" }, text: "Mail · Zoo invoice", excerpt: "Mail · Zoo invoice", relayed: true });
  store.set("chat.last-place.work/sibling", V22_SIBLING);
  store.incarnations.ensure("work", "sibling", "bot"); // made after the records: its floor was theirs, before W1 none
  const records = ["m1", "m2", "m3", "m4"].map((id) => store.recordById("work", "c1", id)!);
  expect(records.every((record) => record.look === undefined)).toBe(true);
  store.close();
  const db = new Database(path);
  db.run("DROP INDEX chat_messages_by_pet");
  db.run("ALTER TABLE chat_messages DROP COLUMN look");
  db.run("ALTER TABLE incarnations DROP COLUMN history_floor");
  db.run("DROP TABLE owner_versions");
  db.run("DROP TABLE agents"); // core's own, after the history (B15)
  db.run("DELETE FROM sqlite_sequence WHERE name = 'agents'");
  db.run("DROP TABLE approvals"); // core's own (P2.2), with their indexes
  db.run("DROP TABLE approval_keys");
  db.run("DROP TABLE plugins"); // the plugin host's own (P3.4), an optional owner
  db.run("DROP TABLE plugin_pending");
  db.run("DROP TABLE turn_targets"); // the plugin host's turn targets (P5.3b), with their indexes
  db.run("DROP TABLE turn_events_kept"); // and the turn events it keeps while no one listens (P5.4), with its index
  db.run("DROP TABLE connector_bindings"); // the connectors' bindings (P4.4), an optional owner
  db.run("DROP TABLE connector_pending");
  db.run("DROP TABLE source_houses"); // the credential sources' records (G2), an optional owner
  db.run("DROP TABLE source_revisions");
  db.run("DROP TABLE source_account_revisions");
  db.run("DROP TABLE inbox_incarnations"); // inboxes' incarnations (P5.5), an optional owner
  db.run("DROP TABLE inbox_message_generations");
  db.run("DELETE FROM sqlite_sequence WHERE name = 'inbox_incarnations'");
  db.run("PRAGMA user_version = 22");
  db.close();
  return records;
}
