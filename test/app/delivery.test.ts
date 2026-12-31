import { expect, spyOn, test } from "bun:test";
import { inboxesFor } from "../plugins/inbox-kit";
import { runOutcome } from "../../src/plugins/cron/store";
import { cronsOf } from "../cron-rows";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, Exec, ScreenDialog, SendResult } from "../../src/core/agent";
import type { AgentEvent } from "../../src/core/agent-events";
import type { MessageRef } from "../../src/core/channel";
import type { Header } from "../../src/core/header";
import type { Message } from "../../src/core/message";
import type { DialogAnswer, DialogQuestion } from "../../src/core/dialog";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { codexAppServer } from "../plugins/codex-kit";
import { Delivery, PAUSED_FENCE, type AskPerson, type DeliveryUpdate } from "../../src/app/delivery";
import type { AttachmentFetcher } from "../../src/app/attachments";
import type { Attachment, FileRef } from "../../src/core/attachment";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { queuedInboxGone } from "../../src/core/house-inboxes";
import { fakeClock, tempDir, waitFor } from "../helpers";

const dialog: AgentEvent = { kind: "dialog-opened", dialog: "question", summary: "?" };

/** The header of a new message from the person (Household's id `m<n>`), as Chat makes it. */
const fromChat = (n: number, relayed = false): Header => ({
  event: { kind: "message", id: `m${n}`, ...(relayed ? { relayed: true as const } : {}) },
  from: { id: "p1", name: "Oleg", trust: "owner" },
  channel: { id: "c1", kind: "telegram-private", name: "Telegram Bot DM (threaded)", audience: "private", meta: { username: "oleg" } },
});

/** The ids of the messages a prompt carries (a batch's, in order, or the one message's): from their headers. */
function idsIn(prompt: string): string[] {
  const lines = prompt.split("\n");
  const headers = lines.flatMap((line, i) => (line === "<household-header>" ? [JSON.parse(lines[i + 1]!).event] : []));
  return headers.map((event) => event.id ?? event.kind);
}

/** The bodies of the messages a prompt carries, in order: what is between their content tags. */
const contentsIn = (prompt: string) => [...prompt.matchAll(/<household-content>\n([^]*?)\n<\/household-content>/g)].map((match) => match[1]);

/**
 * An agent whose payloads are already events, or `{ waits }` for a dialog that waits for its answer (the
 * person's is `answer()`); `send` and `dialogVisible` answer from the given lists.
 */
function setup(
  options: {
    nativeClaude?: boolean;
    /** Its harness's own limit on a dialog's wait (`AgentAdapter.dialogWaitMs`). */
    dialogWaitMs?: number;
    deliveryPolicy?: (house: string, pet: string) => { blocked: boolean; firstRef?: MessageRef };
    memory?: () => {revision: number | string; text: string};
    sanitizeEvent?: (house: string, pet: string, event: AgentEvent) => AgentEvent;
    sends?: (SendResult | Promise<SendResult>)[];
    visible?: () => Promise<boolean | undefined>;
    idle?: () => Promise<boolean>;
    eventsPerSecond?: number;
    store?: SqliteStore;
    answer?: (signal?: AbortSignal) => Promise<DialogAnswer | undefined> | DialogAnswer | undefined;
    attachments?: Pick<AttachmentFetcher, "fetch">;
    /** What runs in the pet's VM (the agent's own calls through Household). */
    exec?: Exec;
    screenDialog?: AgentAdapter["screenDialog"];
    /** What a stop waits for before its key (the adapter reading its screen): a hold may land meanwhile. */
    interrupting?: () => Promise<void>;
    /** The bot's live incarnation, as the daemon's records have it. */
    incarnation?: () => string | undefined;
    /** Told of each refusal kept to retry (the daemon's harness watch). */
    refused?: (house: string, pet: string) => void;
    /** What happens before the pet's mailbox is made (the start's held origins, say). */
    beforePets?: (delivery: Delivery) => void;
    /** Whether a queued message is no longer to be given at all (the daemon's: an inbox event of a generation no longer live). */
    generationGone?: (house: string, message: Message) => boolean;
    /** The first wait before a refused message is tried again, in real ms (default 10). */
    retryMs?: number;
  } = {},
) {
  const sends = [...(options.sends ?? [])];
  const interrupts: string[] = [];
  const sent: { text: string; at: number; canSubmit: () => boolean }[] = [];
  const agent: AgentAdapter = { envNames: [],
    name: "fake",
    label: "Fake",
    imageContext: "/",
    home: "/",
    env: () => ({}),
    models: ["m"],
    defaultModel: "m",
    providers: ["anthropic"],
    keys: [{ provider: "anthropic", kind: "test", match: { prefix: "" }, env: {}, wire: [] }],
    keyProblem: "not a key",
    credentialHeaders: [],
    // Its prompts may come back in Claude Code's paste envelope, as they did for every harness before it was declared.
    sameSubmission: claudeCodeTmux.sameSubmission,
    ...(options.dialogWaitMs === undefined ? {} : { dialogWaitMs: options.dialogWaitMs }),
    isReady: async () => ({ ready: true }),
    isIdle: options.idle ?? (async () => true),
    translate: options.nativeClaude ? claudeCodeTmux.translate : (payload) => ("waits" in (payload as object) ? [dialog] : [payload as AgentEvent]),
    dialogs: options.nativeClaude ? claudeCodeTmux.dialogs : {
      ask: (payload) => (payload as { waits?: DialogQuestion }).waits,
      answer: (_, answer) => ({ answered: answer }),
    },
    async send(_, text, canSubmit) {
      sent.push({ text, at: Date.now(), canSubmit });
      return (await sends.shift()) ?? { status: "sent" };
    },
    dialogVisible: options.visible ?? (async () => false),
    ...(options.screenDialog ? { screenDialog: options.screenDialog } : {}),
    async interrupt(_exec, still) {
      await options.interrupting?.();
      // Asked right before the key, as an adapter does.
      if (still && !still()) return { status: "fenced" };
      interrupts.push("Escape");
      return { status: "stopped" };
    },
  };
  const lines: string[] = [];
  const log = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  const timing = { retryMs: options.retryMs ?? 10, watchMs: 10, eventsPerSecond: options.eventsPerSecond ?? 100, reportMs: 50, batchMs: 1_200, batchMax: 25 };
  const store = options.store ?? new SqliteStore(":memory:");
  const updates: DeliveryUpdate[] = [];
  const asked: DialogQuestion[] = [];
  const limits: (number | undefined)[] = [];
  const ask: AskPerson = async (_house, _pet, dialog, signal, limitMs) => {
    asked.push(dialog);
    limits.push(limitMs);
    return options.answer?.(signal);
  };
  const clock = fakeClock();
  const delivery = new Delivery({ events: log, execIn: () => options.exec ?? (async () => ({ ok: true, output: "" })), store, report: (update) => updates.push(update), askPerson: ask, timing, clock, memoryContext: options.memory, attachments: options.attachments, sanitizeEvent: options.sanitizeEvent, deliveryPolicy: options.deliveryPolicy, incarnationOf: options.incarnation, refused: options.refused, generationGone: options.generationGone });
  const pet = { house: "work", pet: "sibling", agent, model: "m", key: "k", keyUse: { kind: "test", env: {}, wire: [] } };
  options.beforePets?.(delivery);
  delivery.setPets([pet]);
  const post = (event: AgentEvent) => delivery.onPayload("work", "sibling", event);
  const has = (text: string) => lines.filter((line) => line.includes(text)).length;
  const send = (text: string, ref?: string) =>
    delivery.send("work", "sibling", { text, origin: ref ? "chat" : "cli", ref: ref as MessageRef | undefined });
  /** The person edits message `of`; this version of it is `ref`. */
  const edit = (of: string, ref: string, text: string) =>
    delivery.send("work", "sibling", { text, origin: "chat", ref: ref as MessageRef, edits: of as MessageRef });
  const statuses = () => store.unfinished("work", "sibling").map((m) => `${m.text}:${m.status}`);
  /** The person writes message `n` (ref `r<n>`) in `place`; it may go in a batch. */
  const say = (n: number, place = "c1", relayed = false) =>
    delivery.send("work", "sibling", { text: `text ${n}`, origin: "chat", ref: `r${n}` as MessageRef, header: fromChat(n, relayed), place });
  /** What each send carried, by Household's ids. */
  const prompts = () => sent.map(({ text }) => idsIn(text));
  return { delivery, pet, agent, sent, lines, post, has, send, edit, store, updates, statuses, asked, limits, clock, say, prompts, interrupts };
}

test("automatic review decisions remain inline progress after ordinary events exhaust the budget and never become notices", async () => {
  const { delivery, post, updates } = setup({ eventsPerSecond: 1 });
  try {
    for (let i = 0; i < 12; i++) await post({ kind: "notification", text: "internal diagnostic" });
    for (const status of ["inProgress", "approved", "denied"] as const) {
      await post({ kind: "tool-review", review: `review-${status}`, call: "command", turn: "turn1", status });
    }
    expect(updates.filter(update => update.kind === "notification")).toEqual([]);
    expect(updates.filter(update => update.kind === "progress")).toHaveLength(3);
  } finally { delivery.stop(); }
});

test("a retained pet uses its reloaded adapter and keeps its queued and delivered messages", async () => {
  const { delivery, pet, sent, send, say, statuses, clock, post } = setup();
  const calls: string[] = [];
  const adapter: AgentAdapter = {
    ...pet.agent,
    name: "replacement",
    translate(payload) {
      calls.push("translate");
      return [payload as AgentEvent];
    },
    async send(_, text) {
      calls.push(`send:${contentsIn(text).join(",")}`);
      return { status: "sent" };
    },
    async dialogVisible() {
      calls.push("screen");
      return false;
    },
    async interrupt() {
      calls.push("interrupt");
      return { status: "stopped" };
    },
  };
  try {
    send("already delivered");
    await waitFor(() => statuses().includes("already delivered:delivered"));
    say(1); // A chat batch is still waiting for its quiet window.
    delivery.setPets([{ ...pet, agent: adapter }]);
    expect(statuses()).toEqual(["already delivered:delivered", "text 1:received"]);
    delivery.answered("work", "sibling");
    expect(statuses()).toEqual(["text 1:received"]);
    clock.tick(1_200);
    await waitFor(() => statuses().includes("text 1:delivered"));
    expect(sent.length).toBe(1); // Only the first message used the old adapter.
    await delivery.adopt([{ ...pet, agent: adapter }]);
    await post({ kind: "prompt-accepted", text: "next turn" });
    expect(await delivery.interrupt("work", "sibling", async () => false)).toEqual({ status: "stopped" });
    expect(calls).toEqual(["send:text 1", "screen", "translate", "interrupt"]);
  } finally {
    delivery.stop();
  }
});

test("the model a session says it runs is in the log line of its start", async () => {
  const { delivery, post, has } = setup();
  try {
    await post({ kind: "session-started", model: "claude-sonnet-5-5" });
    expect(has("session started (claude-sonnet-5-5)")).toBe(1);
  } finally {
    delivery.stop();
  }
});

test("a refused message is retried with growing waits, and the reason is logged once", async () => {
  const refused = { status: "refused", reason: "the input box is not empty" } as const;
  const { delivery, sent, has, send } = setup({ sends: [refused, refused, refused, refused] });
  try {
    send("hi");
    await waitFor(() => has("message delivered") === 1);
    expect(sent.map((attempt) => attempt.text)).toEqual(["hi", "hi", "hi", "hi", "hi"]);
    const waits = sent.slice(1).map((attempt, i) => attempt.at - sent[i]!.at);
    // Each at least its own wait, 10, 20, 40, 80 ms (a ms off for the clock's rounding). A busy machine only makes a wait
    // longer, and by about as much for each, so their ratio says nothing there; a lower bound holds whatever the load.
    waits.forEach((wait, i) => expect(wait).toBeGreaterThanOrEqual(10 * 2 ** i - 1));
    expect(has("message kept in queue (the input box is not empty)")).toBe(1);
  } finally {
    delivery.stop();
  }
});

/**
 * Drives a bot whose harness refuses, its own retries put off (`retryMs` long): each step a minute on the fake clock,
 * then a retry at once, as its backoff would, until it was asked to type once more.
 */
async function refuseFor(s: ReturnType<typeof setup>, steps: number, minute = 60_000): Promise<void> {
  for (let step = 0; step < steps; step++) {
    const before = s.sent.length;
    s.clock.tick(minute);
    // Asked again until it types (a retry while the last refusal is still being settled is a no-op).
    const deadline = Date.now() + 2_000;
    while (s.sent.length === before) {
      if (Date.now() > deadline) throw new Error("not typed again");
      s.delivery.retry("work", "sibling");
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
  }
}
/** `n` sends that each come to `result`. */
const times = (n: number, result: SendResult): SendResult[] => Array.from({ length: n }, () => result);
/** Its own retries put off: the test drives them (`refuseFor`). */
const SLOW_RETRY = 600_000;

test("QA280 M1: a harness that refuses every message for 5 minutes in a row has its person told once that they wait; once one goes, a new stretch counts anew", async () => {
  const refused = { status: "refused", reason: "the input box is not empty" } as const;
  const s = setup({ retryMs: SLOW_RETRY, sends: [...times(12, refused), { status: "sent" }, ...times(3, refused)] });
  const blocked = () => s.updates.filter((update) => update.kind === "blocked");
  try {
    s.send("hi");
    await waitFor(() => s.has("message kept in queue") === 1);
    await refuseFor(s, 4);
    expect(blocked()).toEqual([]);
    await refuseFor(s, 1);
    expect(blocked()).toMatchObject([{ kind: "blocked", house: "work", pet: "sibling", messages: [{ text: "hi" }], reason: "the input box is not empty" }]);
    expect(s.has("its harness has refused messages for 5 min (the input box is not empty)")).toBe(1);
    // Refused on: told once.
    await refuseFor(s, 6);
    expect(blocked()).toHaveLength(1);
    await refuseFor(s, 1);
    await waitFor(() => s.has("message delivered") === 1);
    // One went: refused again later, a new stretch counts from then.
    s.send("again");
    await waitFor(() => s.sent.length === 14);
    await refuseFor(s, 2);
    expect(blocked()).toHaveLength(1);
  } finally {
    s.delivery.stop();
  }
});

test("QA280 M1: no word of a blocked bot across a dialog on its screen, nor across a pause between refusals; once told, a dialog meanwhile tells nothing new", async () => {
  const refused = { status: "refused", reason: "the input box is not empty" } as const;
  const dialog = { status: "refused", reason: "a dialog is on screen", blockedBy: "dialog" } as const;
  // A dialog on screen (its own card asks) ends a stretch: 4 minutes before it and 4 after are no 5 in a row.
  const onScreen = setup({ retryMs: SLOW_RETRY, sends: [...times(5, refused), dialog, ...times(6, refused)] });
  try {
    onScreen.send("hi");
    await waitFor(() => onScreen.has("message kept in queue") === 1);
    await refuseFor(onScreen, 4);
    // The dialog refused, and closed again (its screen shows none).
    await refuseFor(onScreen, 1, 1_000);
    await waitFor(() => onScreen.has("dialog closed") >= 1);
    await refuseFor(onScreen, 4);
    expect(onScreen.updates.filter((update) => update.kind === "blocked")).toEqual([]);
  } finally {
    onScreen.delivery.stop();
  }
  // A pause (nothing typed for longer than retries ever wait): the time between doesn't count.
  const paused = setup({ retryMs: SLOW_RETRY, sends: times(20, refused), visible: async () => true, answer: () => new Promise(() => {}) });
  const told = () => paused.updates.filter((update) => update.kind === "blocked");
  try {
    paused.send("hi");
    await waitFor(() => paused.has("message kept in queue") === 1);
    await refuseFor(paused, 1, 301_000);
    await refuseFor(paused, 4);
    expect(told()).toEqual([]);
    await refuseFor(paused, 1);
    expect(told()).toHaveLength(1);
    // Told: a dialog opened and closed meanwhile (the message held back by it) tells nothing new.
    await paused.post({ kind: "dialog-opened", dialog: "permission", summary: "Bash: rm", input: "fa" });
    paused.clock.tick(60_000);
    paused.delivery.retry("work", "sibling");
    await Bun.sleep(20);
    await paused.post({ kind: "dialog-closed" });
    await refuseFor(paused, 6);
    expect(told()).toHaveLength(1);
  } finally {
    paused.delivery.stop();
  }
});

test("QA280 M1: a blocked bot is told with what someone waits an answer to; with only a group line addressed to nobody, not yet", async () => {
  const refused = { status: "refused", reason: "the input box is not empty" } as const;
  const s = setup({ retryMs: SLOW_RETRY, sends: times(20, refused) });
  const blocked = () => s.updates.filter((update) => update.kind === "blocked");
  try {
    s.delivery.send("work", "sibling", { text: "nobody's", origin: "chat", ref: "r1" as MessageRef, header: { ...fromChat(1), group: { addressed: false } }, place: "c1" });
    s.clock.tick(2_000);
    s.delivery.retry("work", "sibling");
    await waitFor(() => s.has("message kept in queue") === 1);
    await refuseFor(s, 6);
    expect(blocked()).toEqual([]);
    s.delivery.send("work", "sibling", { text: "for you", origin: "chat", ref: "r2" as MessageRef, header: fromChat(2), place: "c1" });
    await refuseFor(s, 1);
    expect(blocked()).toMatchObject([{ messages: [{ text: "for you" }] }]);
  } finally {
    s.delivery.stop();
  }
});

test("each refusal kept to retry is told to whoever watches the bot's harness (it may be gone from its VM)", async () => {
  const refused = { status: "refused", reason: "Its harness is not ready for input" } as const;
  const told: string[] = [];
  const { delivery, has, send } = setup({ sends: [refused, refused, refused], refused: (house, pet) => told.push(`${house}/${pet}`) });
  try {
    send("hi");
    await waitFor(() => has("message delivered") === 1);
    expect(told).toEqual(["work/sibling", "work/sibling", "work/sibling"]);
  } finally {
    delivery.stop();
  }
});

test("a message that may sit typed in the input is never typed again; the next one goes on", async () => {
  const { delivery, sent, has, send } = setup({ sends: [{ status: "stuck", reason: "no Enter" }] });
  try {
    send("one");
    send("two");
    await waitFor(() => has("message delivered") === 1);
    await Bun.sleep(50);
    expect(sent.map((attempt) => attempt.text)).toEqual(["one", "two"]);
    expect(has("ERROR bot work/sibling: message typed but not submitted (no Enter)")).toBe(1);
  } finally {
    delivery.stop();
  }
});

test("the agent is told not to submit once a dialog opens during the send", async () => {
  const { delivery, sent, post, send } = setup();
  try {
    send("hi");
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.canSubmit()).toBe(true);
    await post(dialog);
    expect(sent[0]!.canSubmit()).toBe(false);
  } finally {
    delivery.stop();
  }
});

test("a dialog dismissed without a word from the agent is closed once the screen shows none", async () => {
  const answers = [true, true, false];
  const { delivery, sent, post, has, send } = setup({ visible: async () => answers.shift() ?? false });
  try {
    await post({ kind: "prompt-accepted", text: "x" });
    await post(dialog);
    send("after");
    await Bun.sleep(5);
    expect(sent).toEqual([]);
    await waitFor(() => sent.length === 1);
    expect(answers).toEqual([]);
    expect(has("dialog closed")).toBe(1);
  } finally {
    delivery.stop();
  }
});

test("a screen look that started before a new dialog opened cannot close it", async () => {
  let answer = (_: boolean) => {};
  const { delivery, post, has } = setup({ visible: () => new Promise((resolve) => (answer = resolve)) });
  try {
    await post(dialog);
    await Bun.sleep(30); // the look is under way
    await post({ kind: "dialog-closed" });
    await post({ ...dialog, summary: "second" });
    answer(false);
    await Bun.sleep(5);
    expect(has("dialog closed")).toBe(1); // only the explicit one
    expect(has("dialog open (question): second")).toBe(1);
  } finally {
    delivery.stop();
  }
});

