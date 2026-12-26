import { expect, test } from "bun:test";
import { PetInbox } from "../../src/core/inbox";
import type { Message } from "../../src/core/message";

const dialog = { kind: "dialog-opened", dialog: "question", summary: "?" } as const;
const closed = { kind: "dialog-closed" } as const;

test("activity follows events: idle → busy → dialog → busy → idle", () => {
  const inbox = new PetInbox();
  expect(inbox.activity).toBe("idle");
  inbox.observe({ kind: "prompt-accepted", text: "hi" });
  expect(inbox.activity).toBe("busy");
  inbox.observe(dialog);
  expect(inbox.activity).toBe("dialog");
  inbox.observe({ kind: "notification", text: "needs you" });
  expect(inbox.activity).toBe("dialog");
  inbox.observe(closed);
  expect(inbox.activity).toBe("busy");
  inbox.observe({ kind: "turn-finished", text: "done" });
  expect(inbox.activity).toBe("idle");
});

test("subagent tool progress preserves the main session's activity", () => {
  const inbox = new PetInbox();
  const progress = [
    { kind: "tool-started", tool: "Bash", summary: "check mail", agent: "background" },
    { kind: "tool-finished", tool: "Bash", agent: "background" },
  ] as const;
  for (const activity of ["idle", "busy", "dialog"] as const) {
    if (activity === "busy") inbox.observe({ kind: "prompt-accepted", text: "working" });
    if (activity === "dialog") inbox.observe(dialog);
    for (const event of progress) {
      expect(inbox.observe(event)).toBe(true); // Still worth logging and showing as progress.
      expect(inbox.activity).toBe(activity);
    }
  }
  inbox.observe(closed);
  inbox.observe({ kind: "turn-finished", text: "done" });
  inbox.observe({ kind: "tool-started", tool: "Bash", summary: "main session work" });
  expect(inbox.activity).toBe("busy");
});

test("a subagent dialog still blocks delivery until it closes", () => {
  const inbox = new PetInbox();
  inbox.push(message(1, "waiting"));
  inbox.observe({ ...dialog, agent: "background" });
  expect(inbox.activity).toBe("dialog");
  expect(texts(inbox)).toEqual([]);
  inbox.observe({ kind: "tool-finished", tool: "Bash", agent: "other-background" });
  expect(inbox.activity).toBe("dialog");
  inbox.observe({ ...closed, agent: "background" });
  expect(inbox.activity).toBe("idle");
  expect(texts(inbox)).toEqual(["waiting"]);
});

test("only dialog-closed closes a dialog: background work goes on while it waits", () => {
  const inbox = new PetInbox();
  inbox.observe(dialog);
  for (const event of [
    { kind: "tool-started", tool: "Bash", summary: "ls" },
    { kind: "tool-finished", tool: "Bash" },
    { kind: "turn-finished", text: "x" },
  ] as const) {
    expect(inbox.observe(event)).toBe(true);
    expect(inbox.activity).toBe("dialog");
  }
  expect(inbox.observe(closed)).toBe(true);
  expect(inbox.activity).toBe("idle"); // the main turn ended while the dialog still covered its input
});

test("closing a subagent dialog restores the finished main turn, whether the child asks before or after Stop", () => {
  for (const origin of ["cron", "inbox"] as const) {
   for (const asksFirst of [true, false]) {
    const inbox = new PetInbox();
    inbox.observe({ kind: "prompt-accepted", text: "research" });
    if (asksFirst) inbox.observe({ ...dialog, agent: "lg" });
    inbox.push({ ...message(1, "scheduled work"), origin });
    inbox.observe({ kind: "turn-finished", text: "Waiting for LG" });
    if (!asksFirst) inbox.observe({ ...dialog, agent: "lg" });
    inbox.observe({ kind: "tool-finished", tool: "Bash", agent: "lg" });
    expect(inbox.activity).toBe("dialog");
    expect(texts(inbox)).toEqual([]);
    inbox.observe(closed);
    expect(inbox.activity).toBe("idle");
    expect(texts(inbox)).toEqual(["scheduled work"]);
   }
  }
});

test("a close with no dialog open and a second open are not worth recording", () => {
  const inbox = new PetInbox();
  expect(inbox.observe(closed)).toBe(false);
  expect(inbox.activity).toBe("idle");
  expect(inbox.observe(dialog)).toBe(true);
  expect(inbox.observe({ ...dialog, dialog: "permission" })).toBe(false);
  expect(inbox.activity).toBe("dialog");
});

const message = (id: number, text: string): Message => ({ id, text, status: "received", origin: "cli" });

const texts = (inbox: PetInbox) => inbox.next(25).messages.map((m) => m.text);

test("messages wait while a dialog is open, in order, and leave only when delivered", () => {
  const inbox = new PetInbox();
  inbox.push(message(1, "one"));
  inbox.push(message(2, "two"));
  expect(texts(inbox)).toEqual(["one"]); // idle or busy: fine, the agent queues it
  inbox.observe(dialog);
  expect(inbox.next(25)).toEqual({ messages: [], complete: true });
  inbox.observe(closed);
  expect(texts(inbox)).toEqual(["one"]);
  inbox.delivered(inbox.next(25).messages);
  expect([texts(inbox), inbox.size]).toEqual([["two"], 1]);
});

