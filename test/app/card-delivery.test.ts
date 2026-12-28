// Issue #165: a change waited with no card in the owner's chat and nothing said so. A card's delivery is tracked apart
// from its decision: a post that fails, or is not confirmed in time, shows on the record (the admin, `house approvals`),
// in the bot's status and in `house status`; its card is posted again (by itself, then when asked), and whatever card
// or page decides it, it runs at most once.
import { expect, test } from "bun:test";
import { approvalCards } from "../../src/app/approval-cards";
import { approvalRoutes, type ApprovalsView } from "../../src/app/approval-routes";
import { ApprovalService, BOT_RESEND_MS, CARD_CONFIRM_MS, CARD_RESEND_GAP_MS } from "../../src/app/approvals";
import type { OwnerCard, PostedCard } from "../../src/app/chat";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { cardDeliveryWords, type ApprovalView } from "../../src/core/approval-records";
import { clockSeconds } from "../../src/core/approvals";
import type { PostRef } from "../../src/core/channel";
import { slackApprovalPreview } from "../../src/plugins/slack-connector/operations.ts";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { approvalLine, approvalText } from "../../src/cli/approvals";
import { approvalLines } from "../../src/cli/status";
import { waitFor } from "../helpers";

const caller = { house: "home", pet: "alice" };
const NOW = Date.parse("2026-12-28T10:00:00Z");
const UNREACHABLE = "sendMessage: unreachable (ECONNRESET)";

/** What a post of the card does, try after try: fails, hangs (never reports a posted reference), or posts. */
type Step = "fail" | "hang" | "post";
type Card = OwnerCard<"pending" | "approved" | "denied" | "closed">;

/**
 * A chat whose card posts go as `steps` say, and an owner who presses the card that is up (`press`). The rest is real:
 * the approval cards, the approvals' service, the connector's changes and the admin's routes.
 */
function setup(steps: Step[], retryMs: readonly number[] = []) {
  let now = NOW;
  const store = new SqliteStore(":memory:");
  const logged: string[] = [];
  const service = new ApprovalService({ store: store.approvals, now: () => now, log: (line) => logged.push(line) });
  const tries: { step: Step; card: Card; signal: AbortSignal }[] = [];
  let up: { card: Card; answer: (state: "approved" | "denied" | undefined) => void } | undefined;
  const chat = {
    ownerCard: (_house: string, _pet: string, card: Card, signal: AbortSignal) => {
      const step = steps[tries.length] ?? "post";
      tries.push({ step, card, signal });
      if (step === "fail") { card.unposted?.({ problem: "unreachable", detail: UNREACHABLE }); return Promise.resolve(undefined); }
      const { promise, resolve } = Promise.withResolvers<"approved" | "denied" | undefined>();
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
      if (step === "post") {
        card.posted?.({ place: "dm", ref: `card-${tries.length}` as PostRef, channel: "telegram" });
        up = { card, answer: resolve };
      }
      return promise;
    },
    endCard: async () => true,
  };
  const cards = approvalCards(chat as never, () => "UTC", () => now, retryMs);
  const writes = new ConnectorWrites(store, cards.connector, () => now, 600_000, undefined, undefined, service);
  let executed = 0;
  const params = { channel: "C1", text: "Hello team" };
  const input = (clientRequestId: string) => ({
    caller, provider: "slack", connection: "c1", account: "Team", label: "Slack", operation: "chat.postMessage", params, review: params,
    preview: (reviewed: unknown) => slackApprovalPreview("chat.postMessage", reviewed), clientRequestId, signal: new AbortController().signal,
    validate: () => {}, execute: async () => { executed++; return { ok: true, ts: "1.2" }; },
  });
  const router = approvalRoutes({ store: store.approvals, service, preview: (record) => writes.previewOf(record), label: () => "Slack", title: () => "Alice", setAside: () => 0, now: () => now });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = (await router(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), "admin"))!;
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  /** The owner presses the card that is up: `0` approves, `1` denies, through the approvals' service as a chat press does. */
  const press = async (index: 0 | 1) => {
    const state = await up!.card.act!("pending", index);
    if (state === "approved" || state === "denied") up!.answer(state);
    return state;
  };
  const record = () => store.approvals.list()[0]!;
  /** The card that is up goes with its channel (a reload): the chat says it is not up, and its press answers nobody. */
  const channelGone = () => { const was = up!; up = undefined; was.card.unposted?.({ problem: "channel-closed", detail: "its channel closed while the card was up or being posted (a reload)" }); was.answer(undefined); return was.card; };
  return { store, service, writes, input, call, press, record, tries, logged, channelGone, executed: () => executed, tick: (ms: number) => { now += ms; } };
}