test("a pet adopted with a dialog on screen holds its messages", async () => {
  const { delivery, pet, sent, has, send } = setup({ visible: async () => true });
  try {
    await delivery.adopt([pet]);
    expect(has("dialog open (unknown): already on screen")).toBe(1);
    send("x");
    await Bun.sleep(30);
    expect(sent).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("events over the pet's rate are dropped and counted in one line", async () => {
  const { delivery, lines, post, has } = setup({ eventsPerSecond: 1 }); // a burst of 10
  try {
    for (let i = 0; i < 30; i++) await post({ kind: "notification", text: `n${i}` });
    expect(has("notification: n")).toBe(10);
    await waitFor(() => has("dropped") === 1);
    expect(lines.at(-1)).toContain("ERROR bot work/sibling: dropped 20 events over 1/s");
  } finally {
    delivery.stop();
  }
});

test("over the rate progress goes; turns' starts and ends never", async () => {
  const { delivery, post, updates } = setup({ eventsPerSecond: 1 }); // a burst of 10
  try {
    for (let i = 0; i < 14; i++) await post({ kind: "tool-started", tool: "Bash", summary: `s${i}` });
    const steps = () => updates.filter((update) => update.kind === "progress" && update.event.kind === "tool-started").length;
    expect(steps()).toBe(10);
    await post({ kind: "turn-finished", text: "done", turn: "t1" });
    await post({ kind: "prompt-accepted", text: "next", turn: "t2" });
    expect(updates.slice(-2).map((update) => update.kind)).toEqual(["turn-finished", "turn-started"]);
  } finally {
    delivery.stop();
  }
});

test("statuses: received → delivered → answered at the end of the turn; a stuck message fails", async () => {
  const { delivery, send, post, store, updates, statuses } = setup({ sends: [{ status: "sent" }, { status: "stuck", reason: "no Enter" }] });
  try {
    send("one", "m1");
    send("two");
    await waitFor(() => updates.length === 2);
    expect(updates.map((u) => u.kind)).toEqual(["delivered", "failed"]);
    expect(updates[1]).toMatchObject({ why: "stuck", messages: [{ text: "two", status: "failed" }] });
    expect(statuses()).toEqual(["one:delivered"]);
    await post({ kind: "turn-finished", text: "done" });
    expect(statuses()).toEqual([]);
    expect(store.byRef("work", "m1" as MessageRef)).toMatchObject({ pet: "sibling", status: "answered" });
    expect(updates.at(-1)).toEqual({ kind: "turn-finished", house: "work", pet: "sibling", text: "done" }); // its closing words
  } finally {
    delivery.stop();
  }
});

test("a reply marks what the pet was given as answered", async () => {
  const { delivery, send, updates, statuses } = setup();
  try {
    send("one");
    await waitFor(() => updates.length === 1);
    delivery.answered("work", "sibling");
    expect(statuses()).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("after a restart, queued messages are delivered; those already with the pet fail as interrupted", async () => {
  const store = new SqliteStore(":memory:");
  const busy = { status: "refused", reason: "busy" } as const;
  const first = setup({ store, sends: [{ status: "sent" }, busy, busy, busy, busy, busy] });
  first.send("given");
  first.send("queued");
  await waitFor(() => first.updates.length === 1);
  first.delivery.stop();
  expect(first.statuses()).toEqual(["given:delivered", "queued:received"]);

  const second = setup({ store });
  try {
    await waitFor(() => second.sent.length === 1);
    expect(second.sent[0]!.text).toBe("queued");
    expect(second.updates[0]).toMatchObject({ kind: "failed", why: "interrupted", messages: [{ text: "given" }] });
    await waitFor(() => second.updates.length === 2);
    expect(second.statuses()).toEqual(["queued:delivered"]);
  } finally {
    second.delivery.stop();
  }
});

test("mailboxes a reload makes before the chat routes to them fail and tell what was interrupted only once it does, each once; a start that fails before leaves them to the next", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const chair = <T extends { pet: string }>(pet: T): T => ({ ...pet, pet: "chair" });
  // A start that fails after making the mailboxes, before the chat opens: nothing told, nothing failed yet.
  const failed = setup({ store });
  try {
    failed.delivery.setPets([failed.pet, chair(failed.pet)], [], { flush: false });
    expect(store.unfinished("work", "chair").map((message) => message.status)).toEqual(["delivered"]);
    expect(failed.updates.filter((update) => update.kind === "failed")).toEqual([]);
  } finally {
    failed.delivery.stop();
  }
  // The next start: made again (twice, as a reload that lost the bot and got it back), told once the chat routes.
  const { delivery, pet, updates } = setup({ store });
  try {
    delivery.setPets([pet, chair(pet)], [], { flush: false });
    delivery.setPets([pet], [], { flush: false });
    delivery.setPets([pet, chair(pet)], [], { flush: false });
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
    delivery.tellInterrupted();
    delivery.tellInterrupted();
    expect(updates.filter((update) => update.kind === "failed")).toMatchObject([{ kind: "failed", house: "work", pet: "chair", why: "interrupted", messages: [{ text: "given" }] }]);
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a bot whose VM ran on through the restart keeps what it had been given: its turn answers it, and nobody is told it was lost", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "sleep then reply", origin: "chat", place: "c1" }, "delivered");
  let idle = false;
  const { delivery, pet, updates, clock } = setup({ store, idle: async () => idle });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
    expect(store.unfinished("work", "chair").map((message) => message.status)).toEqual(["delivered"]);
    // Busy past the quiet wait: still its own.
    clock.tick(60_000);
    await Bun.sleep(5);
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
    // Its turn ends: what it had been given is answered.
    await delivery.onPayload("work", "chair", { kind: "turn-finished", text: "SLEEP-DONE" });
    idle = true;
    clock.tick(120_000);
    await Bun.sleep(5);
    expect(store.unfinished("work", "chair")).toEqual([]);
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a bot whose VM ran on through the restart, its turn lost meanwhile (idle, unanswered), has its person told once", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates, clock } = setup({ store, idle: async () => true });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
    clock.tick(60_000);
    await waitFor(() => updates.some((update) => update.kind === "failed"));
    clock.tick(60_000);
    await Bun.sleep(5);
    expect(updates.filter((update) => update.kind === "failed")).toMatchObject([{ kind: "failed", why: "interrupted", messages: [{ text: "given" }] }]);
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a bot whose VM ran on through the restart, then restarted (or a new session), has its person told what it had been given is lost", async () => {
  for (const end of ["restarted", "session"] as const) {
    const store = new SqliteStore(":memory:");
    store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
    const { delivery, pet, updates } = setup({ store, idle: async () => false });
    try {
      delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
      delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
      if (end === "restarted") delivery.restarted("work", "chair");
      else await delivery.onPayload("work", "chair", { kind: "session-started" });
      expect(updates.filter((update) => update.kind === "failed")).toMatchObject([{ kind: "failed", why: "interrupted", messages: [{ text: "given" }] }]);
      expect(store.unfinished("work", "chair")).toEqual([]);
    } finally {
      delivery.stop();
    }
  }
});

test("a turn of a VM that ran on, ending while Household starts (before the bots are placed), answers what it had: nobody is told it was lost", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates, clock } = setup({ store, idle: async () => true });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    // Its turn ends (its reply came through its reply tool) before the reload has placed the bots.
    await delivery.onPayload("work", "chair", { kind: "turn-finished", text: "done" });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    clock.tick(60_000);
    await Bun.sleep(5);
    clock.tick(60_000);
    await Bun.sleep(5);
    expect(updates.filter((update) => update.kind === "failed" || update.kind === "silent")).toEqual([]);
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a bot restarted while Household starts, before the bots are placed, has what it had been given told once the chat routes, never before", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates } = setup({ store, idle: async () => false });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.restarted("work", "chair");
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    expect(updates.filter((update) => update.kind === "failed")).toMatchObject([{ kind: "failed", why: "interrupted", messages: [{ text: "given" }] }]);
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a resumed turn never seen idle that answers nothing for 15 minutes has its person told once that the reply may not come; its end still answers", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  let looks = 0;
  const { delivery, pet, updates, clock } = setup({ store, idle: async () => { looks++; return false; } });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    for (let minute = 1; minute < 15; minute++) { clock.tick(60_000); await Bun.sleep(2); }
    expect(updates.filter((update) => update.kind === "silent" || update.kind === "failed")).toEqual([]);
    clock.tick(60_000);
    await waitFor(() => updates.some((update) => update.kind === "silent"));
    const seen = looks;
    for (let minute = 0; minute < 10; minute++) { clock.tick(60_000); await Bun.sleep(2); }
    expect(looks).toBe(seen); // followed no more
    expect(updates.filter((update) => update.kind === "silent" || update.kind === "failed")).toMatchObject([{ kind: "silent", messages: [{ text: "given" }] }]);
    expect(store.unfinished("work", "chair").map((message) => message.status)).toEqual(["delivered"]);
    await delivery.onPayload("work", "chair", { kind: "turn-finished", text: "late" });
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("a resumed turn that visibly works is never said to be late; 15 quiet minutes after its last event, it is, once", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates, clock } = setup({ store, idle: async () => false });
  const silent = () => updates.filter((update) => update.kind === "silent" || update.kind === "failed");
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    // Its tools report every 30 s for 16 minutes, then a quiet minute: it works, so nothing is said.
    for (let at = 0; at < 32; at++) {
      clock.tick(30_000);
      await delivery.onPayload("work", "chair", { kind: "tool-started", tool: "Bash", summary: "make", call: `c${at}` });
    }
    clock.tick(60_000);
    await Bun.sleep(5);
    expect(silent()).toEqual([]);
    // Then quiet: 15 minutes after its last event (one of them gone already), its person is told once.
    for (let minute = 2; minute < 15; minute++) { clock.tick(60_000); await Bun.sleep(2); }
    expect(silent()).toEqual([]);
    clock.tick(60_000);
    await waitFor(() => silent().length === 1);
    for (let minute = 0; minute < 5; minute++) { clock.tick(60_000); await Bun.sleep(2); }
    expect(silent()).toMatchObject([{ kind: "silent", messages: [{ text: "given" }] }]);
  } finally {
    delivery.stop();
  }
});

test("a resumed turn is a turn: a stop presses one (its person then told nothing more), and what it does keeps its quiet watch from looking", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates, interrupts, clock } = setup({ store, idle: async () => true });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    expect(updates).toContainEqual(expect.objectContaining({ kind: "turn-resumed", pet: "chair", messages: [expect.objectContaining({ text: "given" })] }));
    expect(delivery.activity("work", "chair")).toBe("busy");
    expect(await delivery.interrupt("work", "chair", async () => false)).toEqual({ status: "stopped" });
    expect(interrupts).toEqual(["Escape"]);
    clock.tick(120_000);
    await Bun.sleep(5);
    expect(updates.filter((update) => update.kind === "failed" || update.kind === "silent")).toEqual([]);
  } finally {
    delivery.stop();
  }
  // Events while it works put off the look at whether it is idle: only a quiet minute after the last one.
  const again = new SqliteStore(":memory:");
  again.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const busy = setup({ store: again, idle: async () => true });
  try {
    busy.delivery.setPets([busy.pet, { ...busy.pet, pet: "chair" }], [], { flush: false });
    busy.delivery.tellInterrupted([{ house: "work", pet: "chair" }]);
    busy.clock.tick(50_000);
    await busy.delivery.onPayload("work", "chair", { kind: "tool-started", tool: "Bash", summary: "sleep 90", call: "c1" });
    busy.clock.tick(20_000);
    await Bun.sleep(5);
    expect(busy.updates.filter((update) => update.kind === "failed")).toEqual([]);
    busy.clock.tick(40_000);
    await waitFor(() => busy.updates.some((update) => update.kind === "failed"));
    expect(delivery.activity("work", "chair")).toBeUndefined();
    expect(busy.delivery.activity("work", "chair")).toBe("idle");
  } finally {
    busy.delivery.stop();
  }
});

test("a bot this restart started anew (not kept running) has what it had been given told as lost at once", async () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "chat", place: "c1" }, "delivered");
  const { delivery, pet, updates } = setup({ store });
  try {
    delivery.setPets([pet, { ...pet, pet: "chair" }], [], { flush: false });
    delivery.tellInterrupted([]);
    expect(updates.filter((update) => update.kind === "failed")).toMatchObject([{ kind: "failed", why: "interrupted", messages: [{ text: "given" }] }]);
  } finally {
    delivery.stop();
  }
});

test("a message the channel replays (same ref) is taken once", async () => {
  const { delivery, send, sent } = setup();
  try {
    send("hi", "m1");
    send("hi", "m1");
    await Bun.sleep(30);
    expect(sent.map((attempt) => attempt.text)).toEqual(["hi"]);
  } finally {
    delivery.stop();
  }
});