test("a waiting message can be edited; one that left cannot", () => {
  const inbox = new PetInbox();
  inbox.push(message(1, "one"));
  inbox.push(message(2, "two"));
  inbox.delivered(inbox.next(25).messages);
  expect(inbox.replace(1, "uno")).toBe(false);
  expect(inbox.replace(2, "dos")).toBe(true);
  expect(texts(inbox)).toEqual(["dos"]);
});

/** A new message from the chat, by person `from` in place `place`; `kind` other than message makes it no batch's. */
const chat = (id: number, place = "c1", from = "p1", kind: "message" | "edit" = "message"): Message => ({
  ...message(id, `m${id}`),
  origin: "chat",
  header: { event: { kind, id: `m${id}` }, from: { id: from, name: "Oleg", trust: "owner" }, channel: { id: "c1", kind: "telegram-private", name: "x", audience: "private" } },
  place,
});

/** Hands out everything waiting, batch by batch: their ids, and whether each was complete. */
function drain(inbox: PetInbox, max: number): [number[], boolean][] {
  const batches: [number[], boolean][] = [];
  for (let next = inbox.next(max); next.messages.length > 0; next = inbox.next(max)) {
    batches.push([next.messages.map((m) => m.id), next.complete]);
    inbox.delivered(next.messages);
  }
  return batches;
}

test("new messages in a row from one person in one place go together; the batch may grow until something else waits behind it", () => {
  const inbox = new PetInbox();
  inbox.push(chat(1));
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }], complete: false });
  inbox.push(chat(2));
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }, { id: 2 }], complete: false });
  inbox.push(chat(3, "c2")); // another place
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }, { id: 2 }], complete: true });
  inbox.delivered(inbox.next(25).messages);
  inbox.push(chat(4, "c2", "p2")); // another person
  inbox.push(chat(5, "c2", "p2", "edit")); // an edit: on its own
  inbox.push({ ...message(6, "cli") }); // `house pet send`: on its own, at once
  expect(drain(inbox, 25)).toEqual([[[3], true], [[4], true], [[5], true], [[6], true]]);
});

test("a batch is full at `max`; a boundary the queue does not show closes it", () => {
  const inbox = new PetInbox();
  for (let id = 1; id <= 4; id++) inbox.push(chat(id));
  expect(inbox.next(3)).toMatchObject({ messages: [{ id: 1 }, { id: 2 }, { id: 3 }], complete: true });
  inbox.delivered(inbox.next(3).messages);
  expect(inbox.next(3)).toMatchObject({ messages: [{ id: 4 }], complete: false });
  inbox.close(); // e.g. a message refused after it
  inbox.push(chat(5));
  expect(inbox.next(3)).toMatchObject({ messages: [{ id: 4 }], complete: true });
  inbox.delivered(inbox.next(3).messages);
  expect(inbox.next(3)).toMatchObject({ messages: [{ id: 5 }], complete: false });
  inbox.observe(dialog); // held: boundaries pile up with the messages
  inbox.close();
  inbox.push(chat(6));
  inbox.close();
  inbox.push(chat(7));
  inbox.observe(closed);
  expect(drain(inbox, 3)).toEqual([[[5], true], [[6], true], [[7], false]]);
});

test("polled events wait until idle and do not interrupt the current task", () => {
  const inbox = new PetInbox();
  inbox.observe({ kind: "prompt-accepted", text: "working" });
  inbox.push({ id: 1, text: "new email", status: "received", origin: "inbox" });
  expect(inbox.next(10).messages).toHaveLength(0);
  inbox.observe({ kind: "turn-finished", text: "done" });
  expect(inbox.next(10).messages).toHaveLength(1);
});

test("withdraw takes the messages it picks out of the queue, never one handed out, and keeps the batch boundaries", () => {
  const inbox = new PetInbox();
  const event = (id: number, ref: string): Message => ({ id, text: `event ${id}`, status: "received", origin: "inbox", ref: ref as Message["ref"] });
  inbox.push(message(1, "first"));
  inbox.push(event(2, "house-inbox:cve:a:zd"));
  inbox.push(event(3, "house-inbox:cve:b:zd"));
  inbox.close(); // a boundary after 3
  inbox.push(message(4, "after"));
  inbox.delivered(inbox.next(10).messages); // message 1 is handed out
  expect(inbox.withdraw(m => m.origin === "inbox").map(m => m.id)).toEqual([2, 3]);
  expect(inbox.size).toBe(1);
  expect(inbox.next(10).messages.map(m => m.id)).toEqual([4]);
  expect(inbox.withdraw(() => true).map(m => m.id)).toEqual([4]);
  expect(inbox.size).toBe(0);
});