test("a card whose post fails is said so on its record, the admin's list and the bot's status, the change still waiting and nothing done; asked again, its card is resent, and it runs once", async () => {
  const s = setup(["fail", "post"]);
  const asked = s.writes.run(s.input("slack-1"));
  await waitFor(() => s.service.cardDelivery(s.record())?.state === "failed");
  // Apart from its decision: it waits, no card is kept with it, nothing was done.
  expect(s.record()).toMatchObject({ state: "pending", cards: [] });
  expect(s.executed()).toBe(0);
  const delivery = s.service.cardDelivery(s.record())!;
  // A resend only after a gap (`CARD_RESEND_GAP_MS`): a failing messenger is never hammered.
  expect(delivery).toEqual({ state: "failed", problem: "unreachable", detail: UNREACHABLE, attempts: 1, resendable: false, resendAt: new Date(NOW + CARD_RESEND_GAP_MS).toISOString() });
  expect(cardDeliveryWords(delivery)).toBe("Card not delivered: the messenger could not be reached");
  expect(s.logged.some((line) => line.includes("its card was not posted (try 1, unreachable, not tried again by itself)"))).toBe(true);
  // The admin's Approvals (the web and `house approvals` alike): the same, with a way to resend it.
  const list = (await s.call("GET", "/api/approvals")).body as unknown as ApprovalsView;
  expect(list.approvals[0]).toMatchObject({ state: "pending", card: { state: "failed", problem: "unreachable", detail: UNREACHABLE, resendable: false } });
  expect(approvalLine(list.approvals[0] as ApprovalView, NOW)).toEndWith("expires in 10 min · card not delivered");
  // In local time, as the cards tell it.
  expect(approvalText(list.approvals[0] as ApprovalView, NOW)).toContain(`card: Card not delivered: the messenger could not be reached; its card can be resent from ${clockSeconds(new Date(NOW + CARD_RESEND_GAP_MS))}`);
  expect(approvalText(list.approvals[0] as ApprovalView, NOW)).toContain(`card detail: ${UNREACHABLE}`);
  // The bot's status: said, with where the owner finds it and how its card is resent; the change itself still pending.
  const [status] = s.writes.status(caller, () => true);
  expect(status).toMatchObject({ state: "pending", card: { state: "failed", problem: "unreachable", resendable: false } });
  // Never the messenger's own words: its class only.
  expect(JSON.stringify(status)).not.toContain("ECONNRESET");
  expect(status!.card!.hint).toContain("It still waits for the owner's decision and nothing was done");
  expect(status!.card!.hint).toContain("under Approvals in the web admin (or `house approvals`)");
  expect(status!.card!.hint).toContain(`Its card can be resent from ${new Date(NOW + CARD_RESEND_GAP_MS).toISOString()}`);
  // Asked again before then: nothing posted.
  const early = s.writes.run(s.input("slack-1"));
  await Bun.sleep(5);
  expect(s.tries).toHaveLength(1);
  s.tick(CARD_RESEND_GAP_MS);
  expect(s.writes.status(caller, () => true)[0]!.card!.hint).toContain("and so can you: call the same write again with the same clientRequestId (it is never carried out twice)");
  // The bot asks again with the same clientRequestId: its card is resent (no new change), and the calls wait for it.
  const again = s.writes.run(s.input("slack-1"));
  await waitFor(() => s.tries.length === 2);
  expect(s.store.approvals.list()).toHaveLength(1);
  expect(s.service.cardDelivery(s.record())).toBeUndefined();
  expect(s.record().cards.map((card) => card.ref)).toEqual(["card-2"]);
  expect((await s.call("GET", "/api/approvals")).body.approvals).toMatchObject([{ state: "pending" }]);
  expect(((await s.call("GET", "/api/approvals")).body.approvals as ApprovalView[])[0]!.card).toBeUndefined();
  // Approved on the card that is up: carried out once, both calls answered with its one result.
  expect(await s.press(0)).toBe("approved");
  expect(await asked).toEqual({ ok: true, ts: "1.2" });
  expect(await again).toEqual({ ok: true, ts: "1.2" });
  expect(await early).toEqual({ ok: true, ts: "1.2" });
  expect(s.executed()).toBe(1);
  // Asked again once done, or decided again anywhere: never carried out again.
  expect(await s.writes.run(s.input("slack-1"))).toEqual({ ok: true, ts: "1.2" });
  expect((await s.call("POST", `/api/approvals/${s.record().id}/decision`, { decision: "approve", fingerprint: s.record().fingerprint })).status).toBe(409);
  expect((await s.call("POST", `/api/approvals/${s.record().id}/card`)).body).toEqual({ error: "It no longer waits for a decision" });
  expect(s.executed()).toBe(1);
});