test("an edit goes to the pet Chat names, never to the one that got the original: that one's queued copy stays as it was", async () => {
  const { delivery, send, store, statuses, post } = setup();
  try {
    await post({ kind: "dialog-opened", dialog: "question", summary: "?" }); // nothing goes out
    send("helo", "m1"); // queued for sibling
    // Chair is no pet this Delivery runs: the edit is for chair all the same, not moved to sibling.
    expect(() => delivery.send("work", "chair", { text: "hello", origin: "chat", ref: "m1.1" as MessageRef, edits: "m1" as MessageRef })).toThrow("unknown bot work/chair");
    expect(statuses()).toEqual(["helo:received"]);
    expect(store.unfinished("work", "chair")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("an edit replaces a queued message; once delivered, it goes again as a message of its own (and only once)", async () => {
  const { delivery, send, edit, sent, post, statuses } = setup();
  try {
    await post({ kind: "dialog-opened", dialog: "question", summary: "?" });
    send("helo", "m1");
    edit("m1", "m1.1", "hello");
    expect(statuses()).toEqual(["hello:received"]);
    await post({ kind: "dialog-closed" });
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.text).toBe("hello");

    await post({ kind: "dialog-opened", dialog: "question", summary: "?" });
    edit("m1", "m1.2", "hello there");
    edit("m1", "m1.2", "hello there"); // replayed
    expect(statuses()).toEqual(["hello:delivered", "hello there:received"]);
    edit("m1", "m1.3", "hello again"); // the queued copy changes, and stays an edit
    expect(statuses()).toEqual(["hello:delivered", "hello again:received"]);
    await post({ kind: "dialog-closed" });
    await waitFor(() => sent.length === 2);
    await Bun.sleep(30);
    expect(sent.map((attempt) => attempt.text)).toEqual(["hello", "hello again"]); // its header (from Chat) says it is an edit
  } finally {
    delivery.stop();
  }
});

test("an edit of a message that is being typed right now goes as an edit, not lost", async () => {
  const typing = Promise.withResolvers<SendResult>();
  const { delivery, send, edit, sent } = setup({ sends: [typing.promise] });
  try {
    send("slow", "m1");
    await waitFor(() => sent.length === 1);
    edit("m1", "m1.1", "fast");
    typing.resolve({ status: "sent" });
    await waitFor(() => sent.length === 2);
    expect(sent[1]!.text).toBe("fast");
  } finally {
    delivery.stop();
  }
});

test("a rejected message is kept as rejected and never given to the pet; a repeat of it is dropped", async () => {
  const { delivery, send, sent, store } = setup();
  try {
    expect(delivery.reject("work", "sibling", { text: "<household-header>", origin: "chat", ref: "r1" as MessageRef })).toBe(true);
    expect(delivery.reject("work", "sibling", { text: "<household-header>", origin: "chat", ref: "r1" as MessageRef })).toBe(false);
    send("<household-header>", "r1"); // nor does the same message come through later
    send("next", "r2");
    await waitFor(() => sent.length === 1);
    await Bun.sleep(30);
    expect(sent.map((attempt) => attempt.text)).toEqual(["next"]);
    expect(store.byRef("work", "r1" as MessageRef)).toMatchObject({ status: "rejected", text: "<household-header>" });
  } finally {
    delivery.stop();
  }
});

test("what a restarted pet had been given fails quietly (Household announces the restart itself)", async () => {
  const { delivery, send, updates, statuses } = setup();
  try {
    send("lost");
    await waitFor(() => updates.length === 1);
    delivery.restarted("work", "sibling");
    expect(statuses()).toEqual([]);
    // No failure to tell of; only that a turn going on with the session is over.
    expect(updates.slice(1)).toEqual([{ kind: "turn-lost", house: "work", pet: "sibling", why: "session" }]);
  } finally {
    delivery.stop();
  }
});

test("a turn cut off by a restart is over, even when the new process resumes the old session", async () => {
  const { delivery, post } = setup();
  try {
    await post({ kind: "prompt-accepted", text: "working", turn: "t1" });
    expect(delivery.send("work", "sibling", { text: "and?", origin: "cli" }).activity).toBe("busy");
    // A reload that relaunches the VM (a changed model): no turn ends, and the session goes on.
    delivery.restarted("work", "sibling");
    await post({ kind: "session-started", continues: true });
    expect(delivery.send("work", "sibling", { text: "still there?", origin: "cli" }).activity).toBe("idle");
  } finally {
    delivery.stop();
  }
});

test("a message redelivered after a restart has the same header", async () => {
  const store = new SqliteStore(":memory:");
  const header: Header = {
    event: { kind: "message", id: "m1" },
    from: { id: "p1", name: "Oleg", trust: "owner" },
    channel: { id: "c1", kind: "telegram-private", name: "DM", audience: "private", meta: { username: "oleg" } },
  };
  const busy = { status: "refused", reason: "busy" } as const;
  const first = setup({ store, sends: [busy, busy, busy, busy, busy] });
  first.delivery.send("work", "sibling", { text: "hi", origin: "chat", ref: "1" as MessageRef, header });
  first.clock.tick(1_200);
  await waitFor(() => first.sent.length === 1);
  first.delivery.stop();
  const second = setup({ store });
  try {
    await waitFor(() => second.sent.length === 1);
    expect(second.sent[0]!.text).toStartWith('<household-message id="m1">\n<household-header>\n{"event":{"kind":"message","id":"m1"},"from":{"id":"p1"');
    expect(second.sent[0]!.text).toEndWith('"meta":{"username":"oleg"}}}\n</household-header>\n<household-content>\nhi\n</household-content>\n</household-message>');
    expect(second.sent[0]!.text).toBe(first.sent[0]!.text);
  } finally {
    second.delivery.stop();
  }
});

const question: DialogQuestion = { kind: "questions", questions: [{ text: "Red or green?", options: [{ label: "Red" }, { label: "Green" }], multiSelect: false }] };

test("a dialog waits for the person's answer, which goes back in the agent's terms; the dialog is then closed", async () => {
  const answered = Promise.withResolvers<DialogAnswer>();
  const { delivery, sent, send, asked, has } = setup({ answer: () => answered.promise, visible: async () => true });
  try {
    const reply = delivery.onPayload("work", "sibling", { waits: question });
    send("queued meanwhile");
    await Bun.sleep(20);
    expect(asked).toEqual([question]);
    expect(sent).toEqual([]); // the pet is in a dialog
    answered.resolve({ kind: "answers", answers: [{ chosen: ["Green"] }] });
    expect(await reply).toEqual({ answered: { kind: "answers", answers: [{ chosen: ["Green"] }] } });
    expect(has("dialog closed")).toBe(1);
    await waitFor(() => sent.length === 1);
  } finally {
    delivery.stop();
  }
});

test("a dialog is put to the person for no longer than its harness's own limit allows, less a margin; without one, as long as Household waits", async () => {
  for (const [dialogWaitMs, limit] of [[90_000, 60_000], [undefined, undefined]] as const) {
    const { delivery, limits } = setup({ answer: () => ({ kind: "answers", answers: [{ chosen: ["Red"] }] }), visible: async () => true, ...(dialogWaitMs === undefined ? {} : { dialogWaitMs }) });
    try {
      await delivery.onPayload("work", "sibling", { waits: question });
      expect(limits).toEqual([limit]);
    } finally {
      delivery.stop();
    }
  }
});

test("a stop that ends a hook's dialog as the bot is held gives its agent nothing, and says why: never `stopped`", async () => {
  const answered = Promise.withResolvers<DialogAnswer>();
  const { delivery, asked, interrupts } = setup({ answer: () => answered.promise, visible: async () => true });
  try {
    const reply = delivery.onPayload("work", "sibling", { waits: question });
    await waitFor(() => asked.length === 1);
    // The stop ends the dialog (its card says Stopped); the hold lands as it does.
    const stopped = await delivery.interrupt("work", "sibling", async () => {
      await delivery.hold("work", "sibling", PAUSED_FENCE);
      answered.resolve({ kind: "stopped" });
      return true;
    });
    expect(stopped).toEqual({ status: "fenced", reason: PAUSED_FENCE });
    expect(await reply).toEqual({}); // the hook got no answer
    expect(interrupts).toEqual([]);
    // Not held: the stop is given, and the turn is stopped.
    delivery.release("work", "sibling");
    const again = Promise.withResolvers<DialogAnswer>();
    const second = setup({ answer: () => again.promise, visible: async () => true });
    try {
      const hook = second.delivery.onPayload("work", "sibling", { waits: question });
      await waitFor(() => second.asked.length === 1);
      expect(await second.delivery.interrupt("work", "sibling", async () => { again.resolve({ kind: "stopped" }); return true; })).toEqual({ status: "stopped" });
      expect(await hook).toEqual({ answered: { kind: "stopped" } });
    } finally { second.delivery.stop(); }
  } finally {
    delivery.stop();
  }
});

test("a dialog left to the agent's session gets no decision; over the event rate it is still asked", async () => {
  const { delivery, asked } = setup({ eventsPerSecond: 0.1, answer: () => undefined }); // a burst of 1
  try {
    expect(await delivery.onPayload("work", "sibling", { waits: question })).toEqual({});
    expect(await delivery.onPayload("work", "sibling", { waits: question })).toEqual({}); // over the rate
    expect(asked).toHaveLength(2);
    expect(await delivery.onPayload("ghost", "pet", { waits: question })).toEqual({});
  } finally {
    delivery.stop();
  }
});

test("a global terminal closure cancels all pending waits; a transport abort cancels its own wait", async () => {
  const waits: PromiseWithResolvers<DialogAnswer | undefined>[] = [];
  const waiting = (signal?: AbortSignal) => {
    const wait = Promise.withResolvers<DialogAnswer | undefined>();
    waits.push(wait);
    signal!.addEventListener("abort", () => wait.resolve(undefined));
    return wait.promise;
  };
  const { delivery, post, has } = setup({ answer: waiting, visible: async () => true });
  try {
    const first = delivery.onPayload("work", "sibling", { waits: question });
    const second = delivery.onPayload("work", "sibling", { waits: question });
    await Bun.sleep(5);
    await post({ kind: "dialog-closed" }); // the screen or session reports no dialogs left
    expect(await second).toEqual({}); // every outstanding dialog closed
    await post({ kind: "dialog-opened", dialog: "question", summary: "first, still on screen" });
    waits[0]!.resolve({ kind: "approve" });
    expect(await first).toEqual({}); // a global close cancels every pending dialog
    expect(has("dialog closed")).toBe(1); // the global closure; a late response never closes the new dialog

    const aborted = new AbortController();
    const dropped = delivery.onPayload("work", "sibling", { waits: question }, aborted.signal);
    aborted.abort();
    expect(await dropped).toEqual({});
  } finally {
    delivery.stop();
  }
});

// Batches: new messages the person sends in a row go as one prompt.

test("messages in a row go as one batch once their place has been quiet for the window; one alone keeps its own shape", async () => {
  const { delivery, sent, say, clock, prompts, updates, statuses } = setup();
  try {
    say(1);
    clock.tick(1_000);
    say(2);
    clock.tick(1_199); // 1.2 s after the last one, not after the first
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
    clock.tick(1);
    await waitFor(() => sent.length === 1);
    expect(prompts()).toEqual([["m1", "m2"]]);
    expect(sent[0]!.text).toStartWith('<household-batch count="2">\n<household-message id="m1">\n');
    expect(sent[0]!.text).toEndWith("<household-content>\ntext 2\n</household-content>\n</household-message>\n</household-batch>");
    await waitFor(() => updates.length === 1);
    expect(updates[0]).toMatchObject({ kind: "delivered", messages: [{ text: "text 1" }, { text: "text 2" }] });
    expect(statuses()).toEqual(["text 1:delivered", "text 2:delivered"]);

    say(3);
    clock.tick(1_200);
    await waitFor(() => sent.length === 2);
    expect(sent[1]!.text).toStartWith('<household-message id="m3">\n<household-header>\n{"event":{"kind":"message","id":"m3"}');
    expect(sent[1]!.text).toEndWith("</household-header>\n<household-content>\ntext 3\n</household-content>\n</household-message>");
  } finally {
    delivery.stop();
  }
});

test("sideworker attachment paths use its own home and follow placement updates", async () => {
  const homes: string[] = [];
  const attachments = { fetch: async (_house: string, _pet: string, home: string, message: Message) => {
    homes.push(home);
    return message.attachments!.map(file => ({ ...file, path: `${home}/.household/inbox/photo.jpg` }));
  } };
  const { delivery, pet } = setup({ attachments });
  try {
    delivery.setPets([{ ...pet, sideworker: { parent: "owl", cwd: "/home/agent/work" } }]);
    const sendPhoto = () => delivery.send("work", "sibling", { text: "", origin: "chat", attachments: [{ kind: "photo", file: "photo" as FileRef }] });
    sendPhoto();
    expect(homes).toEqual(["/home/worker"]);
    delivery.setPets([pet]);
    sendPhoto();
    expect(homes).toEqual(["/home/worker", "/"]);
  } finally { delivery.stop(); }
});

test("an album goes as one batch, once its files are fetched: a slow file holds its messages, never the channel; a failed one is told", async () => {
  const fetches = new Map<number, (attachments: Attachment[]) => void>();
  const attachments = { fetch: (_house: string, _pet: string, home: string, message: Message) => new Promise<Attachment[]>((resolve) => {
    fetches.set(message.id, (done) => resolve(done));
    expect(home).toBe("/");
  }) };
  const { delivery, sent, clock, prompts, store, statuses } = setup({ attachments });
  try {
    const photo = (n: number): Attachment => ({ kind: "photo", file: `f${n}` as FileRef, mime: "image/jpeg" });
    const album = (n: number) =>
      delivery.send("work", "sibling", { text: n === 1 ? "vacation" : "", origin: "chat", ref: `r${n}` as MessageRef, header: fromChat(n), place: "c1", attachments: [photo(n)] });
    // Each queued at once (the channel's poller goes on), each fetch started as it came.
    for (const n of [1, 2, 3]) expect(album(n)).toEqual({ activity: "idle", queued: n });
    expect([...fetches.keys()]).toEqual([1, 2, 3]);
    clock.tick(1_200);
    await Bun.sleep(30);
    expect(sent).toHaveLength(0); // quiet, but the files are not there yet
    fetches.get(1)!([{ ...photo(1), path: "/.household/inbox/2026-11-06/m1-photo.jpg" }]);
    fetches.get(3)!([{ ...photo(3), path: "/.household/inbox/2026-11-06/m3-photo.jpg" }]);
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
    fetches.get(2)!([{ ...photo(2), failed: "not downloaded: Telegram refused" }]);
    await waitFor(() => sent.length === 1);
    expect(prompts()).toEqual([["m1", "m2", "m3"]]);
    expect(sent[0]!.text.match(/<household-attachments count="1">\n.*\n/g)).toEqual([
      '<household-attachments count="1">\n{"kind":"photo","mime":"image/jpeg","path":"/.household/inbox/2026-11-06/m1-photo.jpg"}\n',
      '<household-attachments count="1">\n{"kind":"photo","mime":"image/jpeg","failed":"not downloaded: Telegram refused"}\n',
      '<household-attachments count="1">\n{"kind":"photo","mime":"image/jpeg","path":"/.household/inbox/2026-11-06/m3-photo.jpg"}\n',
    ]);
    expect(statuses()).toEqual(["vacation:delivered", ":delivered", ":delivered"]);
    // What came of them is kept: a restart shows them the same, without fetching again.
    expect(store.unfinished("work", "sibling").map((message) => message.attachments?.[0]?.path ?? message.attachments?.[0]?.failed)).toEqual([
      "/.household/inbox/2026-11-06/m1-photo.jpg",
      "not downloaded: Telegram refused",
      "/.household/inbox/2026-11-06/m3-photo.jpg",
    ]);
  } finally {
    delivery.stop();
  }
});

test("after a restart, a queued message's files are fetched before it goes; with nothing to fetch them, they fail and it still goes", async () => {
  const store = new SqliteStore(":memory:");
  const photo: Attachment = { kind: "photo", file: "f" as FileRef };
  store.add("work", "sibling", { text: "before the restart", origin: "chat", ref: "r1" as MessageRef, header: fromChat(1), place: "c1", attachments: [photo] });
  const asked: number[] = [];
  const first = setup({ store, attachments: { fetch: async (_house, _pet, _home, message) => (asked.push(message.id), [{ ...photo, path: "/p" }]) } });
  await waitFor(() => first.sent.length === 1);
  first.delivery.stop();
  expect(asked).toEqual([1]);
  expect(first.sent[0]!.text).toContain('{"kind":"photo","path":"/p"}');

  const bare = setup();
  try {
    bare.delivery.send("work", "sibling", { text: "", origin: "chat", ref: "r2" as MessageRef, header: fromChat(2), place: "c1", attachments: [photo] });
    bare.clock.tick(1_200);
    await waitFor(() => bare.sent.length === 1);
    expect(bare.sent[0]!.text).toContain('{"kind":"photo","failed":"not downloaded: files are not accepted here"}');
  } finally {
    bare.delivery.stop();
  }
});

test("a full batch (25) goes at once, without waiting; the rest starts the next", async () => {
  const { delivery, sent, say, clock, prompts } = setup();
  try {
    for (let n = 1; n <= 26; n++) say(n);
    await waitFor(() => sent.length === 1);
    expect(prompts()[0]).toHaveLength(25);
    await Bun.sleep(30);
    expect(sent).toHaveLength(1);
    clock.tick(1_200);
    await waitFor(() => sent.length === 2);
    expect(prompts()[1]).toEqual(["m26"]);
  } finally {
    delivery.stop();
  }
});

test("another place, an edit of a delivered message, a press and a reaction end a batch: it goes first, at once", async () => {
  const { delivery, sent, say, clock, prompts } = setup();
  const other = (n: number, event: Header["event"], fields: object = {}) =>
    delivery.send("work", "sibling", { text: `other ${n}`, origin: "chat", ref: `o${n}` as MessageRef, header: { ...fromChat(n), event }, place: "c1", ...fields });
  try {
    say(1);
    say(2, "c2"); // another place
    await waitFor(() => sent.length === 1);
    expect(prompts()).toEqual([["m1"]]);
    clock.tick(1_200);
    await waitFor(() => sent.length === 2);

    say(3);
    say(4);
    other(5, { kind: "button", label: "Yes", on: { id: "m9", excerpt: "?" } });
    await waitFor(() => sent.length === 4);
    say(6);
    other(7, { kind: "reaction", added: ["👍"], removed: [], on: { id: "m3", excerpt: "text 3" } });
    await waitFor(() => sent.length === 6);
    say(8);
    other(9, { kind: "edit", id: "m3" }, { edits: "r3" as MessageRef }); // m3 was delivered: the edit goes as its own
    await waitFor(() => sent.length === 8);
    expect(prompts().slice(2)).toEqual([["m3", "m4"], ["button"], ["m6"], ["reaction"], ["m8"], ["m3"]]);
  } finally {
    delivery.stop();
  }
});

test("messages that pile up while the pet cannot take them (a send under way, a dialog) go as one batch", async () => {
  let typed!: () => void;
  const slow = new Promise<{ status: "sent" }>((resolve) => (typed = () => resolve({ status: "sent" })));
  const { delivery, sent, say, clock, prompts, post } = setup({ sends: [slow], visible: async () => true });
  try {
    say(1);
    clock.tick(1_200);
    await waitFor(() => sent.length === 1);
    say(2);
    say(3);
    typed();
    await Bun.sleep(30);
    expect(sent).toHaveLength(1); // they may still grow
    clock.tick(1_200);
    await waitFor(() => sent.length === 2);

    await post(dialog);
    say(4);
    say(5);
    clock.tick(5_000);
    await Bun.sleep(30);
    expect(sent).toHaveLength(2);
    await post({ kind: "dialog-closed" });
    await waitFor(() => sent.length === 3);
    expect(prompts()).toEqual([["m1"], ["m2", "m3"], ["m4", "m5"]]);
  } finally {
    delivery.stop();
  }
});

test("an edit of a message waiting in a batch changes it there; a batch typed but not submitted fails as one", async () => {
  const { delivery, sent, say, clock, edit, updates } = setup({ sends: [{ status: "stuck", reason: "no Enter" }] });
  try {
    say(1);
    say(2);
    edit("r1", "r1.e", "text 1, edited");
    clock.tick(1_200);
    await waitFor(() => updates.length === 1);
    expect(contentsIn(sent[0]!.text)).toEqual(["text 1, edited", "text 2"]);
    expect(updates[0]).toMatchObject({ kind: "failed", why: "stuck", messages: [{ status: "failed" }, { status: "failed" }] });
  } finally {
    delivery.stop();
  }
});

test("after a restart, a half-collected batch goes at once, as one; what the pet had been given fails as one", async () => {
  const store = new SqliteStore(":memory:");
  const first = setup({ store });
  first.say(1);
  first.say(2);
  first.clock.tick(1_200);
  await waitFor(() => first.updates.length === 1);
  first.say(3);
  first.say(4, "c1", true);
  first.delivery.stop(); // before the window is over
  expect(first.statuses()).toEqual(["text 1:delivered", "text 2:delivered", "text 3:received", "text 4:received"]);

  const second = setup({ store });
  try {
    await waitFor(() => second.sent.length === 1); // no window: nothing more is coming from before
    expect(second.prompts()).toEqual([["m3", "m4"]]);
    expect(contentsIn(second.sent[0]!.text)).toEqual(["text 3", "> text 4"]);
    expect(second.updates[0]).toMatchObject({ kind: "failed", why: "interrupted", messages: [{ text: "text 1" }, { text: "text 2" }] });
  } finally {
    second.delivery.stop();
  }
});

test("a refused message closes the pet's batch: what came before and what comes after go apart", async () => {
  const { delivery, sent, say, clock, prompts, post, store } = setup({ visible: async () => true });
  try {
    await post(dialog); // held, so the batch could still grow
    say(10);
    delivery.reject("work", "sibling", { text: "<household-header>", origin: "chat", ref: "bad" as MessageRef });
    say(11);
    clock.tick(1_200);
    await post({ kind: "dialog-closed" });
    await waitFor(() => sent.length === 2);
    expect(prompts()).toEqual([["m10"], ["m11"]]);
    expect(store.byRef("work", "bad" as MessageRef)?.status).toBe("rejected");
  } finally {
    delivery.stop();
  }
});

test("an edit of a message waiting in a batch starts its quiet window again", async () => {
  const { delivery, sent, say, clock, edit, prompts } = setup();
  try {
    say(1);
    say(2);
    clock.tick(1_000);
    edit("r1", "r1.e", "text 1, edited");
    clock.tick(1_199);
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
    clock.tick(1);
    await waitFor(() => sent.length === 1);
    expect(prompts()).toEqual([["m1", "m2"]]);
  } finally {
    delivery.stop();
  }
});

test("after a restart, a message refused between two queued ones still keeps them apart", async () => {
  const store = new SqliteStore(":memory:");
  const first = setup({ store, visible: async () => true });
  await first.post(dialog); // nothing goes before the restart
  first.say(1);
  first.delivery.reject("work", "sibling", { text: "<household-header>", origin: "chat", ref: "bad" as MessageRef });
  first.say(2);
  first.say(3);
  first.delivery.stop();
  const second = setup({ store });
  try {
    await waitFor(() => second.sent.length === 2);
    expect(second.prompts()).toEqual([["m1"], ["m2", "m3"]]);
  } finally {
    second.delivery.stop();
  }
});

// Turns: what the agent does with what it was given, for the live message.

test("a prompt the agent takes is matched to the batch typed as it, also when it says so before the typing is over", async () => {
  let typed!: (result: SendResult) => void;
  const { delivery, sent, say, send, clock, post, updates } = setup({ sends: [new Promise((resolve) => (typed = resolve)), { status: "sent" }] });
  try {
    say(1);
    say(2);
    clock.tick(1_200);
    await waitFor(() => sent.length === 1);
    // The agent's hook comes before the send returns (its Enter was pressed): still the batch's turn.
    await post({ kind: "prompt-accepted", text: `  ${sent[0]!.text.replace(/\n/g, "\r\n")}\u0007`, turn: "t1" });
    expect(updates.at(-1)).toMatchObject({ kind: "turn-started", turn: "t1", messages: [{ text: "text 1" }, { text: "text 2" }] });
    typed({ status: "sent" });
    await waitFor(() => updates.some((update) => update.kind === "delivered"));

    // The agent's own prompt (a background task's news): a turn of no message of Household's.
    await post({ kind: "prompt-accepted", text: "<task-notification>done</task-notification>", turn: "t2" });
    expect(updates.at(-1)).toEqual({ kind: "turn-started", house: "work", pet: "sibling", turn: "t2", messages: [] });
    // Its steps are progress.
    await post({ kind: "tool-started", tool: "Bash", summary: "ls", turn: "t2", call: "c1" });
    expect(updates.at(-1)!.kind).toBe("progress");
    await post({ kind: "turn-finished", text: " \n", turn: "t2" });
    expect(updates.at(-1)).toEqual({ kind: "turn-finished", house: "work", pet: "sibling", turn: "t2" }); // no words: none

    // A CLI message's turn names it; a new session loses whatever turn was going on.
    send("from the cli");
    await waitFor(() => sent.length === 2);
    await post({ kind: "prompt-accepted", text: "from the cli" });
    expect(updates.findLast((update) => update.kind === "turn-started")).toMatchObject({ messages: [{ text: "from the cli", origin: "cli" }] });
    // A session that goes on (compacted mid-turn) loses nothing, and the pet is as busy as it was.
    const reported = updates.length;
    await post({ kind: "tool-started", tool: "Bash", summary: "make" });
    await post({ kind: "session-started", continues: true });
    expect(updates.slice(reported).map((update) => update.kind)).toEqual(["progress"]);
    expect(delivery.send("work", "sibling", { text: "and?", origin: "cli" }).activity).toBe("busy");
    await post({ kind: "session-started" });
    expect(updates.at(-1)).toEqual({ kind: "turn-lost", house: "work", pet: "sibling", why: "session" });
    // A turn that failed (the model's service): lost, by its id.
    await post({ kind: "turn-failed", error: "overloaded", turn: "t9" });
    expect(updates.findLast((update) => update.kind === "turn-lost")).toEqual({ kind: "turn-lost", house: "work", pet: "sibling", why: "failed", turn: "t9" });
  } finally {
    delivery.stop();
  }
});

test("a dialog opening while another is open (calls in parallel) is reported too, with its call; one seen only on screen then is the same one", async () => {
  const { delivery, post, updates } = setup();
  try {
    const opened = (input: string): AgentEvent => ({ kind: "dialog-opened", dialog: "permission", summary: "Bash: rm", input });
    await post(opened("fa"));
    await post(opened("fb"));
    await post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" }); // its Notification
    expect(updates.filter((update) => update.kind === "dialog")).toEqual([
      { kind: "dialog", house: "work", pet: "sibling", dialog: "permission", input: "fa" },
      { kind: "dialog", house: "work", pet: "sibling", dialog: "permission", input: "fb" },
    ]);
    await post({ kind: "dialog-closed" });
    expect(updates.at(-1)).toEqual({ kind: "dialog", house: "work", pet: "sibling" });
  } finally {
    delivery.stop();
  }
});

test("a stop: nothing is pressed on an idle agent; a working one is interrupted, then idle; a dialog Household asks is answered instead", async () => {
  const { delivery, post, send, interrupts } = setup({ answer: () => new Promise(() => {}) });
  try {
    const none = async () => false;
    expect(await delivery.interrupt("work", "sibling", none)).toEqual({ status: "idle" });
    expect(interrupts).toEqual([]); // a key on an idle agent would do something else
    await post({ kind: "prompt-accepted", text: "go", turn: "t1" });
    expect(await delivery.interrupt("work", "sibling", none)).toEqual({ status: "stopped" });
    expect(interrupts).toEqual(["Escape"]);
    expect(send("next").activity).toBe("idle"); // it waits for input now
    // A dialog Household is asking: answered (refused with an interrupt), no key pressed.
    void delivery.onPayload("work", "sibling", { waits: { kind: "permission", tool: "Bash", detail: "rm x" } });
    await Bun.sleep(0);
    let answered = 0;
    expect(await delivery.interrupt("work", "sibling", async () => (answered++, true))).toEqual({ status: "stopped" });
    expect([answered, interrupts.length]).toEqual([1, 1]);
    expect(await delivery.interrupt("ghost", "pet", none)).toEqual({ status: "idle" });
  } finally {
    delivery.stop();
  }
});

test("VM restart suspends delivery and stale events until readiness resumes the queued messages", async () => {
  const { delivery, send, sent, post, updates } = setup();
  await delivery.suspend("work", "sibling");
  send("queued during reboot");
  await post({ kind: "dialog-opened", dialog: "question", summary: "stale old process" });
  await Bun.sleep(5);
  expect(sent).toHaveLength(0);
  expect(delivery.isSuspended("work", "sibling")).toBe(true);
  expect(updates.some((update) => update.kind === "turn-lost" && update.why === "session")).toBe(true);
  delivery.resume("work", "sibling");
  await waitFor(() => sent.length === 1);
  expect(sent[0]!.text).toContain("queued during reboot");
  expect(delivery.isSuspended("work", "sibling")).toBe(false);
  delivery.stop();
});

test("scheduled prompts wait for idle, persist results and do not finish on an early reply", async () => {
  const {delivery,post,sent,store}=setup();
  try {
    await post({kind:"prompt-accepted",text:"human work"});
    const now=Date.now();
    const job=cronsOf(store).create("work","sibling",{name:"timer",body:"Check status silently",at:new Date(now+1000).toISOString().slice(0,-1)},now);
    const message=cronsOf(store).fire(job,now+1000)!;
    delivery.acceptScheduled("work","sibling",message);
    await Bun.sleep(10);expect(sent).toHaveLength(0);
    await post({kind:"turn-finished",text:"human work done"});
    await waitFor(()=>sent.length===1);
    await post({kind:"prompt-accepted",text:message.text,turn:"cron-turn"});
    delivery.answered("work","sibling");
    expect(cronsOf(store).view("work","sibling").runs[0]!.status).toBe("delivered");
    await post({kind:"turn-finished",text:"Everything is fine",turn:"cron-turn"});
    const run=cronsOf(store).view("work","sibling").runs[0]!;
    expect(run.status).toBe("answered");expect(run.result).toBe("Everything is fine");expect(run.started).not.toBeNull();
  } finally {delivery.stop();store.close();}
});

test("a scheduled run whose reply (a Household tool) failed is done with a failed step, not replied; another tool's failure is the bot's own", async () => {
  const {delivery,post,sent,store}=setup();
  try {
    const now=Date.now();
    const job=cronsOf(store).create("work","sibling",{name:"timer",body:"reply OK",at:new Date(now+1000).toISOString().slice(0,-1)},now);
    const message=cronsOf(store).fire(job,now+1000)!;
    delivery.acceptScheduled("work","sibling",message);
    await waitFor(()=>sent.length===1);
    await post({kind:"prompt-accepted",text:message.text,turn:"cron-turn"});
    await post({kind:"tool-finished",tool:"Bash",turn:"cron-turn",failed:true});
    await post({kind:"tool-finished",tool:"household.reply",turn:"cron-turn",failed:true,household:true});
    await post({kind:"turn-finished",text:"Tried to reply OK, but it reached nobody",turn:"cron-turn"});
    const run=cronsOf(store).view("work","sibling").runs[0]!;
    expect([run.status,run.error]).toEqual(["answered","household.reply failed"]);
    expect(runOutcome(run)).toEqual({label:"Done, a step failed",tone:"danger"});
    expect(cronsOf(store).view("work","sibling").events.map(event=>event.kind)).toContain("tool-failed");
    expect(runOutcome({status:"answered",error:null})).toEqual({label:"Done",tone:"idle"});
  } finally {delivery.stop();store.close();}
});

test("scheduled errors are recorded; queued tasks recover, dispatched tasks never replay", async () => {
  const {delivery,post,sent,store}=setup();
  const now=Date.now();
  try {
    const job=cronsOf(store).create("work","sibling",{name:"timer",body:"check",at:new Date(now+1).toISOString().slice(0,-1)},now);
    const message=cronsOf(store).fire(job,now+1)!;
    delivery.acceptScheduled("work","sibling",message);await waitFor(()=>sent.length===1);
    await post({kind:"prompt-accepted",text:message.text});
    await post({kind:"turn-failed",error:"provider unavailable"});
    expect(cronsOf(store).view("work","sibling").runs[0]!.error).toBe("provider unavailable");
    expect(cronsOf(store).view("work","sibling").runs[0]!.status).toBe("failed");
    delivery.stop();
    const restarted=setup({store});
    await Bun.sleep(10);expect(restarted.sent).toHaveLength(0);restarted.delivery.stop();
  } finally {delivery.stop();store.close();}
});

test("two cron tasks never enter the session together before prompt-accepted arrives", async () => {
  const {delivery,sent,post,store}=setup();const now=Date.now();
  try {
    for (let n=0;n<2;n++) {
      const j=cronsOf(store).create("work","sibling",{name:`task ${n}`,body:"check",at:new Date(now+1).toISOString().slice(0,-1)},now);
      delivery.acceptScheduled("work","sibling",cronsOf(store).fire(j,now+1)!);
    }
    await waitFor(()=>sent.length===1);await Bun.sleep(20);expect(sent).toHaveLength(1);
    await post({kind:"prompt-accepted",text:sent[0]!.text});
    await post({kind:"turn-finished",text:"first done"});
    await waitFor(()=>cronsOf(store).view("work","sibling").runs.some(r=>r.status === "delivered"));
    expect(sent).toHaveLength(2);
    expect(cronsOf(store).view("work","sibling").runs.map(r=>r.status).sort()).toEqual(["answered","delivered"]);
  } finally {delivery.stop();store.close();}
});

test("background Claude tool hooks between a scheduled paste and Enter do not strand the queue", async () => {
  const { delivery, pet, store, send, updates } = setup({ nativeClaude: true });
  const hook = (hook_event_name: string, fields: Record<string, unknown>) =>
    delivery.onPayload("work", "sibling", { hook_event_name, ...fields });
  const submitted: string[] = [];
  const pasted: string[] = [];
  let buffer = "", draft = "";
  const ready = (text: string) => `──────────────────────────────\n❯ ${text}\n──────────────────────────────`;
  pet.agent.send = (_, text, canSubmit) => claudeCodeTmux.send(async (command, stdin) => {
    const action = command[1];
    if (action === "display-message") return { ok: true, output: "0" };
    if (action === "capture-pane") return { ok: true, output: ready(draft.includes("\n") ? `[Pasted text #40 +${draft.split("\n").length - 1} lines]` : draft) };
    if (action === "load-buffer") buffer = stdin!;
    if (action === "paste-buffer") {
      draft = buffer;
      pasted.push(draft);
      if (pasted.length === 2) {
        const call = { tool_name: "Bash", tool_input: { command: "check slack" }, prompt_id: "cron-1", agent_id: "background", tool_use_id: "background-call" };
        await hook("PreToolUse", call);
        await hook("PostToolUse", call);
      }
    }
    if (action === "send-keys") {
      expect(command.at(-1)).toBe("Enter");
      submitted.push(draft);
      draft = "";
      await hook("UserPromptSubmit", { prompt: submitted.at(-1), prompt_id: `cron-${submitted.length}` });
    }
    return { ok: true, output: "" };
  }, text, canSubmit);
  const now = Date.now();
  const runs = () => cronsOf(store).view("work", "sibling").runs;
  try {
    for (let n = 1; n <= 2; n++) {
      const job = cronsOf(store).create("work", "sibling", { name: `task ${n}`, body: `check ${n}`, at: new Date(now + 1).toISOString().slice(0, -1) }, now);
      delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
    }
    await waitFor(() => runs().some(run => run.status === "delivered"));
    expect(submitted).toHaveLength(1);
    await hook("Stop", { last_assistant_message: "Slack check is running in the background", prompt_id: "cron-1" });
    await waitFor(() => runs().every(run => run.status !== "received" && run.status !== "dispatching"));
    expect(runs().map(run => run.status).sort()).toEqual(["answered", "delivered"]);
    expect(submitted).toHaveLength(2);
    expect(draft).toBe("");
    expect(updates.filter(update => update.kind === "progress")).toHaveLength(2);
    expect(updates.some(update => update.kind === "failed")).toBe(false);
    send("are you there?");
    await waitFor(() => updates.some(update => update.kind === "delivered" && update.messages.some(message => message.text === "are you there?")));
    expect(submitted[2]).toBe("are you there?");
    expect(pasted).toEqual(submitted); // Every paste submitted once; no leftover blocks later messages.
  } finally { delivery.stop(); store.close(); }
});

test("a native task notification between scheduled paste and Enter waits for idle and submits the same draft once", async () => {
  for (const raceAt of ["paste", "before Enter", "lost Stop", "compaction", "late hook", "owner Enter"] as const) {
    const { delivery, pet, store, send, updates, clock } = setup({ nativeClaude: true });
    const hook = (hook_event_name: string, fields: Record<string, unknown>) => delivery.onPayload("work", "sibling", { hook_event_name, ...fields });
    const pasted: string[] = [], submitted: string[] = [];
    let buffer = "", draft = "", busy = false, raced = false;
    const race = async () => {
      raced = busy = true;
      if (raceAt !== "late hook") await hook("UserPromptSubmit", { prompt: "<task-notification>Background agent finished</task-notification>", prompt_id: "native-result" });
    };
    pet.agent.send = (_, text, canSubmit, canWait) => claudeCodeTmux.send(async (command, stdin) => {
      const action = command[1];
      if (action === "display-message") {
        if (draft && !raced && raceAt === "before Enter") await race();
        return { ok: true, output: "0" };
      }
      if (action === "capture-pane") return { ok: true, output: `Transcript quotes esc to interrupt\n──────────────────────────────\n❯ ${draft.includes("\n") ? `[Pasted text #40 +${draft.split("\n").length - 1} lines]` : draft}\n──────────────────────────────${busy ? "\nesc to interrupt" : ""}` };
      if (action === "load-buffer") buffer = stdin!;
      if (action === "paste-buffer") {
        draft = buffer;
        pasted.push(draft);
        if (!raced && raceAt !== "before Enter") await race();
      }
      if (action === "send-keys") {
        expect(command.at(-1)).toBe("Enter");
        expect(busy).toBe(false);
        submitted.push(draft);
        draft = "";
        await hook("UserPromptSubmit", { prompt: submitted.at(-1), prompt_id: `submitted-${submitted.length}` });
      }
      return { ok: true, output: "" };
    }, text, canSubmit, canWait);
    const now = Date.now();
    const runs = () => cronsOf(store).view("work", "sibling").runs;
    try {
      const job = cronsOf(store).create("work", "sibling", { name: "mail-watch", body: "check mail", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
      delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
      await waitFor(() => raced);
      send("are you there?");
      await Bun.sleep(450); // The original implementation fails the cron after its 300 ms paste delay.
      expect(submitted).toEqual([]);
      expect(pasted).toHaveLength(1);
      expect(runs()[0]!.status).toBe("dispatching");
      if (raceAt === "compaction") await hook("SessionStart", { source: "compact" });
      busy = false;
      if (raceAt === "lost Stop") clock.tick(60_000);
      else if (raceAt === "owner Enter") {
        submitted.push(draft);
        draft = "";
        await hook("UserPromptSubmit", { prompt: submitted[0], prompt_id: "submitted-1" });
      } else await hook("Stop", { last_assistant_message: "Background result processed", prompt_id: "native-result" });
      await waitFor(() => submitted.length === 2);
      expect(pasted).toEqual(submitted);
      expect(submitted[1]).toBe("are you there?");
      expect(runs()[0]!.status).toBe("delivered");
      expect(updates.some(update => update.kind === "failed")).toBe(false);
      await hook("Stop", { last_assistant_message: "Mail checked", prompt_id: "submitted-1" });
      expect(runs()[0]!.status).toBe("answered");
      expect(draft).toBe("");
    } finally { delivery.stop(); store.close(); }
  }
}, 15_000);

test("suspending a bot cancels a scheduled paste waiting for a native turn without pressing Enter", async () => {
  const { delivery, pet, store } = setup({ nativeClaude: true });
  let pasted = false, entered = false;
  pet.agent.send = (_, text, canSubmit, canWait) => claudeCodeTmux.send(async command => {
    if (command.includes("display-message")) return { ok: true, output: "0" };
    if (command.includes("capture-pane")) return { ok: true, output: `──────────────────────────────\n❯ ${pasted ? text : ""}\n──────────────────────────────` };
    if (command.includes("paste-buffer")) {
      pasted = true;
      await delivery.onPayload("work", "sibling", { hook_event_name: "UserPromptSubmit", prompt: "<task-notification>done</task-notification>", prompt_id: "native" });
    }
    if (command.includes("send-keys")) entered = true;
    return { ok: true, output: "" };
  }, text, canSubmit, canWait);
  try {
    const now = Date.now();
    const job = cronsOf(store).create("work", "sibling", { name: "mail-watch", body: "check mail", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
    delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
    await waitFor(() => pasted);
    await Bun.sleep(350);
    await delivery.suspend("work", "sibling");
    expect(entered).toBe(false);
    expect(delivery.isSuspended("work", "sibling")).toBe(true);
  } finally { delivery.stop(); store.close(); }
});

test("Claude's wrapped cron prompt and Stop complete the run and release the next cron and chat", async () => {
  for (const close of ['</pasted_content>', '</pasted_content id="paste-1">']) {
    const { delivery, sent, store, say, clock, updates } = setup({ nativeClaude: true, memory: () => ({ revision: 1, text: "CORE\n" }) });
    const now = Date.now();
    const runs = () => cronsOf(store).view("work", "sibling").runs;
    const hook = (hook_event_name: string, fields: Record<string, string>) => delivery.onPayload("work", "sibling", { hook_event_name, ...fields });
    try {
      for (let n = 0; n < 2; n++) {
        const job = cronsOf(store).create("work", "sibling", { name: `task ${n}`, body: `check ${n}`, at: new Date(now + 1).toISOString().slice(0, -1) }, now);
        delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
      }
      say(1);
      clock.tick(1_200);
      await waitFor(() => runs()[1]?.status === "delivered");
      expect(sent).toHaveLength(1);
      await hook("UserPromptSubmit", { prompt: `\u0007 <pasted_content id="paste-1">\n${sent[0]!.text.replace(/\n/g, "\r\n")}\n${close} `, prompt_id: "cron-1" });
      expect(runs()[1]!.started).not.toBeNull();
      expect(updates.at(-1)).toMatchObject({ kind: "turn-started", turn: "cron-1", messages: [{ origin: "cron" }] });
      await hook("Stop", { last_assistant_message: "Checked once", prompt_id: "cron-1" });
      await waitFor(() => sent.length === 3);
      expect(runs()[1]).toMatchObject({ status: "answered", result: "Checked once", error: null });
      expect(runs()[1]!.finished).not.toBeNull();
      expect(runs()[0]!.status).toBe("delivered");
      expect(idsIn(sent[2]!.text)).toEqual(["m1"]);
      expect(sent.filter(({ text }) => text.includes("check 0"))).toHaveLength(1);
    } finally { delivery.stop(); store.close(); }
  }
});

test("prompt matching keeps literal markup and rejects unrelated or mismatched paste wrappers", async () => {
  const { delivery, send, sent, post, updates } = setup();
  try {
    send("check <literal>content</literal>");
    await waitFor(() => updates.some(update => update.kind === "delivered"));
    for (const text of [
      '<pasted_content id="a">check content</pasted_content id="a">',
      '<pasted_content id="a">check <literal>content</literal></pasted_content id="b">',
      'prefix <pasted_content id="a">check <literal>content</literal></pasted_content>',
    ]) {
      await post({ kind: "prompt-accepted", text });
      expect(updates.at(-1)).toMatchObject({ kind: "turn-started", messages: [] });
    }
    await post({ kind: "prompt-accepted", text: `<pasted_content id="a">${sent[0]!.text}</pasted_content id="a">` });
    expect(updates.at(-1)).toMatchObject({ kind: "turn-started", messages: [{ text: "check <literal>content</literal>" }] });
  } finally { delivery.stop(); }
});

test("a cron with lost acceptance or Stop releases the queue only after quiet and confirmed native idle", async () => {
  for (const accepted of [false, true]) {
    let idle = false;
    let probes = 0;
    const { delivery, sent, store, post, clock, send, updates } = setup({ idle: async () => { probes++; return idle; } });
    const now = Date.now();
    const runs = () => cronsOf(store).view("work", "sibling").runs;
    try {
      idle = true;
      for (let n = 0; n < 2; n++) {
        const job = cronsOf(store).create("work", "sibling", { name: `task ${n}`, body: `check ${n}`, at: new Date(now + 1).toISOString().slice(0, -1) }, now);
        delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
      }
      send("after cron");
      await waitFor(() => runs()[1]?.status === "delivered");
      idle = false;
      if (accepted) await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "lost-stop" });
      // A long-running turn is safe even after the watchdog deadline.
      clock.tick(60_000);
      await waitFor(() => probes >= 2);
      expect(runs()[1]!.status).toBe("delivered");
      expect(sent).toHaveLength(1);
      idle = true;
      // Fresh progress starts another quiet period.
      await post({ kind: "tool-started", tool: "Bash", summary: "still working" });
      clock.tick(59_999);
      await Bun.sleep(0);
      expect(sent).toHaveLength(1);
      clock.tick(1);
      await waitFor(() => sent.length === 3);
      expect(runs()[1]!.status).toBe("failed");
      expect(runs()[1]!.error).toContain("idle");
      expect(runs()[1]!.finished).not.toBeNull();
      expect(runs()[1]!.result).toBeNull();
      expect(runs()[1]!.started === null).toBe(!accepted);
      expect(runs()[0]!.status).toBe("delivered");
      expect(sent[2]!.text).toBe("after cron");
      expect(updates.some(update => update.kind === "turn-lost" && update.why === "failed")).toBe(true);
      // A late hook cannot claim the failed run or overwrite it with another turn's result.
      await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "late" });
      expect(updates.at(-1)).toMatchObject({ kind: "turn-started", messages: [] });
      await post({ kind: "turn-finished", text: "late result", turn: "late" });
      expect(runs()[1]).toMatchObject({ status: "failed", result: null });
      expect(sent).toHaveLength(3);
    } finally { delivery.stop(); store.close(); }
  }
});

test("cron recovery retries unknown idle without a queued successor and discards a probe invalidated by progress", async () => {
  let probe: ((idle: boolean) => void) | undefined;
  let calls = 0;
  const { delivery, sent, store, post, clock } = setup({ idle: async () => {
    calls++;
    if (calls === 1) return true; // Initial submission.
    if (calls === 2) throw new Error("VM temporarily unavailable");
    return new Promise<boolean>(resolve => { probe = resolve; });
  } });
  const now = Date.now();
  const job = cronsOf(store).create("work", "sibling", { name: "missing hook", body: "check", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
  const run = () => cronsOf(store).view("work", "sibling").runs[0]!;
  try {
    delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
    await waitFor(() => run().status === "delivered");
    clock.tick(60_000);
    await waitFor(() => calls === 2);
    expect(run().status).toBe("delivered");
    clock.tick(60_000);
    await waitFor(() => probe !== undefined);
    await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "still-alive" });
    probe!(true); // Its idle snapshot predates this newly accepted turn.
    await Bun.sleep(0);
    expect(run().status).toBe("delivered");
    expect(run().error).toBeNull();
    probe = undefined;
    clock.tick(60_000);
    await waitFor(() => probe !== undefined);
    probe!(true);
    await waitFor(() => run().status === "failed");
    expect(run().error).toContain("idle");
    expect(sent).toHaveLength(1);
  } finally { delivery.stop(); store.close(); }
});

test("wrapped cron acceptance and Stop arriving during submission are not overwritten by the send result", async () => {
  for (const outcome of [{ status: "sent" }, { status: "stuck", reason: "owner already submitted the draft" }] satisfies SendResult[]) {
  let finishSend!: (result: SendResult) => void;
  const { delivery, sent, store, post, clock } = setup({ sends: [new Promise(resolve => { finishSend = resolve; })] });
  const now = Date.now();
  const job = cronsOf(store).create("work", "sibling", { name: "quick", body: "check", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
  const run = () => cronsOf(store).view("work", "sibling").runs[0]!;
  try {
    delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
    await waitFor(() => sent.length === 1);
    await post({ kind: "prompt-accepted", text: `<pasted_content id='quick'>${sent[0]!.text}</pasted_content id='quick'>`, turn: "quick" });
    await post({ kind: "turn-finished", text: "done", turn: "quick" });
    finishSend(outcome);
    await Bun.sleep(0);
    clock.tick(60_000);
    await Bun.sleep(0);
    expect(run()).toMatchObject({ status: "answered", result: "done", error: null });
    expect(run().started).not.toBeNull();
    expect(run().finished).not.toBeNull();
    expect(sent).toHaveLength(1);
  } finally { delivery.stop(); store.close(); }
  }
});

test("a crash during scheduled submission is not replayed after restart", async()=>{
  const store=new SqliteStore(":memory:");const now=Date.now();
  const job=cronsOf(store).create("work","sibling",{name:"once",body:"check",at:new Date(now+1).toISOString().slice(0,-1)},now);
  const message=cronsOf(store).fire(job,now+1)!;
  store.setStatus(message.id,"dispatching");
  const {delivery,sent}=setup({store});
  try {await Bun.sleep(10);expect(sent).toHaveLength(0);expect(cronsOf(store).view("work","sibling").runs[0]!.status).toBe("failed");}
  finally {delivery.stop();store.close();}
});


test("restored cron waits for the surviving busy session and ignores unrelated turn results", async () => {
  const store = new SqliteStore(":memory:");
  const now = Date.now();
  const job = cronsOf(store).create("work", "sibling", { name: "restored", body: "check", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
  cronsOf(store).fire(job, now + 1);
  let idle = false;
  const { delivery, sent, post, pet } = setup({ store, idle: async () => idle });
  const run = () => cronsOf(store).view("work", "sibling").runs[0]!;
  try {
    await delivery.adopt([pet]);
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
    expect(run().status).toBe("received");
    idle = true;
    await post({ kind: "turn-finished", text: "old human result", turn: "human" });
    await waitFor(() => run().status === "delivered");
    await post({ kind: "turn-finished", text: "late human result", turn: "human" });
    await post({ kind: "turn-failed", error: "late human error", turn: "human" });
    expect(run().status).toBe("delivered");
    expect(run().result).toBeNull();
    expect(run().started).toBeNull();
    await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "cron" });
    await post({ kind: "turn-finished", text: "wrong turn", turn: "human" });
    await post({ kind: "turn-failed", error: "wrong error", turn: "human" });
    expect(run().status).toBe("delivered");
    expect(run().error).toBeNull();
    await post({ kind: "turn-finished", text: "correct result", turn: "cron" });
    expect(run().status).toBe("answered");
    expect(run().result).toBe("correct result");
    expect(sent).toHaveLength(1);
  } finally { delivery.stop(); store.close(); }
});

test("unavailable idle probe keeps cron durable until the session can be checked", async () => {
  let available = false;
  const { delivery, sent, store } = setup({ idle: async () => { if (!available) throw new Error("offline"); return true; } });
  const now = Date.now();
  const job = cronsOf(store).create("work", "sibling", { name: "retry", body: "check", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
  try {
    delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
    await Bun.sleep(30);
    expect(sent).toHaveLength(0);
    expect(cronsOf(store).view("work", "sibling").runs[0]!.status).toBe("received");
    available = true;
    await waitFor(() => sent.length === 1);
  } finally { delivery.stop(); store.close(); }
});


test("session disconnect fails both accepted and not-yet-accepted scheduled submissions", async () => {
  for (const accepted of [false, true]) {
    const { delivery, sent, store, post } = setup();
    const now = Date.now();
    const job = cronsOf(store).create("work", "sibling", { name: "disconnect", body: "check", at: new Date(now + 1).toISOString().slice(0, -1) }, now);
    try {
      delivery.acceptScheduled("work", "sibling", cronsOf(store).fire(job, now + 1)!);
      await waitFor(() => cronsOf(store).view("work", "sibling").runs[0]!.status === "delivered");
      if (accepted) await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "cron" });
      await post({ kind: "turn-failed", scope: "session", error: "bridge disconnected" });
      const run = cronsOf(store).view("work", "sibling").runs[0]!;
      expect(run.status).toBe("failed");
      expect(run.error).toBe("bridge disconnected");
    } finally { delivery.stop(); store.close(); }
  }
});


test("core is injected once, then only after revision changes or context resets; refused sends retry it", async () => {
  let revision=1;
  const {delivery,send,post,sent,clock,store}=setup({memory:()=>({revision,text:`CORE${revision}\n`}), sends:[{status:"refused",reason:"busy"},{status:"sent"}]});
  try {
    send("one"); await waitFor(()=>sent.length===1);
    clock.tick(20); await waitFor(()=>sent.length===2);
    expect(sent[0]!.text).toContain("CORE1"); expect(sent[1]!.text).toContain("CORE1");
    await post({kind:"turn-finished",text:"done"});
    send("two"); await waitFor(()=>sent.length===3); expect(sent[2]!.text).not.toContain("CORE");
    await post({kind:"turn-finished",text:"done"}); revision=2;
    send("three"); await waitFor(()=>sent.length===4); expect(sent[3]!.text).toContain("CORE2");
    await post({kind:"turn-finished",text:"done"}); await post({kind:"session-started",continues:true});
    send("four"); await waitFor(()=>sent.length===5); expect(sent[4]!.text).toContain("CORE2");
  } finally {delivery.stop();store.close();}
});


test("the house's scouts ride with core: a change to the list alone sends both again", async () => {
  let scouts="general";
  const {delivery,send,post,sent,store}=setup({memory:()=>({revision:`1:${scouts}`,text:`CORE1\n<household-scouts>${scouts}</household-scouts>\n`})});
  try {
    send("one"); await waitFor(()=>sent.length===1); expect(sent[0]!.text).toContain("<household-scouts>general");
    await post({kind:"turn-finished",text:"done"});
    send("two"); await waitFor(()=>sent.length===2); expect(sent[1]!.text).not.toContain("household-scouts");
    await post({kind:"turn-finished",text:"done"}); scouts="general,prod-ops";
    send("three"); await waitFor(()=>sent.length===3); expect(sent[2]!.text).toContain("<household-scouts>general,prod-ops");
  } finally {delivery.stop();store.close();}
});

test("compaction during submission cannot mark the old core snapshot as current",async()=>{
  let finish!:(value:SendResult)=>void;
  const pending=new Promise<SendResult>(resolve=>{finish=resolve;});
  const {delivery,send,post,sent,store}=setup({memory:()=>({revision:1,text:"CORE\n"}),sends:[pending]});
  try {
    send("one");await waitFor(()=>sent.length===1);
    await post({kind:"session-started",continues:true});finish({status:"sent"});
    await waitFor(()=>store.unfinished("work","sibling")[0]?.status==="delivered");
    await post({kind:"turn-finished",text:"done"});
    send("two");await waitFor(()=>sent.length===2);expect(sent[1]!.text).toContain("CORE");
  }finally{delivery.stop();store.close();}
});

test("restart notice waits for idle, matches its own turn and holds incoming messages until release", async () => {
  const { delivery, sent, post, send, clock } = setup();
  await post({ kind: "prompt-accepted", text: "old work", turn: "old" });
  let released: (() => void) | undefined;
  const preparing = delivery.prepareRestart("work", "sibling", 1000).then(value => { released = value; });
  expect(sent).toHaveLength(0);
  send("message during restart");
  await post({ kind: "turn-finished", text: "done", turn: "old" });
  clock.tick(250);
  await waitFor(() => sent.length === 1);
  expect(sent[0]!.text).toContain("Save your work");
  // Whatever messengers the bot is in (an HTTP endpoint, Slack, none): the notice names none of them.
  expect(sent[0]!.text).toContain("Do not start new work or send messages.");
  expect(sent[0]!.text).not.toMatch(/Telegram|Slack|WhatsApp/);
  await post({ kind: "turn-finished", text: "done", turn: "old" });
  expect(released).toBeUndefined();
  await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "shutdown" });
  await post({ kind: "turn-finished", text: "done", turn: "unrelated" });
  expect(released).toBeUndefined();
  await post({ kind: "turn-finished", text: "done", turn: "shutdown" });
  await preparing;
  expect(sent).toHaveLength(1);
  released!();
  await waitFor(() => sent.length === 2);
  expect(sent[1]!.text).toContain("message during restart");
  delivery.stop();
});

test("a relaunch waiting for idle holds nothing while the bot works; at idle it is held for until released; a restart with notice supersedes it", async () => {
  const { delivery, sent, post, send, clock } = setup();
  await post({ kind: "prompt-accepted", text: "old work", turn: "old" });
  let idle = 0;
  const waiting = delivery.atIdle("work", "sibling", () => { idle++; });
  send("steer while busy");
  await waitFor(() => sent.length === 1); // a busy bot still gets messages
  expect(idle).toBe(0);
  await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "steer" });
  await post({ kind: "turn-finished", text: "done", turn: "steer" });
  expect(idle).toBe(1); // idle: told once, and held from now
  send("after the relaunch");
  clock.tick(250);
  await Bun.sleep(20);
  expect(sent).toHaveLength(1);
  waiting.release();
  await waitFor(() => sent.length === 2);
  // A restart with notice while one waits: not refused; the notice goes, the wait is over.
  const again = delivery.atIdle("work", "sibling", () => { idle++; });
  void again;
  await post({ kind: "prompt-accepted", text: sent[1]!.text, turn: "next" });
  const preparing = delivery.prepareRestart("work", "sibling", 1000);
  await post({ kind: "turn-finished", text: "done", turn: "next" });
  clock.tick(250);
  await waitFor(() => sent.length === 3);
  expect(sent[2]!.text).toContain("Save your work");
  expect(idle).toBe(1);
  await post({ kind: "prompt-accepted", text: sent[2]!.text, turn: "shutdown" });
  await post({ kind: "turn-finished", text: "done", turn: "shutdown" });
  (await preparing)();
  delivery.stop();
});

test("a restart's notice wait ends at once when Restart now or a stop supersede it (endNotice)", async () => {
  const { delivery, post } = setup();
  await post({ kind: "prompt-accepted", text: "long work", turn: "busy" }); // never idle in this test
  let released: (() => void) | undefined;
  const preparing = delivery.prepareRestart("work", "sibling", 180_000).then((release) => { released = release; });
  await Bun.sleep(10);
  expect(released).toBeUndefined();
  delivery.endNotice("work", "sibling");
  await preparing;
  expect(released).toBeDefined();
  released!();
  delivery.stop();
});

test("restart grace period expires even when idle probe hangs, and never sends a stale notice", async () => {
  let resolve!: (value: boolean) => void;
  const { delivery, clock, sent } = setup({ idle: () => new Promise(r => { resolve = r; }) });
  const preparing = delivery.prepareRestart("work", "sibling", 1000);
  await expect(delivery.prepareRestart("work", "sibling")).rejects.toThrow("already restarting");
  clock.tick(1000);
  const release = await preparing;
  resolve(true);
  await Promise.resolve();
  expect(sent).toHaveLength(0);
  release();
  delivery.stop();
});

test("uncertain restart submission is never retried", async () => {
  const { delivery, sent, clock } = setup({ sends: [{ status: "stuck", reason: "uncertain" }] });
  const preparing = delivery.prepareRestart("work", "sibling", 1000);
  await waitFor(() => sent.length === 1);
  clock.tick(500);
  await Promise.resolve();
  expect(sent).toHaveLength(1);
  clock.tick(500);
  (await preparing)();
  delivery.stop();
});

test("a delayed shutdown send cannot execute new commands after the deadline", async () => {
  const { delivery, pet, clock } = setup();
  let continueSend!: () => void;
  let lateResult: { ok: boolean; output: string } | undefined;
  pet.agent.send = async exec => {
    await new Promise<void>(r => { continueSend = r; });
    lateResult = await exec(["tmux", "paste-buffer"]);
    return { status: "stuck", reason: "deadline" };
  };
  const preparing = delivery.prepareRestart("work", "sibling", 1000);
  await waitFor(() => !!continueSend);
  clock.tick(1000);
  (await preparing)();
  continueSend();
  await waitFor(() => !!lateResult);
  expect(lateResult!.ok).toBe(false);
  delivery.stop();
});

test("disabled pets keep messages queued across mailbox initialization until explicitly resumed", async () => {
  const { delivery, pet, sent, send, clock } = setup();
  await delivery.suspend("work", "sibling");
  delivery.setPets([{ ...pet, enabled: false }]);
  send("queued while disabled");
  clock.tick(5000);
  await Promise.resolve();
  expect(sent).toHaveLength(0);
  delivery.setPets([pet]);
  expect(sent).toHaveLength(0);
  delivery.resume("work", "sibling");
  await waitFor(() => sent.length === 1);
  expect(sent[0]!.text).toContain("queued while disabled");
  delivery.stop();
});


test("presentation redaction does not change inbox correlation or native event identities", async () => {
  const { redactAgentEvent } = await import("../../src/app/scout-redaction");
  const { delivery, send, post, sent, updates, lines } = setup({ sanitizeEvent: (_h, _p, event) => redactAgentEvent(event, text => text.replaceAll("private-token", "[masked]")) });
  try {
    send("Task private-token");
    await waitFor(() => sent.length === 1);
    await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "private-token-turn" });
    const start = updates.find(update => update.kind === "turn-started");
    expect(start?.kind).toBe("turn-started");
    if (start?.kind === "turn-started") { expect(start.turn).toBe("private-token-turn"); expect(start.messages).toHaveLength(1); }
    await post({ kind: "tool-started", tool: "Bash", summary: "curl private-token", call: "private-token-call", turn: "private-token-turn", input: "private-token-fingerprint", action: { kind: "run", target: "private-token", says: "Use private-token" } });
    const progress = updates.find(update => update.kind === "progress");
    if (progress?.kind === "progress" && progress.event.kind === "tool-started") {
      expect(progress.event.call).toBe("private-token-call"); expect(progress.event.input).toBe("private-token-fingerprint"); expect(progress.event.summary).toBe("curl [masked]"); expect(progress.event.action?.target).toBe("[masked]");
    } else throw new Error("Missing tool progress");
    expect(lines.join("\n")).not.toContain("curl private-token");
    await post({ kind: "notification", text: "Value private-token", audience: "chat" });
    expect(updates.find(update => update.kind === "notification")).toMatchObject({ text: "Value [masked]" });
  } finally { delivery.stop(); }
});

test("a provider's 401 that echoes a refused key's ends reaches the owner's log without any piece of the key", async () => {
  const { logSafeAgentEvent } = await import("../../src/app/scout-redaction");
  const { translatePacket } = await import("../plugins/codex-kit");
  const stored = "sk-qa12fAbCdEfGhIjKlMnOpQrStUvWxYz3333";
  const { delivery, send, post, sent, lines } = setup({ sanitizeEvent: (_h, _p, event) => logSafeAgentEvent(event, text => text, () => [stored]) });
  try {
    for (const message of [
      "unexpected status 401 Unauthorized: Incorrect API key provided: sk-qa12f**************************3333. You can find your API key at https://platform.openai.com/account/api-keys.",
      "unexpected status 401 Unauthorized: invalid x-api-key qa12f…3333 (key refused)",
    ]) {
      send("Task");
      await waitFor(() => sent.length > 0);
      const prompt = sent.pop()!.text;
      await post({ kind: "prompt-accepted", text: prompt, turn: "t1" });
      for (const event of translatePacket({ method: "turn/completed", params: { turn: { id: "t1", status: "failed", error: { message } } } })) await post(event);
    }
    const failed = lines.filter((line) => line.includes("turn failed"));
    expect(failed).toHaveLength(2);
    for (const fragment of ["qa12f", "3333", "sk-qa"]) expect(failed.join("\n")).not.toContain(fragment);
    expect(failed[0]).toContain("turn failed: The model provider refused the request (HTTP 401). Its message may have quoted part of a key, so it is not shown.");
  } finally { delivery.stop(); }
});

function inboxEvent(n: number, inbox = 'alerts', place = 'pet:sibling@c1') {
  return {origin:'inbox' as const,ref:`inbox-${n}` as MessageRef,place,text:`FULL_EXTERNAL_BODY_${n}`,header:{...fromChat(n,true),from:{id:`source-${inbox}`,name:inbox,trust:'guest' as const},channel:{...fromChat(n).channel,meta:{inbox,inboxTitle:inbox,eventTitle:`Event ${n}`,receivedAt:new Date(Date.UTC(2026,10,9,12,0,n)).toISOString()}},place:{id:place,kind:'pet-thread',title:'Sibling'}}};
}

test('offline inbox backlog returns as one digest grouped by source, then acknowledgments cover all originals',async()=>{
 const s=setup();
 try {
  await s.delivery.suspend('work','sibling');
  for(let n=0;n<100;n++)s.delivery.send('work','sibling',inboxEvent(n,n%2?'mail':'alerts'));
  expect(s.sent).toHaveLength(0);
  expect(s.store.unfinished('work','sibling')).toHaveLength(100);
  s.delivery.resume('work','sibling');
  await waitFor(()=>s.sent.length===1);
  expect(s.sent[0]!.text).toContain('inbox_catchup');
  expect(s.sent[0]!.text).toContain('"count":100');
  expect(s.sent[0]!.text.match(/"count":50/g)).toHaveLength(2);
  expect(s.sent[0]!.text).toContain('inbox_history');
  expect(s.sent[0]!.text).not.toContain('FULL_EXTERNAL_BODY');
  expect(s.sent[0]!.text.length).toBeLessThan(6000);
  expect(s.store.unfinished('work','sibling').every(m=>m.status==='delivered')).toBe(true);
  await s.post({kind:'turn-finished',text:''});
  expect(s.store.unfinished('work','sibling')).toHaveLength(0);
  s.delivery.resume('work','sibling');expect(s.sent).toHaveLength(1);
 } finally{s.delivery.stop();}
});

test('digest survives daemon restart and does not merge distinct reply places',async()=>{
 const store=new SqliteStore(':memory:');const first=setup({store});
 await first.delivery.suspend('work','sibling');
 first.delivery.send('work','sibling',inboxEvent(1));
 first.delivery.send('work','sibling',inboxEvent(2,'alerts','pet:sibling@c2'));
 first.delivery.stop();
 const second=setup({store});
 try {
  await waitFor(()=>second.sent.length===1);
  expect(second.sent[0]!.text).toContain('inbox_catchup');
  expect(second.sent[0]!.text).toContain('"count":1');
  expect(second.sent[0]!.text).not.toContain('pet:sibling@c2');
  await second.post({kind:'turn-finished',text:''});
  await waitFor(()=>second.sent.length===2);
  expect(second.sent[1]!.text).toContain('pet:sibling@c2');
 }finally{second.delivery.stop();}
});

test('interrupted delivered inbox events are recovered as uncertain catch-up, not raw replay',async()=>{
 const s=setup();
 try {
  s.delivery.send('work','sibling',inboxEvent(1));
  s.clock.tick(1200);await waitFor(()=>s.sent.length===1);
  expect(s.sent[0]!.text).toContain('FULL_EXTERNAL_BODY_1');
  await s.delivery.suspend('work','sibling');
  expect(s.store.unfinished('work','sibling')[0]!.status).toBe('received');
  s.delivery.resume('work','sibling');await waitFor(()=>s.sent.length===2);
  expect(s.sent[1]!.text).toContain('completion was not confirmed');
  expect(s.sent[1]!.text).not.toContain('FULL_EXTERNAL_BODY_1');
  await s.post({kind:'turn-finished',text:''});expect(s.store.unfinished('work','sibling')).toHaveLength(0);
 }finally{s.delivery.stop();}
});

test('temporarily unavailable VM retains events and gives a digest when ready',async()=>{
 let ready=false;const s=setup({idle:async()=>ready});
 try {
  s.delivery.send('work','sibling',inboxEvent(1));
  s.delivery.send('work','sibling',inboxEvent(2));
  await Bun.sleep(20);expect(s.sent).toHaveLength(0);
  ready=true;s.clock.tick(1200);
  await waitFor(()=>s.sent.length===1);
  expect(s.sent[0]!.text).toContain('"count":2');
  expect(s.sent[0]!.text).toContain('inbox_catchup');
 }finally{s.delivery.stop();}
});

test('a send interrupted by VM loss retries a compact digest without losing queue rows',async()=>{
 const s=setup();const original=s.pet.agent.send;let attempts=0;
 s.pet.agent.send=async(...args)=>{if(++attempts===1)throw Error('VM unavailable');return original(...args);};
 try{
  s.delivery.send('work','sibling',inboxEvent(1));
  s.clock.tick(1200);await waitFor(()=>s.sent.length===1);
  expect(s.sent[0]!.text).toContain('inbox_catchup');
  expect(s.store.unfinished('work','sibling')[0]!.status).toBe('delivered');
 }finally{s.delivery.stop();}
});

test('failed inbox turn does not leave catch-up delivery blocked forever',async()=>{
 const s=setup();try{
  s.delivery.send('work','sibling',inboxEvent(1));s.clock.tick(1200);await waitFor(()=>s.sent.length===1);
  await s.post({kind:'turn-failed',error:'session disappeared',scope:'session'});
  await waitFor(()=>s.sent.length===2);expect(s.sent[1]!.text).toContain('inbox_catchup');
 }finally{s.delivery.stop();}
});

test("Claude parallel Bash completion cannot close a pending Read permission; exact completion cancels only its own request", async () => {
  const pending: { signal: AbortSignal; resolve: (answer: DialogAnswer | undefined) => void }[] = [];
  const { delivery, sent, send } = setup({ nativeClaude: true, visible: async () => true, answer: signal => {
    const wait = Promise.withResolvers<DialogAnswer | undefined>();
    pending.push({ signal: signal!, resolve: wait.resolve });
    signal!.addEventListener("abort", () => wait.resolve(undefined), { once: true });
    return wait.promise;
  } });
  const post = (hook_event_name: string, tool_name: string, tool_input: object, tool_use_id?: string, prompt_id = "turn") =>
    delivery.onPayload("work", "sibling", { hook_event_name, tool_name, tool_input, tool_use_id, prompt_id });
  const read = { file_path: "/volumes/server/memory.md" }, other = { file_path: "/volumes/server/other.md" }, bash = { command: "sleep 1" };
  try {
    await post("PreToolUse", "Bash", bash, "bash");
    await post("PreToolUse", "Read", read, "read");
    const first = post("PermissionRequest", "Read", read);
    await post("PreToolUse", "Read", other, "other");
    const second = post("PermissionRequest", "Read", other);
    send("queued behind permissions");
    await post("PostToolUse", "Bash", bash, "bash");
    expect(pending.map(p => p.signal.aborted)).toEqual([false, false]);
    await post("PostToolUse", "Read", read, "read", "older-turn");
    expect(pending[0]!.signal.aborted).toBe(false);
    await post("PostToolUse", "Read", read, "read");
    expect(await first).toEqual({});
    expect(pending.map(p => p.signal.aborted)).toEqual([true, false]);
    expect(sent).toHaveLength(0);
    pending[1]!.resolve({ kind: "deny" });
    expect(await second).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    await waitFor(() => sent.length === 1);
  } finally { delivery.stop(); }
});

test("a subagent permission hook stays answerable while the main terminal still shows an input box", async () => {
  let signal: AbortSignal | undefined;
  const answer = Promise.withResolvers<DialogAnswer>();
  const s = setup({ nativeClaude: true, visible: async () => false, answer: received => { signal = received; return answer.promise; } });
  const state = () => s.send("room dimensions", "room"); // replaying a known ref only reads its delivery state
  const call = { prompt_id: "research", agent_id: "lg", tool_name: "Bash", tool_input: { command: "curl https://example.com" }, tool_use_id: "download" };
  try {
    await s.delivery.onPayload("work", "sibling", { ...call, hook_event_name: "PreToolUse" });
    const waiting = s.delivery.onPayload("work", "sibling", { ...call, hook_event_name: "PermissionRequest", tool_use_id: undefined });
    state();
    await Bun.sleep(35); // screen probes used to dismiss the synchronous hook before its prompt was drawn
    expect(signal!.aborted).toBe(false);
    expect(state()).toEqual({ activity: "dialog", queued: 1 });
    expect(s.sent).toHaveLength(0);
    for (const payload of [
      { hook_event_name: "UserPromptSubmit", prompt_id: "notification", prompt: "<task-notification>Another agent completed</task-notification>" },
      { hook_event_name: "Stop", prompt_id: "notification", last_assistant_message: "Waiting for LG" },
      { hook_event_name: "Stop", prompt_id: "research", last_assistant_message: "Main turn ended; LG still asks" },
      { hook_event_name: "SessionStart", source: "compact" },
      { hook_event_name: "StopFailure", prompt_id: "notification", error: "overloaded_error" },
    ]) await s.delivery.onPayload("work", "sibling", payload);
    expect(signal!.aborted).toBe(false);
    expect(state().activity).toBe("dialog");
    answer.resolve({ kind: "deny" });
    expect(await waiting).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("room dimensions");
  } finally { s.delivery.stop(); }
});

test("ending the exact main turn cancels its pending question even when its HTTP hook still waits", async () => {
  let signal: AbortSignal | undefined;
  const s = setup({ nativeClaude: true, visible: async () => false, answer: received => {
    signal = received;
    return new Promise(resolve => received!.addEventListener("abort", () => resolve(undefined), { once: true }));
  } });
  const call = { hook_event_name: "PermissionRequest", prompt_id: "question-turn", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Depth?", options: [{ label: "60 cm" }], multiSelect: false }] } };
  try {
    const waiting = s.delivery.onPayload("work", "sibling", call);
    s.send("room dimensions");
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "Stop", prompt_id: "different-turn" });
    expect(signal!.aborted).toBe(false);
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "Stop", prompt_id: "question-turn" });
    expect(await waiting).toEqual({});
    expect(signal!.aborted).toBe(true);
    await waitFor(() => s.sent.length === 1);
  } finally { s.delivery.stop(); }
});