test("what was handed out leaves the queue by id: withdrawn meanwhile, or something put first, no other message goes with it", () => {
  const inbox = new PetInbox();
  inbox.push(chat(1, "c1"));
  inbox.push(chat(2, "c2"));
  inbox.push({ ...chat(3, "c3"), ref: "r3" as Message["ref"] });
  const handed = inbox.next(25).messages; // [1]
  expect(handed.map((m) => m.id)).toEqual([1]);
  // While it was being sent: it was withdrawn, and 3 was put first.
  inbox.withdraw((m) => m.id === 1);
  inbox.prioritize("r3" as Message["ref"]);
  inbox.delivered(handed);
  expect(inbox.size).toBe(2);
  expect(drain(inbox, 25).map(([ids]) => ids)).toEqual([[3], [2]]);
});

/*
 * The hold mask (p5-design.md §3.4, N1): the messages of a held origin (its plugin off or failed) stay waiting, in place;
 * `next` passes over them for the first message, the batch and the digest.
 */
const scheduled = (id: number): Message => ({ id, text: `task ${id}`, status: "received", origin: "cron" });
/** An inbox event of `source` for place `place`, as an inbox queues it. */
const event = (id: number, source = "alerts", place = "p1"): Message => ({
  id, text: `event ${id}`, status: "received", origin: "inbox", place,
  header: { event: { kind: "message", id: `e${id}` }, from: { id: `source-${source}`, name: source, trust: "guest" }, channel: { id: "c1", kind: "telegram-private", name: "x", audience: "private", meta: { inbox: source } } },
});

test("a held message never stands at the head: what waits behind it goes, first in first out, and it goes once released", () => {
  const inbox = new PetInbox();
  inbox.hold("cron");
  inbox.push(scheduled(1));
  inbox.push(message(2, "two"));
  inbox.push(message(3, "three"));
  expect([inbox.size, inbox.deliverable]).toEqual([3, 2]);
  expect(texts(inbox)).toEqual(["two"]);
  inbox.delivered(inbox.next(25).messages);
  // Busy: the rule that a scheduled task waits for idle is the first unheld message's; a held one holds nothing back.
  inbox.observe({ kind: "prompt-accepted", text: "two" });
  expect(texts(inbox)).toEqual(["three"]);
  inbox.delivered(inbox.next(25).messages);
  expect([inbox.size, inbox.deliverable, inbox.next(25)]).toEqual([1, 0, { messages: [], complete: true }]);
  inbox.release("cron");
  expect(inbox.deliverable).toBe(1);
  expect(texts(inbox)).toEqual([]); // still busy: it waits for idle as ever
  inbox.observe({ kind: "turn-finished", text: "done" });
  expect(texts(inbox)).toEqual(["task 1"]);
});

test("a batch is built from unheld messages only; a boundary after a held message stays a boundary", () => {
  const inbox = new PetInbox();
  inbox.hold("cron");
  inbox.push(chat(1));
  inbox.push(scheduled(2));
  inbox.push(chat(3));
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }, { id: 3 }], complete: false });
  inbox.push(scheduled(4));
  inbox.close(); // a message refused after 4: 5 joins nothing before it
  inbox.push(chat(5));
  expect(drain(inbox, 25)).toEqual([[[1, 3], true], [[5], false]]);
  expect(inbox.queued().map((m) => m.id)).toEqual([2, 4]);
  // A boundary after a held message at the head bounds nothing before it.
  const second = new PetInbox();
  second.hold("cron");
  second.push(scheduled(1));
  second.close();
  second.push(chat(2));
  second.push(chat(3));
  expect(second.next(25)).toMatchObject({ messages: [{ id: 2 }, { id: 3 }], complete: false });
});

test("the inbox digest is built from unheld messages only, and a held inbox gives none", () => {
  const inbox = new PetInbox();
  inbox.hold("cron");
  inbox.push(event(1), true);
  inbox.push(scheduled(2));
  inbox.push(event(3), true);
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }, { id: 3 }], complete: true, digest: true });
  inbox.hold("inbox");
  expect([inbox.deliverable, inbox.next(25)]).toEqual([0, { messages: [], complete: true }]);
  inbox.release("inbox");
  inbox.release("cron");
  // Released, the scheduled task is back in its place: it ends the digest before it.
  expect(inbox.next(25)).toMatchObject({ messages: [{ id: 1 }], digest: true });
});

test("withdrawal takes held messages as ever, and `masks` says when a pick holds a held one", () => {
  const inbox = new PetInbox();
  inbox.push(event(1));
  inbox.push(message(2, "two"));
  const picked = inbox.next(25).messages;
  inbox.hold("inbox");
  expect(inbox.masks(picked)).toBe(true);
  expect(inbox.masks([message(2, "two")])).toBe(false);
  expect(inbox.withdraw((m) => m.origin === "inbox").map((m) => m.id)).toEqual([1]);
  expect([inbox.size, inbox.deliverable]).toEqual([1, 1]);
  inbox.release("inbox");
  expect(inbox.masks(picked)).toBe(false);
});