test("a card post that never reports a posted reference shows as not delivered once a post should be done; a resend gives it up for a fresh card, the late one is never its card, and a denial runs nothing", async () => {
  const s = setup(["hang", "post"], [5_000]);
  const asked = s.writes.run(s.input("slack-2"));
  await waitFor(() => s.tries.length === 1);
  // Within a post's time: nothing said yet, and a resend is refused (the post may still land).
  expect(s.service.cardDelivery(s.record())).toBeUndefined();
  expect((await s.call("POST", `/api/approvals/${s.record().id}/card`)).body).toEqual({ error: "Its card is being posted now" });
  s.tick(CARD_CONFIRM_MS);
  expect(s.service.cardDelivery(s.record())).toEqual({ state: "unconfirmed", attempts: 1, resendable: true });
  expect(s.writes.status(caller, () => true)[0]!.card!.hint).toStartWith("Card not delivered yet: Household could not confirm its card is up in the chat. It still waits for the owner's decision and nothing was done.");
  expect(s.record()).toMatchObject({ state: "pending", cards: [] });
  // The owner resends it from the admin (`house approvals resend` takes the same route): the hung post is given up.
  expect(await s.call("POST", `/api/approvals/${s.record().id}/card`)).toEqual({ status: 202, body: { resent: true } });
  await waitFor(() => s.tries.length === 2);
  expect(s.tries[0]!.signal.aborted).toBe(true);
  // The given-up post lands after all: not taken as its card (the chat closes it), never decided through it.
  s.tries[0]!.card.posted?.({ place: "dm", ref: "late" as PostRef, channel: "telegram" } satisfies PostedCard);
  expect(s.record().cards.map((card) => card.ref)).toEqual(["card-2"]);
  expect(s.service.cardDelivery(s.record())).toBeUndefined();
  expect(await s.press(1)).toBe("denied");
  await expect(asked).rejects.toThrow("denied");
  expect(s.executed()).toBe(0);
});

test("a card that could not be posted is posted again by itself after a wait, and the record shows it delivered", async () => {
  const s = setup(["fail", "fail", "post"], [0, 0]);
  const asked = s.writes.run(s.input("slack-3"));
  await waitFor(() => s.tries.length === 3);
  expect(s.tries.map((each) => each.step)).toEqual(["fail", "fail", "post"]);
  expect(s.service.cardDelivery(s.record())).toBeUndefined();
  expect(s.record().cards).toHaveLength(1);
  expect(s.logged.filter((line) => line.includes("its card was not posted"))).toHaveLength(2);
  expect(await s.press(0)).toBe("approved");
  await asked;
  expect(s.executed()).toBe(1);
});

test("a card that is up is not resent, nor one of a change that no longer waits; `house status` counts those waiting with no card delivered", async () => {
  const s = setup(["post"]);
  const asked = s.writes.run(s.input("slack-4"));
  await waitFor(() => s.tries.length === 1);
  expect((await s.call("POST", `/api/approvals/${s.record().id}/card`)).body).toEqual({ error: "Its card is up in the chat already" });
  s.writes.cancel(caller, s.record().id, () => true);
  await expect(asked).rejects.toThrow();
  expect((await s.call("POST", `/api/approvals/${s.record().id}/card`)).status).toBe(409);
  expect(approvalLines({ approvals: { waiting: 2, unreadable: 0, undelivered: 1 } })).toEqual([
    "approvals: 2 waiting for your decision (house approvals, or Approvals in the admin)",
    "approvals: 1 waiting with no card delivered in a chat: decide in Approvals in the admin or with house approvals (each says whether its card can be resent)",
  ]);
});