test("a main question seen on screen and then dismissed closes even if its HTTP hook is still alive", async () => {
  let visible = false, probes = 0, signal: AbortSignal | undefined;
  const s = setup({ nativeClaude: true, visible: async () => { probes++; return visible; }, answer: received => {
    signal = received;
    return new Promise(resolve => received!.addEventListener("abort", () => resolve(undefined), { once: true }));
  } });
  try {
    const waiting = s.delivery.onPayload("work", "sibling", { hook_event_name: "PermissionRequest", prompt_id: "question-turn", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Depth?", options: [{ label: "60 cm" }], multiSelect: false }] } });
    s.send("room dimensions");
    await waitFor(() => probes > 0);
    expect(signal!.aborted).toBe(false); // the hook ran before the menu was painted
    visible = true;
    const before = probes;
    await waitFor(() => probes > before);
    visible = false; // Escape, no completion hook
    expect(await waiting).toEqual({});
    expect(signal!.aborted).toBe(true);
    await waitFor(() => s.sent.length === 1);
  } finally { s.delivery.stop(); }
});

test("a failed Claude screen read followed by an ordinary input is not a terminal answer", async () => {
  const ready = await Bun.file(join(import.meta.dir, "../agent-adapters/screens/idle.txt")).text();
  let readable = false, probes = 0, signal: AbortSignal | undefined;
  const answer = Promise.withResolvers<DialogAnswer>();
  const s = setup({ nativeClaude: true, visible: () => {
    probes++;
    return claudeCodeTmux.dialogVisible(async () => ({ ok: readable, output: readable ? ready : "" }));
  }, answer: received => { signal = received; return answer.promise; } });
  try {
    const waiting = s.delivery.onPayload("work", "sibling", { hook_event_name: "PermissionRequest", prompt_id: "permission", tool_name: "Bash", tool_input: { command: "curl https://example.com" } });
    s.send("room dimensions");
    await waitFor(() => probes > 0);
    const before = probes;
    readable = true;
    await waitFor(() => probes > before);
    expect(signal!.aborted).toBe(false);
    expect(s.sent).toHaveLength(0);
    answer.resolve({ kind: "deny" });
    expect(await waiting).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    await waitFor(() => s.sent.length === 1);
  } finally { s.delivery.stop(); }
});

test("background task turns cannot clear a permission that only the terminal can answer", async () => {
  let visible = true;
  const s = setup({ nativeClaude: true, visible: async () => visible });
  const state = () => s.send("room dimensions", "room");
  try {
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission" });
    state();
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "UserPromptSubmit", prompt_id: "notification", prompt: "<task-notification>Another agent completed</task-notification>" });
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "Stop", prompt_id: "notification", last_assistant_message: "Waiting" });
    expect(state()).toEqual({ activity: "dialog", queued: 1 });
    expect(s.sent).toHaveLength(0);
    visible = false; // the person dismisses the native permission with Escape
    await waitFor(() => s.sent.length === 1);
    expect(state().queued).toBe(0);
  } finally { s.delivery.stop(); }
});

test("a dialog discovered while sending updates status and notifies the owner until the screen is clear", async () => {
  let visible = true;
  const s = setup({ visible: async () => visible });
  const state = () => s.send("room dimensions", "room");
  s.pet.agent.send = async () => ({ status: "refused", reason: "native permission", blockedBy: "dialog" });
  try {
    state();
    await waitFor(() => state().activity === "dialog");
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown")).toHaveLength(1);
    expect(s.store.unfinished("work", "sibling")[0]!.status).toBe("received");
    s.pet.agent.send = async (_, text) => { s.sent.push({ text, at: Date.now(), canSubmit: () => true }); return { status: "sent" }; };
    visible = false;
    await waitFor(() => s.sent.length === 1);
  } finally { s.delivery.stop(); }
});

test("the owner's stop dismisses a terminal-only request and resumes its queued messages without another hook", async () => {
  const s = setup({ visible: async () => true });
  const send = s.pet.agent.send;
  s.pet.agent.send = async () => ({ status: "refused", reason: "native permission", blockedBy: "dialog" });
  try {
    s.send("room dimensions");
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === "unknown"));
    s.pet.agent.send = send;
    expect(await s.delivery.interrupt("work", "sibling", async () => false)).toEqual({ status: "stopped" });
    expect(s.interrupts).toEqual(["Escape"]);
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("room dimensions");
    expect(s.updates.some(update => update.kind === "dialog" && update.dialog === undefined)).toBe(true);
  } finally { s.delivery.stop(); }
});

test("Claude identical parallel calls remain ambiguous until a matching id or terminal closure resolves them", async () => {
  const signals: AbortSignal[] = [];
  const { delivery } = setup({ nativeClaude: true, visible: async () => true, answer: signal => {
    signals.push(signal!);
    return new Promise(resolve => signal!.addEventListener("abort", () => resolve(undefined)));
  } });
  const payload = { prompt_id: "turn", tool_name: "Read", tool_input: { file_path: "/outside" } };
  try {
    for (const tool_use_id of ["first", "second"]) await delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PreToolUse", tool_use_id });
    const waiting = delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PermissionRequest" });
    await delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PostToolUse", tool_use_id: "first" });
    expect(signals[0]!.aborted).toBe(false);
    // A repeated completion of the other identical call must not claim the remaining call's dialog.
    await delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PostToolUse", tool_use_id: "first" });
    expect(signals[0]!.aborted).toBe(false);
    await delivery.onPayload("work", "sibling", { hook_event_name: "SessionStart", source: "startup" });
    expect(await waiting).toEqual({});
  } finally { delivery.stop(); }
});

test("late allow after a session closes is discarded, including callbacks that ignore abort", async () => {
  const answer = Promise.withResolvers<DialogAnswer>();
  const { delivery, post } = setup({ answer: () => answer.promise, visible: async () => true });
  try {
    const waiting = delivery.onPayload("work", "sibling", { waits: question });
    await post({ kind: "dialog-closed" });
    answer.resolve({ kind: "allow" });
    expect(await waiting).toEqual({});
  } finally { delivery.stop(); }
});

test("closing a mailbox aborts its pending permissions and rejects late approvals", async () => {
  const answer = Promise.withResolvers<DialogAnswer>();
  let signal: AbortSignal | undefined;
  const { delivery } = setup({ answer: s => { signal = s; return answer.promise; }, visible: async () => true });
  const waiting = delivery.onPayload("work", "sibling", { waits: question });
  delivery.setPets([]);
  expect(signal!.aborted).toBe(true);
  answer.resolve({ kind: "allow" });
  expect(await waiting).toEqual({});
  delivery.stop();
});

test("a second dialog invalidates an older terminal probe even while the first was already open", async () => {
  const probe = Promise.withResolvers<boolean>();
  const probing = Promise.withResolvers<void>();
  let looks = 0;
  const { delivery, post, sent, send } = setup({ visible: () => {
    if (looks++ > 0) return Promise.resolve(true); // the second dialog is still open
    probing.resolve();
    return probe.promise;
  } });
  try {
    await post({ kind: "dialog-opened", dialog: "permission", summary: "first", input: "first" });
    await probing.promise; // the old observation is in flight
    await post({ kind: "dialog-opened", dialog: "permission", summary: "second", input: "second" });
    send("queued");
    probe.resolve(false);
    // Let the stale observation complete; any fresh probe still sees the second dialog.
    await Bun.sleep(1);
    expect(sent).toHaveLength(0);
  } finally { delivery.stop(); }
});

test("matching permission closure survives throttling while unrelated completions remain rate limited", async () => {
  let signal: AbortSignal | undefined;
  const { delivery, updates } = setup({ nativeClaude: true, eventsPerSecond: 0.1, visible: async () => true, answer: s => {
    signal = s;
    return new Promise(resolve => s!.addEventListener("abort", () => resolve(undefined)));
  } });
  const payload = { prompt_id: "turn", tool_name: "Read", tool_input: { file_path: "/memory" }, tool_use_id: "read" };
  try {
    for (const tool_use_id of ["one", "two"]) await delivery.onPayload("work", "sibling", { ...payload, tool_use_id, hook_event_name: "PostToolUse" });
    const progressBefore = updates.filter(u => u.kind === "progress").length;
    await delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PreToolUse" });
    const waiting = delivery.onPayload("work", "sibling", { ...payload, tool_use_id: undefined, hook_event_name: "PermissionRequest" });
    await delivery.onPayload("work", "sibling", { ...payload, tool_name: "Bash", tool_input: { command: "sleep 1" }, tool_use_id: "unrelated", hook_event_name: "PostToolUse" });
    expect(signal!.aborted).toBe(false);
    expect(updates.filter(u => u.kind === "progress")).toHaveLength(progressBefore);
    await delivery.onPayload("work", "sibling", { ...payload, hook_event_name: "PostToolUseFailure" });
    expect(signal!.aborted).toBe(true);
    expect(await waiting).toEqual({});
  } finally { delivery.stop(); }
});

test("a screen-only dialog discovered while sending an idle pet's scheduled prompt leaves it idle once the screen clears", async () => {
  let visible = true;
  const s = setup({ visible: async () => visible });
  const send = s.pet.agent.send;
  s.pet.agent.send = async () => ({ status: "refused", reason: "native permission", blockedBy: "dialog" });
  try {
    s.delivery.send("work", "sibling", { text: "daily digest", origin: "cron" });
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === "unknown"));
    s.pet.agent.send = send;
    visible = false; // the transient screen went away; no turn ran, so no Stop will ever come
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("daily digest");
  } finally { s.delivery.stop(); }
});

test("a dialog only seen on screen is read off it and put to the person; their choice is pressed while it is still drawn", async () => {
  let visible = true;
  const drawn: ScreenDialog = { question: "Bash command\ndate > now.txt\nDo you want to proceed?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const pressed: string[] = [];
  const s = setup({ visible: async () => visible, answer: () => ({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] }), screenDialog: {
    read: async () => (visible ? drawn : undefined),
    choose: async (_exec, dialog, key) => { pressed.push(key); visible = false; return dialog === drawn ? "taken" : "not-pressed"; },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" });
    await waitFor(() => pressed.length === 1);
    expect(s.asked).toEqual([{ kind: "questions", questions: [{ text: drawn.question, options: [{ label: "1. Yes" }, { label: "2. No" }], multiSelect: false }] }]);
    expect(pressed).toEqual(["1"]);
    // Household reads it to put it to the person: the chat is not told to go to the terminal.
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown")).toEqual([{ kind: "dialog", house: "work", pet: "sibling", dialog: "unknown", screen: true }]);
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === undefined));
    expect(s.has("dialog on screen answered from the chat (1)")).toBe(1);
  } finally { s.delivery.stop(); }
});

test("a bot held while its dialog's answer is being pressed (its workspace paused) gets no key: the fence goes into the press, and into a stop's; why is said", async () => {
  const drawn: ScreenDialog = { question: "Bash command\ndate > now.txt\nDo you want to proceed?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const pressed: string[] = [];
  // The adapter reads its screen before its key: the hold lands meanwhile.
  const { promise: reading, resolve: readingNow } = Promise.withResolvers<void>();
  const { promise: read, resolve: readDone } = Promise.withResolvers<void>();
  const stopping = { reading: Promise.withResolvers<void>(), read: Promise.withResolvers<void>() };
  const s = setup({ visible: async () => true, answer: () => ({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] }), interrupting: async () => { stopping.reading.resolve(); await stopping.read.promise; }, screenDialog: {
    read: async () => drawn,
    choose: async (_exec, _dialog, key, still) => {
      readingNow();
      await read;
      if (still && !still()) return "fenced";
      pressed.push(key);
      return "taken";
    },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" });
    await reading;
    expect(s.delivery.fenced("work", "sibling")).toBeUndefined();
    await s.delivery.hold("work", "sibling", PAUSED_FENCE);
    expect(s.delivery.fenced("work", "sibling")).toBe(PAUSED_FENCE);
    readDone();
    await waitFor(() => s.has("got no answer from the chat, the bot held meanwhile") === 1);
    expect(pressed).toEqual([]);
    expect(s.has("no key that answers it went (an arrow may have moved its highlight)")).toBe(1);
    // It still waits in the terminal, and that is said (for when the hold is let go).
    expect(s.updates.filter((update) => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toHaveLength(1);
    // A stop while held: nothing pressed, and why.
    expect(await s.delivery.interrupt("work", "sibling", async () => false)).toEqual({ status: "fenced", reason: PAUSED_FENCE });
    // A stop under way as the hold lands: its key is not sent either.
    s.delivery.release("work", "sibling");
    expect(s.delivery.fenced("work", "sibling")).toBeUndefined();
    const stop = s.delivery.interrupt("work", "sibling", async () => false);
    await stopping.reading.promise;
    await s.delivery.hold("work", "sibling", PAUSED_FENCE);
    stopping.read.resolve();
    expect(await stop).toEqual({ status: "fenced", reason: PAUSED_FENCE });
    expect(s.interrupts).toEqual([]);
  } finally { s.delivery.stop(); }
});

test("an answer pressed on screen but not confirmed there is not counted as answered: the dialog stays open and the person is told", async () => {
  const drawn: ScreenDialog = { question: "Ready to code?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const pressed: string[] = [];
  const s = setup({ visible: async () => true, answer: () => ({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] }), screenDialog: {
    read: async () => drawn,
    choose: async (_exec, _dialog, key) => { pressed.push(key); return "not-taken"; },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your approval for the plan" });
    await waitFor(() => s.has("was not confirmed on screen (1)") === 1);
    expect(pressed).toEqual(["1"]);
    expect(s.has("answered from the chat")).toBe(0);
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toHaveLength(1);
    expect(s.updates.some(update => update.kind === "dialog" && update.dialog === undefined)).toBe(false);
    expect(s.delivery.activity("work", "sibling")).toBe("dialog");
  } finally { s.delivery.stop(); }
});

test("a screen-only dialog gone before its answer could be pressed closes truthfully: nothing pressed, no notice to go to the terminal", async () => {
  const drawn: ScreenDialog = { question: "Trust this repository?", options: [{ key: "decline", label: "No" }, { key: "trust", label: "Yes" }] };
  let visible = true;
  const s = setup({ visible: async () => visible, answer: () => ({ kind: "answers", answers: [{ chosen: ["Yes"] }] }), screenDialog: {
    read: async () => drawn,
    choose: async () => { visible = false; return "gone"; },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your input" });
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === undefined));
    expect(s.has("was gone before its answer came")).toBe(1);
    expect(s.has("answered from the chat")).toBe(0);
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toEqual([]);
    expect(s.delivery.activity("work", "sibling")).not.toBe("dialog");
  } finally { s.delivery.stop(); }
});

test("an answer whose pressing failed midway is unknown, not counted as answered: the dialog stays open and the person is told", async () => {
  const drawn: ScreenDialog = { question: "Ready to code?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const s = setup({ visible: async () => true, answer: () => ({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] }), screenDialog: {
    read: async () => drawn,
    choose: async () => { throw new Error("exec timed out"); },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your approval for the plan" });
    await waitFor(() => s.has("whether 1 was pressed is unknown") === 1);
    expect(s.has("not confirmed on screen")).toBe(0);
    expect(s.has("answered from the chat")).toBe(0);
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toHaveLength(1);
    expect(s.delivery.activity("work", "sibling")).toBe("dialog");
  } finally { s.delivery.stop(); }
});

test("a screen-only dialog that cannot be read stays in the terminal, and the person is told so", async () => {
  const s = setup({ visible: async () => true, screenDialog: { read: async () => undefined, choose: async () => "taken" } });
  (s.delivery as unknown as { timing: { screenDialogReadsMs: number[] } }).timing.screenDialogReadsMs = [0, 1];
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" });
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen));
    expect(s.asked).toEqual([]);
    expect(s.has("could not be read; it stays in the terminal")).toBe(1);
  } finally { s.delivery.stop(); }
});

test("Claude Code's auto-mode billing notice becomes the owner's card: Continue presses Enter, Cancel presses Esc", async () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "../agent-adapters/screens", `${name}.txt`), "utf8");
  const notice = screen("classifier-billing-2.1.354");
  for (const [label, key] of [["Continue", "Enter"], ["Cancel", "Escape"]] as const) {
    let shown = notice;
    const pressed: string[][] = [];
    const exec: Exec = async (argv) => {
      if (argv[1] === "display-message") return { ok: true, output: "0" };
      if (argv[1] === "capture-pane") return { ok: true, output: shown };
      pressed.push(argv);
      shown = screen("idle"); // answered, it is gone
      return { ok: true, output: "" };
    };
    const s = setup({ nativeClaude: true, exec, visible: () => claudeCodeTmux.dialogVisible(exec), screenDialog: claudeCodeTmux.screenDialog, answer: () => ({ kind: "answers", answers: [{ chosen: [label] }] }) });
    try {
      // No hook brings it but this notification, some seconds into the wait.
      await s.delivery.onPayload("work", "sibling", { hook_event_name: "Notification", notification_type: "agent_needs_input", message: "Auto mode has a classifier billing notice to acknowledge" });
      await waitFor(() => pressed.length === 1);
      expect(s.asked).toHaveLength(1);
      const asked = s.asked[0] as Extract<DialogQuestion, { kind: "questions" }>;
      expect(asked.questions[0]!.text).toContain("may be billed to the account of the bot's key");
      expect(asked.questions[0]!.options.map(option => option.label)).toEqual(["Continue", "Cancel"]);
      expect(pressed).toEqual([["tmux", "send-keys", "-t", "=main:0.0", key]]);
      await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === undefined));
      expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toEqual([]);
    } finally { s.delivery.stop(); }
  }
});