test("a change asked where no card can be asked for at all (no chat) waits with no card, said so, and can't be resent", async () => {
  const store = new SqliteStore(":memory:");
  const writes = new ConnectorWrites(store);
  const asked = writes.run({ caller, provider: "slack", connection: "c1", account: "Team", operation: "chat.postMessage", params: { text: "x" }, clientRequestId: "none", signal: new AbortController().signal, validate: () => {}, execute: async () => ({}) });
  await waitFor(() => store.approvals.list()[0]?.state === "pending");
  const record = store.approvals.list()[0]!;
  expect(writes.service.cardDelivery(record)).toEqual({ state: "none", attempts: 0, resendable: false });
  expect(writes.status(caller, () => true)[0]!.card!.hint).not.toContain("to resend the card yourself");
  expect(writes.service.resendCard(record.id)).toEqual({ refused: "No card can be posted for it now: decide it in Approvals (or with house approvals)" });
  writes.stop();
  await expect(asked).rejects.toThrow();
});

test("a card that was up goes with its channel in a reload: posted again in the new one, a late landing of the old post is not its card, and it runs once", async () => {
  const s = setup(["post", "post"], [0]);
  const asked = s.writes.run(s.input("slack-5"));
  await waitFor(() => s.tries.length === 1);
  const old = s.channelGone();
  await waitFor(() => s.tries.length === 2);
  expect(s.record().cards.map((card) => card.ref)).toEqual(["card-1", "card-2"]);
  expect(s.service.cardDelivery(s.record())).toBeUndefined();
  // The old post reported again after its channel went (a late answer from the old channel): not its card.
  old.posted?.({ place: "dm", ref: "late" as PostRef, channel: "telegram" });
  expect(s.record().cards.map((card) => card.ref)).toEqual(["card-1", "card-2"]);
  expect(await s.press(0)).toBe("approved");
  await asked;
  // A press on the old card after that decides nothing again.
  expect(await old.act!("pending", 0)).toBe("closed");
  expect(s.executed()).toBe(1);
});

test("a fresh card after a restart that can't go where the first one was is over at once: nothing is left posting, so nothing shows as not confirmed later", async () => {
  const s = setup(["post"]);
  const asked = s.writes.run(s.input("slack-6"));
  await waitFor(() => s.tries.length === 1);
  const reports: string[] = [];
  const chat = { ownerCard: async () => undefined, endCard: async () => true, freshCard: async () => undefined };
  const cards = approvalCards(chat as never, () => "UTC", () => NOW, [0]);
  const write = s.writes.status(caller, () => true)[0]!;
  const hooks = { decide: async () => ({ refused: "not-waiting" as const, words: "", closed: true }), posted: () => {}, delivery: (attempt: Parameters<typeof s.service.cardAttempt>[1]) => { reports.push("over" in attempt ? "over" : attempt.posting ? "posting" : "failed"); s.service.cardAttempt(s.record().id, attempt); } };
  expect(await cards.connector.askAgain!(caller, write, { place: "gone" }, new AbortController().signal, hooks)).toBeUndefined();
  expect(reports).toEqual(["posting", "over"]);
  s.tick(CARD_CONFIRM_MS);
  // A card kept with its record is no proof it can be answered: only one confirmed up is. None now, and no resend.
  expect(s.service.cardDelivery(s.record())).toEqual({ state: "none", attempts: 0, resendable: false });
  expect(await s.press(1)).toBe("denied");
  await expect(asked).rejects.toThrow("denied");
});

test("its bot asking again resends its card at most once a minute, and never within the gap after a failed post; the owner's resends are not counted", async () => {
  const s = setup(["fail", "fail", "fail", "post"]);
  const asked = s.writes.run(s.input("slack-7"));
  await waitFor(() => s.service.cardDelivery(s.record())?.state === "failed");
  s.tick(CARD_RESEND_GAP_MS);
  void s.writes.run(s.input("slack-7"));
  await waitFor(() => s.tries.length === 2 && s.service.cardDelivery(s.record())?.state === "failed");
  s.tick(CARD_RESEND_GAP_MS);
  // Past the gap, but within a minute of its last resend: nothing posted.
  void s.writes.run(s.input("slack-7"));
  await Bun.sleep(5);
  expect(s.tries).toHaveLength(2);
  expect(s.service.resendCard(s.record().id, "bot")).toEqual({ refused: "Its card was resent a moment ago" });
  // The owner may resend it.
  expect(s.service.resendCard(s.record().id)).toEqual({ resent: true });
  await waitFor(() => s.tries.length === 3 && s.service.cardDelivery(s.record())?.state === "failed");
  s.tick(BOT_RESEND_MS);
  void s.writes.run(s.input("slack-7"));
  await waitFor(() => s.tries.length === 4);
  expect(await s.press(1)).toBe("denied");
  await expect(asked).rejects.toThrow("denied");
  expect(s.executed()).toBe(0);
});