test("a trust question dismissed in the terminal after the arrow went is gone: no Enter, and no notice to go to the terminal", async () => {
  const screen = (name: string) => readFileSync(join(import.meta.dir, "../agent-adapters/screens", `${name}.txt`), "utf8");
  let shown = screen("worktree-trust-2.1.354");
  const pressed: string[][] = [];
  const exec: Exec = async (argv) => {
    if (argv[1] === "display-message") return { ok: true, output: "0" };
    if (argv[1] === "capture-pane") return { ok: true, output: shown };
    pressed.push(argv.slice(4));
    shown = screen("idle"); // the arrow moved nothing: someone answered it in the terminal meanwhile
    return { ok: true, output: "" };
  };
  const s = setup({ nativeClaude: true, exec, visible: () => claudeCodeTmux.dialogVisible(exec), screenDialog: claudeCodeTmux.screenDialog, answer: () => ({ kind: "answers", answers: [{ chosen: ["Yes, I trust this repository"] }] }) });
  try {
    await s.delivery.onPayload("work", "sibling", { hook_event_name: "Notification", notification_type: "agent_needs_input", message: "Claude Code needs your input" });
    await waitFor(() => s.has("was gone before its answer came") === 1, 4_000); // the adapter's own settling and looks
    expect(pressed).toEqual([["Down"]]);
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === undefined));
    expect(s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen)).toEqual([]);
  } finally { s.delivery.stop(); }
});

test("a late hint that something waits on screen, with the input box back, goes quietly: no notice, no card, nothing held", async () => {
  let looks = 0;
  const s = setup({ visible: async () => { looks++; return false; }, screenDialog: { read: async () => undefined, choose: async () => "taken" } });
  try {
    await s.post({ kind: "dialog-hint", summary: "Auto mode has a classifier billing notice to acknowledge" });
    await waitFor(() => looks === 1);
    s.send("after the hint");
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("after the hint");
    expect(s.updates.filter(update => update.kind === "dialog")).toEqual([]);
    expect(s.asked).toEqual([]);
    expect(s.has("dialog open")).toBe(0);
  } finally { s.delivery.stop(); }
});

test("a hint that comes while a permission waits is kept, and the screen is looked at once that permission is answered", async () => {
  const permission = Promise.withResolvers<DialogAnswer>();
  let visible = true, asks = 0;
  const pressed: string[] = [];
  const drawn: ScreenDialog = { question: "Billing?", options: [{ key: "continue", label: "Continue" }, { key: "cancel", label: "Cancel" }] };
  const s = setup({
    visible: async () => visible,
    answer: () => (++asks === 1 ? permission.promise : { kind: "answers", answers: [{ chosen: ["Cancel"] }] }),
    screenDialog: { read: async () => (visible ? drawn : undefined), choose: async (_exec, _dialog, key) => { pressed.push(key); visible = false; return "taken"; } },
  });
  try {
    const waiting = s.delivery.onPayload("work", "sibling", { waits: { kind: "permission", tool: "Bash", detail: "rm -rf build" } });
    await waitFor(() => s.asked.length === 1);
    await s.post({ kind: "dialog-hint", summary: "Auto mode has a classifier billing notice to acknowledge" });
    await Bun.sleep(30);
    expect(s.asked).toHaveLength(1); // not taken for the permission's own notification, nor dropped
    permission.resolve({ kind: "allow" });
    await waiting;
    await waitFor(() => pressed.length === 1);
    expect(s.asked).toHaveLength(2);
    expect(s.asked[1]).toMatchObject({ kind: "questions", questions: [{ text: "Billing?" }] });
    expect(pressed).toEqual(["cancel"]);
  } finally { s.delivery.stop(); }
});

test("a burst of hints makes one look at the screen, and one more after it at most every 2 s", async () => {
  let looks = 0;
  const gate = Promise.withResolvers<void>();
  const s = setup({ visible: async () => { looks++; await gate.promise; return false; } });
  try {
    for (let i = 0; i < 50; i++) await s.post({ kind: "dialog-hint", summary: `hint ${i}` });
    await waitFor(() => looks === 1);
    gate.resolve();
    await Bun.sleep(20);
    expect(looks).toBe(1); // the hints that came meanwhile wait for the rate
    s.clock.tick(2_000);
    await waitFor(() => looks === 2);
    s.clock.tick(10_000);
    await Bun.sleep(20);
    expect(looks).toBe(2);
    expect(s.updates.filter(update => update.kind === "dialog")).toEqual([]);
  } finally { s.delivery.stop(); }
});

test("a look at the screen for a hint that returns after a restart opens no dialog and tells nobody", async () => {
  let looks = 0;
  const seen = Promise.withResolvers<boolean>();
  const s = setup({ visible: async () => { looks++; return seen.promise; }, screenDialog: { read: async () => ({ question: "Billing?", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }] }), choose: async () => "taken" } });
  try {
    await s.post({ kind: "dialog-hint", summary: "Auto mode has a classifier billing notice to acknowledge" });
    await waitFor(() => looks === 1);
    s.delivery.restarted("work", "sibling");
    seen.resolve(true); // the old session's screen
    await Bun.sleep(30);
    expect(s.updates.filter(update => update.kind === "dialog")).toEqual([]);
    expect(s.asked).toEqual([]);
    expect(s.delivery.activity("work", "sibling")).not.toBe("dialog");
    expect(looks).toBe(1);
  } finally { s.delivery.stop(); }
});

/** An agent with a screen-only dialog Household can read (`drawn`), and the keys pressed into it. */
function screenSetup(answer: (signal?: AbortSignal) => Promise<DialogAnswer | undefined> | DialogAnswer | undefined) {
  const state = { visible: true, pressed: [] as string[] };
  const drawn: ScreenDialog = { question: "Do you want to proceed?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const s = setup({ visible: async () => state.visible, answer, screenDialog: {
    read: async () => (state.visible ? drawn : undefined),
    choose: async (_exec, _dialog, key) => { state.pressed.push(key); state.visible = false; return "taken"; },
  } });
  const unknown = () => s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" });
  const notices = () => s.updates.filter(update => update.kind === "dialog" && update.dialog === "unknown" && !update.screen).length;
  return { s, state, unknown, notices };
}

test("the owner's stop on a screen-only dialog's card withdraws the card and interrupts the agent", async () => {
  const answered = Promise.withResolvers<DialogAnswer>();
  const { s, state, unknown } = screenSetup(() => answered.promise);
  try {
    await unknown();
    await waitFor(() => s.asked.length === 1);
    const result = await s.delivery.interrupt("work", "sibling", async () => { answered.resolve({ kind: "stopped" }); return true; });
    expect(result).toEqual({ status: "stopped" });
    expect(s.interrupts).toEqual(["Escape"]); // what cancels it on screen was pressed
    expect(state.pressed).toEqual([]);
  } finally { s.delivery.stop(); }
});

test("a screen-only dialog not answered with an option goes back to the terminal, and the owner is told", async () => {
  const { s, state, unknown, notices } = screenSetup(() => ({ kind: "timeout", answers: [undefined] }));
  try {
    await unknown();
    await waitFor(() => notices() === 1);
    expect(state.pressed).toEqual([]);
    expect(s.has("was not answered with an option")).toBe(1);
  } finally { s.delivery.stop(); }
});

test("a second screen-only dialog right after an answered one is asked too", async () => {
  const { s, state, unknown } = screenSetup(() => ({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] }));
  try {
    await unknown();
    await waitFor(() => state.pressed.length === 1);
    state.visible = true; // the next one, drawn before any look at the screen
    await unknown();
    await waitFor(() => state.pressed.length === 2);
    expect(s.asked).toHaveLength(2);
  } finally { s.delivery.stop(); }
});

test("a screen-only dialog answered in the terminal while its card waits: the card goes and the queue moves", async () => {
  let aborted = false;
  const { s, state, unknown } = screenSetup(signal => new Promise(resolve => signal?.addEventListener("abort", () => { aborted = true; resolve(undefined); })));
  try {
    await unknown();
    await waitFor(() => s.asked.length === 1);
    state.visible = false; // someone answered it in the terminal
    await waitFor(() => aborted);
    await waitFor(() => s.updates.some(update => update.kind === "dialog" && update.dialog === undefined));
    expect(state.pressed).toEqual([]);
  } finally { s.delivery.stop(); }
});


test("startup holds delivery through hooks and reloads, then sends the task before follow-ups", async () => {
  let blocked = true;
  const ref = "startup-task" as MessageRef;
  const f = setup({ deliveryPolicy: () => ({ blocked, firstRef: ref }) });
  try {
    f.send("follow-up");
    await f.post({ kind: "session-started" });
    f.delivery.resume("work", "sibling");
    f.delivery.setPets([f.pet]);
    expect(f.sent).toHaveLength(0);
    f.delivery.send("work", "sibling", { origin: "internal", text: "initial task", ref });
    expect(f.sent).toHaveLength(0);
    blocked = false;
    f.delivery.retry("work", "sibling");
    await waitFor(() => f.sent.length === 2);
    expect(f.sent[0]!.text).toContain("initial task");
    expect(f.sent[1]!.text).toContain("follow-up");
  } finally { f.delivery.stop(); f.store.close(); }
});

test("failed startup keeps follow-ups durable; restored startup task stays first and is not duplicated", async () => {
  const store = new SqliteStore(":memory:");
  const ref = "startup-task" as MessageRef;
  const first = setup({ store, deliveryPolicy: () => ({ blocked: true, firstRef: ref }) });
  first.send("kept follow-up");
  first.delivery.setPets([]); // failed start removes its VM/mailbox
  expect(store.unfinished("work", "sibling")[0]!.status).toBe("received");
  first.delivery.stop();
  let blocked = true;
  const second = setup({ store, deliveryPolicy: () => ({ blocked, firstRef: ref }) });
  second.delivery.send("work", "sibling", { origin: "internal", text: "initial task", ref });
  second.delivery.stop(); // daemon restart after dispatch, before releasing startup
  const third = setup({ store, deliveryPolicy: () => ({ blocked, firstRef: ref }) });
  try {
    third.delivery.send("work", "sibling", { origin: "internal", text: "initial task", ref });
    expect(third.sent).toHaveLength(0);
    expect(store.unfinished("work", "sibling")).toHaveLength(2);
    blocked = false;
    third.delivery.retry("work", "sibling");
    await waitFor(() => third.sent.length === 2);
    expect(third.sent[0]!.text).toContain("initial task");
    expect(third.sent[1]!.text).toContain("kept follow-up");
  } finally { third.delivery.stop(); store.close(); }
});

test("an inbox event withdrawn while its batch waits on the idle probe is not sent, and no other message leaves the queue for it", async () => {
  let release!: (idle: boolean) => void;
  const probe = new Promise<boolean>((resolve) => { release = resolve; });
  const { delivery, sent, store } = setup({ idle: () => probe });
  try {
    delivery.send("work", "sibling", { text: "cve 1", origin: "inbox", ref: "house-inbox:cve:a:sibling" as MessageRef });
    await Bun.sleep(10); // its batch picked, the probe asked
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    expect(delivery.withdraw("work", "sibling", (message) => message.origin === "inbox")).toBe(1);
    release(true);
    await waitFor(() => sent.length === 1);
    await Bun.sleep(30);
    expect(sent.map((one) => one.text).join("\n")).not.toContain("cve 1");
    expect(sent.map((one) => one.text).join("\n")).toContain("owner's");
    expect(store.byRef("work", "house-inbox:cve:a:sibling" as MessageRef)?.status).toBe("rejected");
  } finally { delivery.stop(); }
});

/**
 * An agent that, like the real ones, looks at the session first (`preflight`), then asks `canSubmit` before it types (the
 * submission boundary), types, and asks again before it submits (`beforeEnter`); `typed` and `submitted` record it.
 */
test("withdraw takes inbox events still queued out of the pet's queue, kept as rejected; what was handed out stays", async () => {
  const { delivery, sent, store } = setup();
  await delivery.suspend("work", "sibling");
  for (const [text, ref] of [["owner's", "m1"], ["cve 1", "house-inbox:cve:a:sibling"], ["cve 2", "house-inbox:cve:b:sibling"]] as const)
    delivery.send("work", "sibling", { text, origin: ref.startsWith("house-inbox") ? "inbox" : "cli", ref: ref as MessageRef });
  expect(delivery.withdraw("work", "sibling", (message) => message.origin === "inbox")).toBe(2);
  expect(delivery.withdraw("work", "nobody", () => true)).toBe(0);
  expect(store.byRef("work", "house-inbox:cve:a:sibling" as MessageRef)?.status).toBe("rejected");
  delivery.resume("work", "sibling");
  await waitFor(() => sent.length === 1);
  await Bun.sleep(20);
  expect(sent.map((one) => one.text).join("\n")).toContain("owner's");
  expect(sent.map((one) => one.text).join("\n")).not.toContain("cve");
  delivery.stop();
});

test("an unavailable bot keeps its mailbox, paused: what reaches it is stored, deduplicated and editable, never submitted, and goes once it is placed again", async () => {
  const { delivery, pet, sent, send, edit, statuses } = setup();
  try {
    await delivery.hold("work", "sibling");
    delivery.setPets([], [pet]);
    expect(send("first", "r1")).toMatchObject({ waiting: true, queued: 1 });
    expect(send("first again", "r1")).toMatchObject({ waiting: true, queued: 1 }); // a channel replaying: dropped
    edit("r1", "r1e", "first, edited");
    await Bun.sleep(5);
    expect(sent).toHaveLength(0);
    expect(statuses()).toEqual(["first, edited:received"]);
    // Placed again: its restart resumes it, on the same mailbox.
    delivery.setPets([pet]);
    expect(delivery.isHeld("work", "sibling")).toBe(false);
    delivery.resume("work", "sibling");
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.text).toContain("first, edited");
  } finally { delivery.stop(); }
});

test("a message's ref is its channel's own (D11): another channel's message under it is no repeat, and its edit changes nothing queued from the first", async () => {
  const { delivery, pet, statuses } = setup();
  try {
    await delivery.hold("work", "sibling");
    delivery.setPets([], [pet]);
    const [dm, other] = ["pet:sibling@telegram-private:1", "pet:sibling@slack-private:T1:D1"];
    const say = (text: string, place: string, fields: { ref: string; edits?: string }) =>
      delivery.send("work", "sibling", { text, origin: "chat", place, ref: fields.ref as MessageRef, ...(fields.edits ? { edits: fields.edits as MessageRef } : {}) });
    say("owner's words", dm, { ref: "r1" });
    say("an edit of the DM's, through another channel", other, { ref: "r1.e", edits: "r1" }); // a message of its own
    say("second", dm, { ref: "r2" });
    say("another channel's, same ref", other, { ref: "r2" }); // not a repeat of the DM's
    expect(statuses()).toEqual(["owner's words:received", "an edit of the DM's, through another channel:received", "second:received", "another channel's, same ref:received"]);
    // Through its own channel: a repeat is dropped, an edit changes its message.
    say("second again", dm, { ref: "r2" });
    say("owner's words, edited", dm, { ref: "r1.d", edits: "r1" });
    expect(statuses()).toEqual(["owner's words, edited:received", "an edit of the DM's, through another channel:received", "second:received", "another channel's, same ref:received"]);
  } finally { delivery.stop(); }
});

test("a refused message is a repeat only of one refused through the same channel; a message with no place (a helper's task) of one with none", async () => {
  const { delivery, pet, store } = setup();
  try {
    await delivery.hold("work", "sibling");
    delivery.setPets([], [pet]);
    const [dm, other] = ["pet:sibling@telegram-private:1", "pet:sibling@slack-private:T1:D1"];
    const reject = (place: string) => delivery.reject("work", "sibling", { text: "<household-header>", origin: "chat", ref: "r1" as MessageRef, place });
    expect(reject(dm)).toBe(true);
    expect(reject(other)).toBe(true); // another channel's under the same ref: not a repeat
    expect(reject(dm)).toBe(false); // the same channel's: a repeat, dropped
    expect(store.byRef("work", "r1" as MessageRef, "slack-private:T1:D1")).toMatchObject({ status: "rejected" });
    // A helper's task (`house_send`, no place): a repeat of one with no place only, never of a chat message's ref.
    const task = (text: string) => delivery.send("work", "sibling", { text, origin: "internal", ref: "sideworker-task:helper:1" as MessageRef });
    delivery.send("work", "sibling", { text: "a chat message", origin: "chat", ref: "sideworker-task:helper:1" as MessageRef, place: dm });
    task("do the task");
    task("do the task, again");
    expect(store.unfinished("work", "sibling").map((message) => message.text)).toEqual(["a chat message", "do the task"]);
  } finally { delivery.stop(); }
});

test("a resume meant for a restart never lets an unavailable bot's queue out", async () => {
  const { delivery, pet, sent, send } = setup();
  try {
    await delivery.hold("work", "sibling");
    delivery.setPets([], [pet]);
    send("waits", "r1");
    delivery.resume("work", "sibling");
    await Bun.sleep(5);
    expect(sent).toHaveLength(0);
    expect(delivery.isHeld("work", "sibling")).toBe(true);
  } finally { delivery.stop(); }
});

test("a bot unavailable with no mailbox yet has its messages stored only: edits, withdrawals, then its mailbox takes them up, minus what is no longer for it", async () => {
  const { delivery, pet, sent, store } = setup();
  try {
    delivery.setPets([]);
    delivery.setPets([], [{ house: "work", pet: "sibling" }]);
    expect(delivery.send("work", "sibling", { text: "hello", origin: "chat", ref: "r1" as MessageRef })).toEqual({ activity: "idle", waiting: true });
    delivery.send("work", "sibling", { text: "hello, edited", origin: "chat", ref: "r1e" as MessageRef, edits: "r1" as MessageRef });
    delivery.send("work", "sibling", { text: "event 1", origin: "inbox", ref: "i1" as MessageRef });
    delivery.send("work", "sibling", { text: "event 2", origin: "inbox", ref: "i2" as MessageRef });
    // An inbox left meanwhile: its event is taken out in the store.
    expect(delivery.withdraw("work", "sibling", (message) => message.ref === "i1")).toBe(1);
    const queued = () => store.unfinished("work", "sibling").map((m) => `${m.text}:${m.status}`);
    expect(queued()).toEqual(["hello, edited:received", "event 2:received"]);
    // Placed: what is still for it goes; an inbox event no longer eligible is rejected before anything is dispatched.
    delivery.setPets([pet], [], { eligible: (_house, _pet, message) => message.ref !== "i2" });
    delivery.resume("work", "sibling"); // as its restart does
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.text).toContain("hello, edited");
    expect(sent.some(({ text }) => text.includes("event"))).toBe(false);
    expect(store.byRef("work", "i2" as MessageRef)?.status).toBe("rejected");
  } finally { delivery.stop(); }
});

test("a bot with no mailbox yet: a send is admitted without reading or counting its queue, whatever its depth", () => {
  const { delivery, store } = setup();
  try {
    delivery.setPets([]); // its mailbox from the start gone: none made since
    delivery.setPets([], [{ house: "work", pet: "sibling" }]);
    const reads = [spyOn(store, "unfinished"), spyOn(store, "byRef")];
    for (let i = 1; i <= 50; i++) expect(delivery.send("work", "sibling", { text: `note ${i}`, origin: "internal" })).toEqual({ activity: "idle", waiting: true });
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(store.unfinished("work", "sibling")).toHaveLength(50);
  } finally { delivery.stop(); }
});

test("a held bot coming back has its queued inbox events checked for eligibility before anything goes", async () => {
  const { delivery, pet, sent, store } = setup();
  try {
    await delivery.hold("work", "sibling");
    delivery.setPets([], [pet]);
    delivery.send("work", "sibling", { text: "event 1", origin: "inbox", ref: "i1" as MessageRef });
    delivery.setPets([pet], [], { eligible: () => false });
    delivery.resume("work", "sibling");
    await Bun.sleep(5);
    expect(sent).toHaveLength(0);
    expect(store.byRef("work", "i1" as MessageRef)?.status).toBe("rejected");
  } finally { delivery.stop(); }
});

test("a submission in flight as the bot becomes unavailable settles as ever: sent is delivered (never replayed), stuck fails, refused stays for later", async () => {
  for (const [outcome, status, replayed] of [["sent", "delivered", false], ["stuck", "failed", false], ["refused", "received", true]] as const) {
    let finish!: (result: SendResult) => void;
    const { delivery, pet, sent, send, store } = setup({ sends: [new Promise<SendResult>((done) => { finish = done; })] });
    try {
      send("in flight", "r1");
      await waitFor(() => sent.length === 1);
      const holding = delivery.hold("work", "sibling");
      delivery.setPets([], [pet]);
      finish(outcome === "sent" ? { status: "sent" } : outcome === "stuck" ? { status: "stuck", reason: "uncertain" } : { status: "refused", reason: "busy" });
      await holding;
      expect(store.byRef("work", "r1" as MessageRef)?.status).toBe(status);
      // Its VM stopped: a turn lost with the session, once delivered.
      delivery.stopped("work", "sibling");
      expect(store.byRef("work", "r1" as MessageRef)?.status).toBe(status === "delivered" ? "failed" : status);
      // Placed again and resumed: only a refusal is typed again.
      delivery.setPets([pet]);
      delivery.resume("work", "sibling");
      await Bun.sleep(5);
      expect(sent.length).toBe(replayed ? 2 : 1);
    } finally { delivery.stop(); }
  }
});

test("a hold only stops new submissions, and its rollback restores exactly what was: the turn under way stays, a bot paused for its own reason stays paused", async () => {
  const { delivery, sent, send, store } = setup();
  try {
    send("typed", "r1");
    await waitFor(() => sent.length === 1);
    await delivery.hold("work", "sibling");
    // Nothing of its turn is lost by the hold itself: its VM may run on (a publication that fails rolls it back).
    expect(store.byRef("work", "r1" as MessageRef)?.status).toBe("delivered");
    send("while held", "r2");
    await Bun.sleep(5);
    expect(sent).toHaveLength(1);
    delivery.release("work", "sibling");
    await waitFor(() => sent.length === 2);
    expect(store.byRef("work", "r1" as MessageRef)?.status).toBe("delivered");
    // Paused for its own reason (disabled, not ready yet): a hold and its rollback leave it paused.
    await delivery.suspend("work", "sibling");
    await delivery.hold("work", "sibling");
    delivery.release("work", "sibling");
    send("still paused", "r3");
    await Bun.sleep(5);
    expect([sent.length, delivery.isSuspended("work", "sibling")]).toEqual([2, true]);
  } finally { delivery.stop(); }
});

test("a hold still follows the running session: a turn that ends meanwhile has ended once the hold is rolled back", async () => {
  const { delivery, sent, send, post, updates } = setup();
  try {
    send("first", "r1");
    await waitFor(() => sent.length === 1);
    await post({ kind: "prompt-accepted", text: "first", turn: "t1" });
    expect(delivery.activity("work", "sibling")).toBe("busy");
    await delivery.hold("work", "sibling");
    await post({ kind: "turn-finished", text: "done", turn: "t1" });
    expect(updates.at(-1)?.kind).toBe("turn-finished");
    delivery.release("work", "sibling");
    expect(delivery.activity("work", "sibling")).toBe("idle");
    send("second", "r2");
    await waitFor(() => sent.length === 2);
  } finally { delivery.stop(); }
});

test("a late outcome never rewrites a row its bot's deletion failed: status changes are conditional", async () => {
  let finish!: (result: SendResult) => void;
  const { delivery, sent, send, store } = setup({ sends: [new Promise<SendResult>((done) => { finish = done; })] });
  try {
    send("in flight", "r1");
    await waitFor(() => sent.length === 1);
    // The deletion's records first (its queue fails), its mailbox not forgotten yet: the send comes back then.
    store.forgetBot("work", "sibling");
    finish({ status: "sent" });
    await Bun.sleep(5);
    expect(store.byRef("work", "r1" as MessageRef)?.status).toBe("failed");
  } finally { delivery.stop(); }
});

test("a late outcome settles nothing for an incarnation retired since its mailbox was made", async () => {
  let finish!: (result: SendResult) => void;
  let life: string | undefined = "life-1";
  const { delivery, sent, send, store, updates } = setup({ sends: [new Promise<SendResult>((done) => { finish = done; })], incarnation: () => life });
  try {
    send("in flight", "r1");
    await waitFor(() => sent.length === 1);
    life = "life-2"; // its bot deleted and made again under its name
    finish({ status: "sent" });
    await Bun.sleep(5);
    expect(store.byRef("work", "r1" as MessageRef)?.status).toBe("received");
    expect(updates.some((update) => update.kind === "delivered")).toBe(false);
  } finally { delivery.stop(); }
});

test("a backup's pause: nothing is typed to the bot meanwhile, no fence; its queue goes after; a stop waits for the thaw and is applied then", async () => {
  const { delivery, post, send, sent, interrupts } = setup();
  try {
    await post({ kind: "prompt-accepted", text: "go", turn: "t1" });
    const pause = delivery.pauseForBackup("work", "sibling");
    await pause.settled;
    expect(delivery.fenced("work", "sibling")).toBeUndefined();
    const before = sent.length;
    await post({ kind: "turn-finished", text: "done", turn: "t1" });
    send("while frozen");
    await Bun.sleep(50);
    expect(sent.length).toBe(before); // nothing typed into a frozen VM
    await post({ kind: "prompt-accepted", text: "again", turn: "t2" });
    const told: string[] = [];
    const stopping = delivery.interrupt("work", "sibling", async () => false, (text) => told.push(text));
    await Bun.sleep(30);
    expect(interrupts).toEqual([]); // waits for the thaw
    expect(told).toEqual(["its home is being backed up; it stops when the copy ends (a moment)"]);
    pause.end();
    expect(await stopping).toEqual({ status: "stopped" });
    expect(interrupts).toEqual(["Escape"]);
  } finally {
    delivery.stop();
  }
});

test("a backup's pause waits for what is being typed to settle, bounded: one that does not settle ends the pause and refuses", async () => {
  const gate = Promise.withResolvers<SendResult>();
  const { delivery, send } = setup({ sends: [gate.promise] });
  try {
    send("slow");
    await Bun.sleep(20);
    const pause = delivery.pauseForBackup("work", "sibling", 50);
    await expect(pause.settled).rejects.toThrow("what was being typed to it did not settle in time");
    gate.resolve({ status: "sent" });
  } finally {
    delivery.stop();
  }
});

test("a dialog's answer that comes while the bot is frozen for a backup is pressed once it is resumed, never dropped (M-b)", async () => {
  let visible = true;
  const drawn: ScreenDialog = { question: "Bash command\ndate > now.txt\nDo you want to proceed?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
  const pressed: string[] = [];
  const answer = Promise.withResolvers<DialogAnswer>();
  const s = setup({ visible: async () => visible, answer: () => answer.promise, screenDialog: {
    read: async () => (visible ? drawn : undefined),
    choose: async (_exec, dialog, key) => { pressed.push(key); visible = false; return dialog === drawn ? "taken" : "not-pressed"; },
  } });
  try {
    await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "Claude needs your permission" });
    await waitFor(() => s.asked.length === 1);
    const pause = s.delivery.pauseForBackup("work", "sibling");
    await pause.settled;
    answer.resolve({ kind: "answers", answers: [{ chosen: ["1. Yes"] }] });
    await Bun.sleep(50);
    expect(pressed).toEqual([]); // nothing pressed into a frozen VM
    pause.end();
    await waitFor(() => pressed.length === 1);
    expect(pressed).toEqual(["1"]);
  } finally { s.delivery.stop(); }
});

test("a stop waits for a backup's pause a bounded while: one that does not end says so, nothing pressed", async () => {
  const { delivery, post, interrupts } = setup();
  try {
    (delivery as unknown as { timing: { backupStopWaitMs: number } }).timing.backupStopWaitMs = 30;
    await post({ kind: "prompt-accepted", text: "go", turn: "t1" });
    const pause = delivery.pauseForBackup("work", "sibling");
    expect(await delivery.interrupt("work", "sibling", async () => false)).toEqual({ status: "fenced", reason: "its home is being backed up and is not resumed yet: try the stop again in a moment" });
    expect(interrupts).toEqual([]);
    pause.end();
  } finally {
    delivery.stop();
  }
});

/** A command a backup's freeze refused before it ran (the runtime's answer for a frozen VM). */
const FROZEN = { ok: false, output: "", frozen: true, unrun: true } as const;
const RULE = "─".repeat(40);
/** Claude Code's screen with its input box holding `typed`. */
const claudeScreen = (typed = "") => `${RULE}\n❯\u00a0${typed}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`;

test("Codex: a backup's freeze landing between its status read and its one typing command keeps the message queued, and it is delivered after the freeze", async () => {
  let frozen = false;
  const typed: string[] = [];
  const exec: Exec = async (command, stdin) => {
    if (frozen) return FROZEN;
    const action = command.at(-1);
    if (action === "status") return { ok: true, output: JSON.stringify({ ready: true, busy: false, dialog: false }) };
    if (action === "send") { typed.push(JSON.parse(stdin!).text); return { ok: true, output: JSON.stringify({ sent: true }) }; }
    return { ok: false, output: "" };
  };
  // The freeze lands right after the first status read of the first send.
  let reads = 0;
  const freezing: Exec = async (command, stdin, still, use) => {
    const result = await exec(command, stdin, still, use);
    if (command.at(-1) === "status" && ++reads === 1) frozen = true;
    return result;
  };
  const { delivery, pet, has, send, statuses, updates } = setup({ exec: freezing });
  delivery.setPets([{ ...pet, agent: codexAppServer }]);
  try {
    send("hello");
    await waitFor(() => has("message kept in queue (its VM is paused for a backup; nothing was typed); retrying") === 1);
    expect(statuses()).toEqual(["hello:received"]);
    expect(typed).toEqual([]);
    frozen = false; // thawed
    await waitFor(() => has("message delivered") === 1);
    expect(typed).toEqual([expect.stringContaining("hello")]);
    expect(has("typed but not submitted")).toBe(0);
    expect(updates.filter((update) => update.kind === "failed")).toEqual([]);
  } finally { delivery.stop(); }
});

test("Claude: a freeze before its paste keeps the message queued and delivers it after; one after the paste, before Enter, is stuck: failed and told as ever, never typed again", async () => {
  /** Claude Code in tmux: its box, what was pasted, and the command a freeze lands right before (it refuses from there on). */
  const claude = (freezeAt: "paste-buffer" | "capture after paste") => {
    const state = { box: "", loaded: "", pastes: 0, enters: 0, frozen: false, froze: false };
    const exec: Exec = async (command, stdin) => {
      const words = command.join(" ");
      if (!state.froze && (freezeAt === "paste-buffer" ? words.includes("paste-buffer") && state.pastes === 0 : words.includes("capture-pane") && state.pastes === 1 && state.enters === 0)) state.frozen = state.froze = true;
      if (state.frozen) return FROZEN;
      if (words.includes("display-message")) return { ok: true, output: "0" };
      if (words.includes("capture-pane")) return { ok: true, output: claudeScreen(state.box) };
      if (words.includes("load-buffer")) { state.loaded = stdin ?? ""; return { ok: true, output: "" }; }
      if (words.includes("paste-buffer")) { state.pastes++; state.box = state.loaded.split("\n")[0]!; return { ok: true, output: "" }; }
      if (words.includes("send-keys") && words.endsWith("Enter")) { state.enters++; state.box = ""; return { ok: true, output: "" }; }
      return { ok: true, output: "" };
    };
    return { state, exec };
  };

  const before = claude("paste-buffer");
  const first = setup({ exec: before.exec });
  first.delivery.setPets([{ ...first.pet, agent: claudeCodeTmux }]);
  try {
    first.send("hello");
    await waitFor(() => first.has("its VM is paused for a backup; nothing was typed") === 1);
    expect([first.statuses(), before.state.pastes]).toEqual([["hello:received"], 0]);
    before.state.frozen = false; // thawed
    await waitFor(() => first.has("message delivered") === 1, 5000);
    expect([before.state.pastes, before.state.enters]).toEqual([1, 1]);
    expect(first.updates.filter((update) => update.kind === "failed")).toEqual([]);
  } finally { first.delivery.stop(); }

  const after = claude("capture after paste");
  const second = setup({ exec: after.exec });
  second.delivery.setPets([{ ...second.pet, agent: claudeCodeTmux }]);
  try {
    second.send("hello");
    await waitFor(() => second.has("message typed but not submitted (cannot read the session after the paste; no Enter)") === 1, 5000);
    after.state.frozen = false; // thawed: the text still sits in the box
    await Bun.sleep(500);
    expect([after.state.pastes, after.state.enters]).toEqual([1, 0]);
    expect(second.updates).toContainEqual(expect.objectContaining({ kind: "failed", why: "stuck", messages: [expect.objectContaining({ text: "hello", status: "failed" })] }));
    expect(second.has("message kept in queue")).toBe(0);
  } finally { second.delivery.stop(); }
});

// ---- A bot kept while its harness was not working, then back (p6-design.md §2.10) ------------------------------------

test("a bot kept while its harness is not working: held with why, nothing typed; back, it is looked at first and typed to only once idle with no dialog on screen, once", async () => {
  let visible: boolean | undefined = true, idle = false;
  const looks: string[] = [];
  const { delivery, pet, sent, send, statuses, clock } = setup({
    visible: async () => { looks.push("dialog?"); return visible; },
    idle: async () => { looks.push("idle?"); return idle; },
  });
  try {
    // Kept: held with its reason, its mailbox and queue kept.
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "The bot isn't answering: its harness, Fake, is not working.", runsOn: true }]);
    expect(delivery.fenced("work", "sibling")).toBe("The bot isn't answering: its harness, Fake, is not working.");
    send("while it was kept");
    expect(sent).toEqual([]);
    expect(looks).toEqual([]);
    // Back: looked at before anything is typed. A dialog on screen (or none it can tell): nothing typed, its person asked.
    // (Its VM ran on as it was: never suspended for a restart, so nothing waits to resume it.)
    expect(delivery.isSuspended("work", "sibling")).toBe(false);
    delivery.probeFirst("work", "sibling");
    delivery.setPets([pet]);
    delivery.retry("work", "sibling"); // as a reload does for every bot it places
    await waitFor(() => looks.length >= 1);
    expect(sent).toEqual([]);
    // Looked at again a while later (`watchMs`): one it cannot tell is no proof there is none.
    visible = undefined;
    const seen = looks.length;
    await waitFor(() => { clock.tick(10); return looks.length > seen + 1; });
    expect(sent).toEqual([]);
    // No dialog, but at work: still nothing.
    visible = false;
    await waitFor(() => { clock.tick(10); return looks.filter((look) => look === "idle?").length >= 2; });
    expect(sent).toEqual([]);
    // Idle with no dialog: what waited goes, once.
    idle = true;
    await waitFor(() => { clock.tick(10); return statuses().includes("while it was kept:delivered"); }, 5000);
    expect(sent.map(({ text }) => text.includes("while it was kept"))).toEqual([true]);
    // Looked at once: what comes next goes as ever.
    const before = looks.length;
    send("after");
    await waitFor(() => statuses().includes("after:delivered") || sent.length === 2, 5000);
    expect(looks.slice(before).filter((look) => look === "dialog?")).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("back from being kept, a harness that cannot say it is idle is typed to after its next turn's end, or after a quiet while", async () => {
  for (const how of ["turn end", "quiet"] as const) {
    let looked = 0;
    const { delivery, pet, sent, send, statuses, post, clock } = setup({ visible: async () => { looked++; return false; } });
    const agent: AgentAdapter = { ...pet.agent };
    delete (agent as { isIdle?: unknown }).isIdle;
    const placed = { ...pet, agent };
    try {
      delivery.setPets([], [{ house: "work", pet: "sibling", agent, fence: "kept", runsOn: true }]);
      send("waiting");
      delivery.probeFirst("work", "sibling");
      delivery.setPets([placed]);
      delivery.retry("work", "sibling");
      // Looked at: no dialog, but no word that it is idle yet.
      await waitFor(() => looked >= 1);
      expect(sent).toEqual([]);
      if (how === "turn end") await post({ kind: "turn-finished", text: "done" });
      else clock.tick(60_000);
      await waitFor(() => statuses().includes("waiting:delivered"), 5000);
      expect(sent).toHaveLength(1);
    } finally {
      delivery.stop();
    }
  }
});

test("kept mid-turn (its turn's end lost meanwhile), then a scheduled task: back, it is seen idle, its box taken as stopped, and the task goes; what it had been given fails as its harness stopped, told", async () => {
  let idle = false, asked = 0;
  const { delivery, pet, sent, send, post, statuses, updates, clock } = setup({ idle: async () => { asked++; return idle; } });
  try {
    idle = true;
    send("answer me");
    await waitFor(() => statuses().includes("answer me:delivered"));
    await post({ kind: "prompt-accepted", text: "answer me" });
    idle = false;
    // Its harness fails mid-turn: kept. Its turn's end never comes (its events dropped). A scheduled task falls due.
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "kept", runsOn: true }]);
    delivery.send("work", "sibling", { text: "daily digest", origin: "cron" });
    // Back: looked at, whatever its queue says (a scheduled task waits for an idle box, which this one is not).
    delivery.probeFirst("work", "sibling");
    const before = asked;
    delivery.setPets([pet]);
    delivery.retry("work", "sibling");
    await waitFor(() => asked > before);
    expect(sent).toHaveLength(1);
    idle = true;
    await waitFor(() => { clock.tick(10); return sent.length === 2; }, 5000);
    expect(sent[1]!.text).toContain("daily digest");
    // What it had been given before: failed as interrupted by its harness, told.
    expect(updates.filter((update) => update.kind === "failed")).toEqual([expect.objectContaining({ why: "interrupted", harness: true, messages: [expect.objectContaining({ text: "answer me" })] })]);
  } finally {
    delivery.stop();
  }
});

test("kept with a dialog open: its dialog watch never asks the kept harness; back, once the dialog is gone and it is idle, what waited goes", async () => {
  let visible: boolean | undefined = true;
  let kept = false, asksWhileKept = 0, looks = 0;
  // A kept harness's run is over: asking it throws (as a plugin's ended activation does).
  const { delivery, pet, sent, send, post, statuses, clock } = setup({ visible: async () => { if (kept) { asksWhileKept++; throw new Error("plugin Fake is turned off"); } looks++; return visible; } });
  try {
    await post({ kind: "dialog-opened", dialog: "question", summary: "?" });
    kept = true;
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "kept", runsOn: true }]);
    send("while kept");
    // The dialog watch's own timers (10 ms here, real ones) come round a few times meanwhile.
    await Bun.sleep(80);
    expect(asksWhileKept).toBe(0);
    expect(sent).toEqual([]);
    // Back with the dialog still on screen: nothing typed; then gone: what waited goes.
    kept = false;
    delivery.probeFirst("work", "sibling");
    delivery.setPets([pet]);
    delivery.retry("work", "sibling");
    await waitFor(() => looks >= 1);
    expect(sent).toEqual([]);
    visible = false;
    await waitFor(() => { clock.tick(10); return statuses().includes("while kept:delivered"); }, 5000);
    expect(sent).toHaveLength(1);
  } finally {
    delivery.stop();
  }
});

test("back from being kept, a bot never seen idle is said once after a while, and looked at still", async () => {
  let asked = 0;
  const { delivery, pet, sent, send, updates, has, clock } = setup({ idle: async () => { asked++; return false; } });
  try {
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "kept", runsOn: true }]);
    send("waiting long");
    delivery.probeFirst("work", "sibling");
    delivery.setPets([pet]);
    delivery.retry("work", "sibling");
    await waitFor(() => asked >= 1);
    clock.tick(15 * 60_000);
    await waitFor(() => updates.some((update) => update.kind === "silent"), 2000);
    expect(updates.filter((update) => update.kind === "silent")).toEqual([expect.objectContaining({ harness: "waiting", messages: [expect.objectContaining({ text: "waiting long" })] })]);
    expect(has("has not been seen idle with no dialog on its screen for 15 min")).toBe(1);
    const before = asked;
    clock.tick(60_000);
    await waitFor(() => asked > before);
    expect(updates.filter((update) => update.kind === "silent")).toHaveLength(1);
    expect(sent).toEqual([]);
  } finally {
    delivery.stop();
  }
});

test("back from being kept, an answer it cannot give (unknown) counts as a dialog on screen: nothing typed", async () => {
  let visible: boolean | undefined, looks = 0;
  const { delivery, pet, sent, send, statuses, clock } = setup({ visible: async () => { looks++; return visible; } });
  try {
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "kept", runsOn: true }]);
    send("x");
    delivery.probeFirst("work", "sibling");
    delivery.setPets([pet]);
    delivery.retry("work", "sibling");
    for (let look = 1; look <= 3; look++) { await waitFor(() => looks >= look); clock.tick(10); }
    expect(sent).toEqual([]);
    visible = false;
    // Looked at again (`watchMs` on the fake clock) until it is seen with none.
    await waitFor(() => { clock.tick(10); return statuses().includes("x:delivered"); }, 5000);
  } finally {
    delivery.stop();
  }
});

test("a bot under an ordinary hold (unavailable, a placement rolled back, a paused workspace) is still followed: its screen-only dialog is read and asked, and one closed in its terminal is seen closed; a kept one's harness is asked nothing", async () => {
  for (const kept of [false, true]) {
    let visible = true, reads = 0, looks = 0;
    const drawn: ScreenDialog = { question: "Go on?", options: [{ key: "1", label: "1. Yes" }, { key: "2", label: "2. No" }] };
    const s = setup({ visible: async () => { looks++; return visible; }, screenDialog: {
      read: async () => { reads++; return visible ? drawn : undefined; },
      choose: async () => "not-taken",
    } });
    try {
      if (kept) s.delivery.setPets([], [{ house: "work", pet: "sibling", agent: s.pet.agent, fence: "kept", runsOn: true }]);
      else await s.delivery.hold("work", "sibling");
      await s.post({ kind: "dialog-opened", dialog: "unknown", summary: "on screen" });
      if (!kept) {
        await waitFor(() => reads >= 1);
        await waitFor(() => s.asked.length === 1);
        expect(s.asked[0]).toMatchObject({ kind: "questions", questions: [{ text: "Go on?" }] });
        // Answered in its terminal: its watch sees it gone.
        visible = false;
        await waitFor(() => s.delivery.activity("work", "sibling") !== "dialog", 5000);
      } else {
        // The dialog watch's own timers (10 ms here, real ones) come round a few times.
        await Bun.sleep(80);
        expect({ reads, looks }).toEqual({ reads: 0, looks: 0 });
        expect(s.delivery.activity("work", "sibling")).toBe("dialog");
      }
    } finally { s.delivery.stop(); }
  }
});

test("kept mid-turn on a scheduled task only, then another falls due: its run is failed, not replayed; seen idle, its box is idle again and the next task goes", async () => {
  let asked = 0;
  const { delivery, pet, sent, post, store, updates, clock } = setup({ idle: async () => { asked++; return true; } });
  try {
    delivery.send("work", "sibling", { text: "morning task", origin: "cron" });
    await waitFor(() => sent.length === 1);
    await post({ kind: "prompt-accepted", text: sent[0]!.text, turn: "cron-1" });
    expect(delivery.activity("work", "sibling")).toBe("busy");
    // Its harness fails mid-task: kept; the task's end is lost. Another task falls due.
    delivery.setPets([], [{ house: "work", pet: "sibling", agent: pet.agent, fence: "kept", runsOn: true }]);
    delivery.send("work", "sibling", { text: "evening task", origin: "cron" });
    delivery.probeFirst("work", "sibling");
    // The run under way is failed at once, never run again; its owner is told (the turn lost).
    expect(store.unfinished("work", "sibling").map((m) => `${m.text}:${m.status}`)).toEqual(["evening task:received"]);
    expect(updates.filter((update) => update.kind === "turn-lost")).toEqual([expect.objectContaining({ why: "failed", turn: "cron-1" })]);
    const before = asked;
    delivery.setPets([pet]);
    delivery.retry("work", "sibling");
    // Seen idle with no dialog: the box idle again (only that lets a scheduled task through), and the next task goes.
    await waitFor(() => { clock.tick(10); return sent.length === 2; }, 5000);
    expect(asked).toBeGreaterThan(before);
    expect(sent[1]!.text).toContain("evening task");
  } finally {
    delivery.stop();
  }
});

/*
 * The hold mask (p5-design.md §3.4, N1): an origin whose plugin is off or failed is held. Its messages stay queued and
 * stored as they are; each mailbox passes over them, and release lets them go once, inbox events as one digest.
 */

/** A scheduled task of `pet` fired now, its body `body` (stored with its run, as the scheduler does). */
function firedTask(store: SqliteStore, pet = "sibling", body = "SCHEDULED_BODY"): Message {
  const now = Date.now();
  const job = cronsOf(store).create("work", pet, { name: `task of ${pet}`, body, at: new Date(now + 1).toISOString().slice(0, -1) }, now);
  return cronsOf(store).fire(job, now + 1)!;
}

/** The pet takes what it was sent last and finishes its turn. */
async function answer(s: ReturnType<typeof setup>): Promise<void> {
  await s.post({ kind: "prompt-accepted", text: s.sent.at(-1)!.text });
  await s.post({ kind: "turn-finished", text: "done" });
}

test("a chat message queued behind a held scheduled task goes within one turn; released, the task goes exactly once", async () => {
  const s = setup();
  try {
    s.delivery.holdOrigin("cron");
    s.delivery.acceptScheduled("work", "sibling", firedTask(s.store));
    s.send("owner's");
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("owner's");
    expect(s.has("2 waiting, 1 held")).toBe(1);
    await answer(s);
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(1);
    expect(s.statuses().filter((each) => each.includes("SCHEDULED_BODY")).map((each) => each.split(":").at(-1))).toEqual(["received"]);
    s.delivery.releaseOrigin("cron");
    await waitFor(() => s.sent.length === 2);
    expect(s.sent[1]!.text).toContain("SCHEDULED_BODY");
    s.delivery.releaseOrigin("cron"); // released already: nothing more
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(2);
  } finally { s.delivery.stop(); }
});

test("a mailbox holding only held messages never retries: no idle probe, and a stop schedules no flush for them", async () => {
  let probes = 0;
  const s = setup({ idle: async () => { probes++; return false; } });
  try {
    s.delivery.holdOrigin("cron");
    s.delivery.acceptScheduled("work", "sibling", firedTask(s.store));
    await Bun.sleep(100);
    expect([probes, s.sent.length]).toEqual([0, 0]);
    // Busy, then stopped by its person: what waits is all held, so no flush is scheduled for it.
    await s.post({ kind: "prompt-accepted", text: "its own work" });
    const flush = spyOn(s.delivery as unknown as { flush: (house: string, pet: string) => Promise<void> }, "flush");
    expect((await s.delivery.interrupt("work", "sibling", async () => false)).status).toBe("stopped");
    await Bun.sleep(50);
    expect(flush).not.toHaveBeenCalled();
    expect([probes, s.sent.length]).toEqual([0, 0]);
  } finally { s.delivery.stop(); }
});

test("an owner's withdrawal of held inbox events rejects them; nothing of them reaches the bot at release", async () => {
  const s = setup();
  try {
    s.delivery.holdOrigin("inbox");
    for (let n = 1; n <= 3; n++) s.delivery.send("work", "sibling", inboxEvent(n));
    s.clock.tick(1200);
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(0);
    expect(s.delivery.withdraw("work", "sibling", (message) => message.origin === "inbox")).toBe(3);
    expect([1, 2, 3].map((n) => s.store.byRef("work", `inbox-${n}` as MessageRef, "c1")?.status)).toEqual(["rejected", "rejected", "rejected"]);
    s.delivery.releaseOrigin("inbox");
    s.clock.tick(1200);
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(0);
  } finally { s.delivery.stop(); }
});

test("an inbox event a VM restart puts back while inbox is held waits, masked, until release; then it goes once, as catch-up", async () => {
  const s = setup();
  try {
    s.delivery.send("work", "sibling", inboxEvent(1));
    s.clock.tick(1200);
    await waitFor(() => s.sent.length === 1);
    s.delivery.holdOrigin("inbox");
    await s.delivery.suspend("work", "sibling"); // recoverInbox: back in the queue, received
    s.delivery.resume("work", "sibling");
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(1);
    expect(s.store.byRef("work", "inbox-1" as MessageRef, "c1")?.status).toBe("received");
    s.send("owner's");
    await waitFor(() => s.sent.length === 2);
    expect(s.sent[1]!.text).toContain("owner's");
    await answer(s);
    s.delivery.releaseOrigin("inbox");
    await waitFor(() => s.sent.length === 3);
    expect(s.sent[2]!.text).toContain("inbox_catchup");
    expect(s.sent[2]!.text).not.toContain("FULL_EXTERNAL_BODY_1");
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(3);
  } finally { s.delivery.stop(); }
});

test("messages restored at a mailbox's start are masked from its first moment; each held origin goes once at its release", async () => {
  const store = new SqliteStore(":memory:");
  const first = setup({ store });
  await first.delivery.suspend("work", "sibling");
  first.delivery.send("work", "sibling", inboxEvent(1));
  first.delivery.acceptScheduled("work", "sibling", firedTask(store));
  first.delivery.stop();
  const second = setup({ store, beforePets: (delivery) => { delivery.holdOrigin("inbox"); delivery.holdOrigin("cron"); } });
  try {
    await Bun.sleep(50);
    expect(second.sent).toHaveLength(0);
    expect(second.has("2 queued message(s) from before the restart (2 held)")).toBe(1);
    second.send("owner's");
    await waitFor(() => second.sent.length === 1);
    expect(second.sent[0]!.text).toContain("owner's");
    await answer(second);
    second.delivery.releaseOrigin("cron");
    await waitFor(() => second.sent.length === 2);
    expect(second.sent[1]!.text).toContain("SCHEDULED_BODY");
    await answer(second);
    second.delivery.releaseOrigin("inbox");
    await waitFor(() => second.sent.length === 3);
    expect(second.sent[2]!.text).toContain("inbox_catchup");
    await Bun.sleep(30);
    expect(second.sent).toHaveLength(3);
  } finally { second.delivery.stop(); store.close(); }
});

test("an origin released before any mailbox exists (the start) leaves the mailboxes made later unmasked", async () => {
  const store = new SqliteStore(":memory:");
  const first = setup({ store });
  await first.delivery.suspend("work", "sibling");
  first.delivery.acceptScheduled("work", "sibling", firedTask(store));
  first.delivery.stop();
  const second = setup({ store, beforePets: (delivery) => { delivery.holdOrigin("cron"); delivery.releaseOrigin("cron"); } });
  try {
    await waitFor(() => second.sent.length === 1);
    expect(second.sent[0]!.text).toContain("SCHEDULED_BODY");
    await Bun.sleep(30);
    expect(second.sent).toHaveLength(1);
  } finally { second.delivery.stop(); store.close(); }
});

test("a bot a reload adds while an origin is held takes the hold with its mailbox; release lets its messages go", async () => {
  const s = setup();
  try {
    s.delivery.holdOrigin("cron");
    firedTask(s.store, "other", "OTHER_TASK"); // stored before its mailbox exists
    s.delivery.setPets([s.pet, { ...s.pet, pet: "other" }]);
    await Bun.sleep(50);
    expect(s.sent).toHaveLength(0);
    s.delivery.send("work", "other", { text: "owner's", origin: "cli" });
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("owner's");
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(1);
    s.delivery.releaseOrigin("cron");
    await waitFor(() => s.sent.length === 2);
    expect(s.sent[1]!.text).toContain("OTHER_TASK");
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(2);
  } finally { s.delivery.stop(); }
});

test("50 inbox events held, then released, go as one digest turn", async () => {
  const s = setup();
  try {
    s.delivery.holdOrigin("inbox");
    for (let n = 0; n < 50; n++) s.delivery.send("work", "sibling", inboxEvent(n));
    s.clock.tick(1200);
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(0);
    expect(s.store.unfinished("work", "sibling").filter((m) => m.status === "received")).toHaveLength(50);
    s.delivery.releaseOrigin("inbox");
    await waitFor(() => s.sent.length === 1);
    expect(s.sent[0]!.text).toContain("inbox_catchup");
    expect(s.sent[0]!.text).toContain('"count":50');
    s.clock.tick(1200);
    await Bun.sleep(30);
    expect(s.sent).toHaveLength(1);
    expect(s.store.unfinished("work", "sibling").every((m) => m.status === "delivered")).toBe(true);
  } finally { s.delivery.stop(); }
});

test("an inbox event masked while its flush waits on the idle probe is not handed out; what waits behind it goes", async () => {
  let release!: (idle: boolean) => void;
  const probe = new Promise<boolean>((resolve) => { release = resolve; });
  const s = setup({ idle: () => probe });
  try {
    s.delivery.send("work", "sibling", { text: "cve 1", origin: "inbox", ref: "house-inbox:cve:a:sibling" as MessageRef });
    await Bun.sleep(10); // picked, the probe asked
    s.delivery.holdOrigin("inbox");
    s.send("owner's");
    release(true);
    await waitFor(() => s.sent.length === 1);
    await Bun.sleep(30);
    expect(s.sent.map((one) => one.text).join("\n")).not.toContain("cve 1");
    expect(s.sent[0]!.text).toContain("owner's");
    expect(s.store.byRef("work", "house-inbox:cve:a:sibling" as MessageRef)?.status).toBe("received");
  } finally { s.delivery.stop(); }
});

test("a scheduled turn waits until what a bot had been given before a restart is settled: told interrupted, or followed as its surviving session's (P5.4 review M3)", () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "chair", { text: "given", origin: "cron" }, "delivered");
  store.add("work", "desk", { text: "given too", origin: "cron" }, "delivered");
  const { delivery, pet } = setup({ store });
  try {
    expect(delivery.recoverySettled("work", "chair")).toBe(false); // no mailbox yet
    delivery.setPets([pet, { ...pet, pet: "chair" }, { ...pet, pet: "desk" }], [], { flush: false });
    expect([delivery.recoverySettled("work", "chair"), delivery.recoverySettled("work", "desk"), delivery.recoverySettled("work", pet.pet)]).toEqual([false, false, true]);
    // chair's VM restarted (its turn lost: failed), desk's ran on (followed): both settled.
    delivery.tellInterrupted([{ house: "work", pet: "desk" }]);
    expect([delivery.recoverySettled("work", "chair"), delivery.recoverySettled("work", "desk")]).toEqual([true, true]);
  } finally {
    delivery.stop();
  }
});

/** The daemon's: an inbox event of an incarnation of its inbox no longer live is never given. */
const goneIn = (store: SqliteStore) => (house: string, message: Message) => queuedInboxGone({ origin: message.origin, ref: message.ref, inboxGeneration: store.messageInboxGeneration(message.id) }, (inbox) => store.inboxGeneration(house, inbox));
/** As the daemon wires it: a generation ended, its events (and those with none) leave the bots' queues. */
const withdrawnIn = (store: SqliteStore, delivery: Delivery) => (house: string, name: string, ended: number | undefined) => {
  delivery.withdrawAll(house, (message) => {
    if (message.origin !== "inbox" || message.ref?.startsWith(`house-inbox:${name}:`) !== true) return false;
    const generation = store.messageInboxGeneration(message.id);
    return generation === undefined || generation === ended;
  });
};

test("an inbox event whose inbox was made again since it was queued is not given at its turn, and is kept withdrawn (GPT round 8)", async () => {
  const store = new SqliteStore(":memory:");
  const { delivery, sent } = setup({ store, generationGone: goneIn(store) });
  try {
    const generation = store.ensureInboxGeneration("work", "feed");
    await delivery.suspend("work", "sibling");
    delivery.send("work", "sibling", { text: "old feed's", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    // Made again in the store alone (the mailbox not told): its turn finds its generation gone.
    store.newInboxGeneration("work", "feed");
    delivery.resume("work", "sibling");
    await waitFor(() => sent.length === 1);
    await Bun.sleep(30);
    expect(sent.map((one) => one.text).join("\n")).not.toContain("old feed's");
    expect(store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status).toBe("rejected");
  } finally { delivery.stop(); }
});

test("an inbox's retirement leaves its queued events to the mailboxes: none of its generation is given after a restart, kept rejected as it is taken up (GPT round 8, round 10)", async () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const first = setup({ store, generationGone: goneIn(store) });
  const generation = store.ensureInboxGeneration("work", "feed");
  await first.delivery.suspend("work", "sibling");
  first.delivery.send("work", "sibling", { text: "of its generation", origin: "inbox", ref: "house-inbox:feed:b:sibling" as MessageRef, inboxGeneration: generation });
  first.delivery.send("work", "sibling", { text: "another inbox's", origin: "inbox", ref: "house-inbox:other:c:sibling" as MessageRef });
  first.delivery.stop();
  // Retired with no mailbox told (Household stopped): its row as it was, its generation gone for good.
  expect(store.retireInbox("work", "feed", Number.MAX_SAFE_INTEGER)).toBe(generation);
  expect(store.byRef("work", "house-inbox:feed:b:sibling" as MessageRef)?.status).toBe("received");
  const again = setup({ store, generationGone: goneIn(store) });
  try {
    await waitFor(() => again.sent.length === 1);
    await Bun.sleep(30);
    expect(again.sent.map((one) => one.text).join("\n")).not.toContain("of its generation");
    expect(again.sent[0]!.text).toContain("another inbox's");
    expect(store.byRef("work", "house-inbox:feed:b:sibling" as MessageRef)?.status).toBe("rejected");
  } finally { again.delivery.stop(); store.close(); }
});

test("a suspended bot's queued event of a removed inbox is not given once the id is made again with another feed and the same subscriber: withdrawn (GPT round 8)", async () => {
  const { houseInboxSchema } = await import("../../src/core/house-inboxes");
  const store = new SqliteStore(":memory:");
  const { delivery, sent } = setup({ store, generationGone: goneIn(store) });
  const service = inboxesFor(store, {
    post: async () => {},
    pet: (house, inbox, pet, item, _at, generation) => { delivery.send(house, pet, { text: `${inbox.title}: ${item.title}`, origin: "inbox", ref: `house-inbox:${inbox.name}:${item.id}:${pet}` as MessageRef, ...(generation === undefined ? {} : { inboxGeneration: generation }) }); },
  }, async () => ({ items: [{ id: "1", title: "old news", text: "x" }], cursor: "1" }), () => 1_000_000, undefined, new Uint8Array(), undefined, undefined, {
    // As the daemon wires it: a generation ended, its events leave the bots' mailboxes (and those from before generations).
    withdrawn: withdrawnIn(store, delivery),
  });
  const workspace = (inbox: ReturnType<typeof houseInboxSchema.parse>) => [{ name: "work", network: { kind: "allowlist" as const, allow: [] }, pets: [{ name: "sibling" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [inbox] }];
  try {
    const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["sibling"], initial: "latest", source: { kind: "rss", url: "https://feeds.example.com/rss" } });
    await delivery.suspend("work", "sibling");
    void service.applied(workspace(feed), workspace(feed), service.readPoint());
    await service.run("work", "feed");
    const queued = store.unfinished("work", "sibling").filter((message) => message.origin === "inbox");
    expect(queued.map((message) => store.messageInboxGeneration(message.id))).toEqual([store.inboxGeneration("work", "feed")]);
    // And one queued before generations were kept, of the same id.
    delivery.send("work", "sibling", { text: "from before", origin: "inbox", ref: "house-inbox:feed:0:sibling" as MessageRef });
    // Removed, then made again with another feed and the same subscriber; both reloads read the new one.
    service.removed("work", "feed");
    service.created("work", "feed");
    const replacement = houseInboxSchema.parse({ ...feed, source: { kind: "rss", url: "https://other.example.com/rss" } });
    void service.applied(workspace(replacement), workspace(replacement), service.readPoint());
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    delivery.resume("work", "sibling");
    await waitFor(() => sent.length === 1);
    await Bun.sleep(30);
    expect(sent.map((one) => one.text).join("\n")).not.toMatch(/old news|from before/);
    expect(store.byRef("work", "house-inbox:feed:0:sibling" as MessageRef)?.status).toBe("rejected");
    expect(store.byRef("work", queued[0]!.ref!)?.status).toBe("rejected");
  } finally { delivery.stop(); await service.stop(); }
});

test("Codex: an inbox retired and made again while its event is inside the send finishes that send, before input or after: kept delivered, and later messages flow (GPT round 9, round 10)", async () => {
  for (const when of ["before input", "after input"] as const) {
    const store = new SqliteStore(":memory:");
    const typed: string[] = [];
    let statuses = 0;
    let hold!: () => void;
    const held = new Promise<void>((resolve) => { hold = resolve; });
    let reached!: () => void;
    const inside = new Promise<void>((resolve) => { reached = resolve; });
    const exec: Exec = async (command, stdin) => {
      const action = command.at(-1);
      // The status read inside `send` (the first is the idle probe's): held there, or at the input itself.
      if (action === "status" && ++statuses === 2 && when === "before input") { reached(); await held; }
      if (action === "status") return { ok: true, output: JSON.stringify({ ready: true, busy: false, dialog: false }) };
      if (action === "send") {
        typed.push(JSON.parse(stdin!).text);
        if (when === "after input" && typed.length === 1) { reached(); await held; }
        return { ok: true, output: JSON.stringify({ sent: true }) };
      }
      return { ok: false, output: "" };
    };
    const { delivery, pet, post } = setup({ store, exec, generationGone: goneIn(store) });
    delivery.setPets([{ ...pet, agent: codexAppServer }]);
    try {
      const generation = store.ensureInboxGeneration("work", "feed");
      delivery.send("work", "sibling", { text: "old feed's", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
      await inside;
      // Removed and made again (another feed) while it is inside the send: handed to the harness, it finishes.
      store.retireInbox("work", "feed", Number.MAX_SAFE_INTEGER);
      store.newInboxGeneration("work", "feed");
      hold();
      await waitFor(() => store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status === "delivered");
      expect([when, typed.length]).toEqual([when, 1]);
      // Its turn ends; what comes after goes.
      await post({ kind: "turn-finished", text: "done" });
      delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
      await waitFor(() => typed.some((text) => text.includes("owner's")));
    } finally { delivery.stop(); }
  }
});

test("Claude Code: an inbox retired and made again after its event was pasted finishes that send: Enter pressed, kept delivered, and the mailbox goes on (round 10)", async () => {
  const store = new SqliteStore(":memory:");
  const state = { box: "", loaded: "", pastes: 0, enters: 0 };
  let retire!: () => void;
  const exec: Exec = async (command, stdin) => {
    const words = command.join(" ");
    if (words.includes("display-message")) return { ok: true, output: "0" };
    if (words.includes("capture-pane")) return { ok: true, output: claudeScreen(state.box) };
    if (words.includes("load-buffer")) { state.loaded = stdin ?? ""; return { ok: true, output: "" }; }
    if (words.includes("paste-buffer")) { state.pastes++; state.box = state.loaded.split("\n")[0]!; if (state.pastes === 1) retire(); return { ok: true, output: "" }; }
    if (words.includes("send-keys") && words.endsWith("Enter")) { state.enters++; state.box = ""; return { ok: true, output: "" }; }
    return { ok: true, output: "" };
  };
  const { delivery, pet, post, statuses } = setup({ store, exec, generationGone: goneIn(store) });
  delivery.setPets([{ ...pet, agent: claudeCodeTmux }]);
  try {
    const generation = store.ensureInboxGeneration("work", "feed");
    // Removed and made again right after the paste, before Enter.
    retire = () => { store.retireInbox("work", "feed", Number.MAX_SAFE_INTEGER); store.newInboxGeneration("work", "feed"); };
    delivery.send("work", "sibling", { text: "old feed's", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
    await waitFor(() => store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status === "delivered", 5000);
    expect([state.pastes, state.enters]).toEqual([1, 1]);
    await post({ kind: "turn-finished", text: "done" });
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    await waitFor(() => state.enters === 2, 5000);
    expect(statuses()).not.toContain("owner's:received");
  } finally { delivery.stop(); }
});

test("a refused send of an inbox event withdrawn for good meanwhile is not queued again: the store's word holds for its copy (GPT round 9)", async () => {
  const store = new SqliteStore(":memory:");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { delivery, sent } = setup({ store, generationGone: goneIn(store), sends: [held.then(() => ({ status: "refused", reason: "not ready" }) as SendResult)] });
  try {
    const generation = store.ensureInboxGeneration("work", "feed");
    delivery.send("work", "sibling", { text: "withdrawn meanwhile", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
    await waitFor(() => sent.length === 1);
    // Withdrawn in the store while the send was out (its mailbox copy not told), then the send is refused.
    const row = store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)!;
    expect(store.setStatus(row.id, "rejected", "received")).toBe(true);
    release();
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    await waitFor(() => sent.length === 2);
    await Bun.sleep(50);
    expect(sent.slice(1).map((one) => one.text).join("\n")).not.toContain("withdrawn meanwhile");
    expect(store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status).toBe("rejected");
  } finally { delivery.stop(); }
});

test("an inbox event given and not answered, of a generation retired since, is not given again after its VM restarts or a fresh start (GPT round 9)", async () => {
  for (const how of ["VM restart", "fresh start"] as const) {
    const path = join(tempDir(), "household.db");
    const store = new SqliteStore(path);
    const one = setup({ store, generationGone: goneIn(store) });
    const generation = store.ensureInboxGeneration("work", "feed");
    one.delivery.send("work", "sibling", { text: "given once", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
    await waitFor(() => one.sent.length === 1);
    expect(store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status).toBe("delivered");
    // Removed and made again while it waits for its answer.
    store.retireInbox("work", "feed", Number.MAX_SAFE_INTEGER);
    store.newInboxGeneration("work", "feed");
    let again = one;
    if (how === "VM restart") one.delivery.restarted("work", "sibling");
    else { one.delivery.stop(); again = setup({ store, generationGone: goneIn(store) }); }
    try {
      again.delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
      await waitFor(() => again.sent.some((each) => each.text.includes("owner's")));
      await Bun.sleep(50);
      expect([how, again.sent.filter((each) => each.text.includes("given once")).length]).toEqual([how, how === "VM restart" ? 1 : 0]);
      expect(store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status).toBe("rejected");
    } finally { again.delivery.stop(); store.close(); }
  }
});

test("the same id, feed, channel and subscriber made again while the bot is stopped: the new generation's item is posted and given, never taken for the removed one's (GPT round 9)", async () => {
  const { houseInboxSchema } = await import("../../src/core/house-inboxes");
  const store = new SqliteStore(":memory:");
  const { delivery, sent } = setup({ store, generationGone: goneIn(store) });
  const posts = new Set<string>();
  const service = inboxesFor(store, {
    // As the channel does: a ref already posted is a repeat.
    post: async (_house, inbox, item) => { posts.add(`house-inbox:${inbox.name}:${item.id}`); },
    pet: (house, inbox, pet, item, _at, generation) => { delivery.send(house, pet, { text: `${inbox.title}: ${item.title}`, origin: "inbox", ref: `house-inbox:${inbox.name}:${item.id}:${pet}` as MessageRef, ...(generation === undefined ? {} : { inboxGeneration: generation }) }); },
  }, async () => ({ items: [{ id: "1", title: "the news", text: "x" }], cursor: "1" }), () => 1_000_000, undefined, new Uint8Array(), undefined, undefined, {
    withdrawn: withdrawnIn(store, delivery),
  });
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["sibling"], initial: "latest", source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const workspace = [{ name: "work", network: { kind: "allowlist" as const, allow: [] }, pets: [{ name: "sibling" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [feed] }];
  try {
    await delivery.suspend("work", "sibling");
    void service.applied(workspace, workspace, service.readPoint());
    await service.run("work", "feed");
    expect(posts.size).toBe(1);
    service.removed("work", "feed");
    service.created("work", "feed");
    void service.applied(workspace, workspace, service.readPoint());
    await service.run("work", "feed");
    // Its own post and its own queued event, apart from the removed one's (rejected).
    expect(posts.size).toBe(2);
    expect(store.unfinished("work", "sibling").filter((message) => message.status === "received").map((message) => store.messageInboxGeneration(message.id))).toEqual([store.inboxGeneration("work", "feed")]);
    delivery.resume("work", "sibling");
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.text).toContain("the news");
  } finally { delivery.stop(); await service.stop(); }
});

test("an inbox event queued before generations were kept is not given once its inbox has one it never took (made again through Household), its mailbox copy untold (GPT round 9)", async () => {
  const store = new SqliteStore(":memory:");
  const { delivery, sent } = setup({ store, generationGone: goneIn(store) });
  try {
    await delivery.suspend("work", "sibling");
    delivery.send("work", "sibling", { text: "from before", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef });
    delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
    // Made through Household: a generation it never took (its row withdrawn in the store; the mailbox not told).
    store.newInboxGeneration("work", "feed");
    delivery.resume("work", "sibling");
    await waitFor(() => sent.length === 1);
    await Bun.sleep(30);
    expect(sent.map((one) => one.text).join("\n")).not.toContain("from before");
  } finally { delivery.stop(); }
});

test("an inbox event in flight when its inbox is paused or its bot unsubscribed: refused, it is not retried; given, it is not given again after its VM restarts (round 10)", async () => {
  for (const how of ["refused", "VM restart"] as const) {
    const store = new SqliteStore(":memory:");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sends = how === "refused" ? [held.then(() => ({ status: "refused", reason: "not ready" }) as SendResult)] : [held.then(() => ({ status: "sent" }) as SendResult)];
    // Where it stands the moment it is back (the refusal settled, the VM restarted): withdrawn there and then, not later.
    let back: string | undefined;
    const { delivery, pet, sent } = setup({ store, generationGone: goneIn(store), sends, refused: () => { back = store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status; } });
    try {
      const generation = store.ensureInboxGeneration("work", "feed");
      delivery.send("work", "sibling", { text: "paused meanwhile", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef, inboxGeneration: generation });
      await waitFor(() => sent.length === 1);
      // The reload that pauses it (or takes the bot off it): no longer for the bot, by the config it was placed by.
      delivery.setPets([pet], [], { eligible: (_house, _pet, message) => !message.ref?.startsWith("house-inbox:feed:") });
      release();
      if (how === "VM restart") {
        await waitFor(() => store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status === "delivered");
        delivery.restarted("work", "sibling");
        back = store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status;
      } else await waitFor(() => back !== undefined);
      expect([how, back]).toEqual([how, "rejected"]);
      delivery.send("work", "sibling", { text: "owner's", origin: "cli" });
      await waitFor(() => sent.some((one) => one.text.includes("owner's")));
      await Bun.sleep(50);
      expect([how, sent.filter((one) => one.text.includes("paused meanwhile")).length]).toEqual([how, 1]);
      expect(store.byRef("work", "house-inbox:feed:a:sibling" as MessageRef)?.status).toBe("rejected");
    } finally { delivery.stop(); }
  }
});

test("an inbox event with no generation (queued before generations were kept, or by v0.24 after a downgrade) is judged by the old rules alone: given while its inbox goes on, even with a live generation (round 12)", async () => {
  const store = new SqliteStore(":memory:");
  const { delivery, sent } = setup({ store, generationGone: goneIn(store) });
  try {
    store.ensureInboxGeneration("work", "feed");
    delivery.send("work", "sibling", { text: "from before", origin: "inbox", ref: "house-inbox:feed:a:sibling" as MessageRef });
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.text).toContain("from before");
  } finally { delivery.stop(); }
});

test("a scout run's send gate (amendment 13): whatever is sent while it starts waits, its task goes first exactly once, then the rest in order; bounded; dropped when it ends", async () => {
  const { delivery, sent, send, lines, store } = setup();
  try {
    delivery.gateSend("work", "sibling");
    expect(delivery.gated("work", "sibling")).toBe(true);
    expect(send("from the owner, early")).toEqual({ activity: "idle", waiting: true });
    send("from the bot, passed");
    expect(store.unfinished("work", "sibling")).toEqual([]); // kept here, never queued meanwhile
    expect(sent).toEqual([]);
    delivery.openSend("work", "sibling", { origin: "internal", text: "the task" });
    expect(delivery.gated("work", "sibling")).toBe(false);
    await waitFor(() => sent.length >= 1);
    await waitFor(() => sent.map(({ text }) => text).join("\n").includes("from the bot, passed"), 5000);
    const all = sent.map(({ text }) => text).join("\n");
    expect(all.indexOf("the task")).toBeLessThan(all.indexOf("from the owner, early"));
    expect(all.indexOf("from the owner, early")).toBeLessThan(all.indexOf("from the bot, passed"));
    expect(all.split("the task").length - 1).toBe(1); // exactly once
    // Opened again: nothing more (it is open).
    delivery.openSend("work", "sibling", { origin: "internal", text: "the task" });
    await Bun.sleep(30);
    expect(sent.map(({ text }) => text).join("\n").split("the task").length - 1).toBe(1);
    // Bounded: past GATE_MAX kept, the newest is dropped and said in the log.
    delivery.gateSend("work", "sibling");
    for (let n = 0; n < 32; n++) expect(send(`kept ${n}`).waiting).toBe(true);
    expect(send("one too many")).toEqual({ activity: "idle", dropped: true });
    expect(lines.some((line) => line.includes("a message sent while it starts was dropped: 32 wait for it already"))).toBe(true);
    // A run that ends without its task: what was kept goes, never queued or delivered.
    const before = sent.length;
    delivery.dropSend("work", "sibling");
    expect(delivery.gated("work", "sibling")).toBe(false);
    expect(lines.some((line) => line.includes("32 messages sent while it started not delivered: it ended"))).toBe(true);
    await Bun.sleep(30);
    expect(sent.length).toBe(before);
    expect(store.unfinished("work", "sibling").some((m) => m.text.startsWith("kept "))).toBe(false);
  } finally {
    delivery.stop();
  }
});

test("a message repeated while a scout run starts (a channel replaying it, a retry) is kept once, and reaches it once after its task", async () => {
  const { delivery, sent, send } = setup();
  try {
    delivery.gateSend("work", "sibling");
    send("from the owner", "r1");
    expect(send("from the owner", "r1")).toEqual({ activity: "idle", waiting: true }); // the repeat
    // Repeats take no room of the bound: after many of them, another message is still kept.
    for (let n = 0; n < 40; n++) send("from the owner", "r1");
    expect(send("one more", "r2")).toEqual({ activity: "idle", waiting: true });
    delivery.openSend("work", "sibling", { origin: "internal", text: "the task" });
    await waitFor(() => sent.map(({ text }) => text).join("\n").includes("from the owner"), 5000);
    // And one arriving again after it opened: the store knows its ref now.
    send("from the owner", "r1");
    await Bun.sleep(50);
    expect(sent.map(({ text }) => text).join("\n").split("from the owner").length - 1).toBe(1);
  } finally {
    delivery.stop();
  }
});
