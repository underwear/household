import { createHash, randomUUID } from "node:crypto";
import { HouseholdError } from "../core/errors";
import { approvalCard, type ApprovalFact, type ApprovalPreview, type ApprovalResult } from "../core/approvals";
import { html } from "../core/card";
import type { PostedNotice } from "../core/channel";
import type { PetIdentity } from "../infra/agent-api";
import { APPROVAL_STATES, type ApprovalState } from "../core/approval-records";
import type { ApprovalChange, ApprovalStore, StoredApproval } from "../infra/approval-store";
import type { Admission, OwnerCard } from "./chat";
import type { Admission as GateAdmission, CallerGate } from "./revocations";
import { GOOGLE_OPERATIONS } from "../infra/google/operations";
import { SLACK_OPERATIONS } from "../infra/slack/operations";
import { MICROSOFT_OPERATIONS } from "../infra/microsoft/operations";
import { MAIL_OPERATIONS } from "../infra/mail/operations";
import { WHATSAPP_OPERATIONS } from "../infra/whatsapp/operations";

export type ConnectorProvider = "google" | "slack" | "microsoft" | "mail" | "whatsapp";
export interface ConnectorWriteView {
  id: string; provider: ConnectorProvider; connection: string; account: string; operation: string;
  params: unknown; state: "pending" | "executing" | "succeeded" | "denied" | "cancelled" | "unknown";
  expiresAt: string; detail?: string;
  /** How the owner's card shows it: its connector's words (a message to someone, or a change), from the reviewed parameters. */
  preview?: ApprovalPreview;
  /** The connector's name for the owner (from its own module), for a card its preview does not cover. */
  label?: string;
  /** The owner approved it: what happens after is its result, not its answer. */
  approved?: true;
}
/**
 * A change as this service works on it: its view, and what is kept with it. `incarnation`: the asking bot's
 * (`IncarnationStore`); none on records from before incarnations, until its bot is deleted. `key`: its request id's
 * hash (`approval_keys`); `fingerprint`: its request's hash, as today (the record's `requestHash`).
 */
interface Write extends ConnectorWriteView { house: string; pet: string; key: string; fingerprint: string; result?: unknown; incarnation?: string }
/** What a deleted bot's records from before incarnations are stamped with: no live incarnation is ever this. */
const RETIRED = "retired";
export interface ConnectorWriteApproval {
  ask(caller: PetIdentity, write: ConnectorWriteView, signal: AbortSignal, at?: Admission): Promise<"approved" | "denied" | undefined>;
  /** Where its card belongs, taken as the bot asks (`Chat.admission`): never a turn that starts while the change is prepared. */
  admit?(caller: PetIdentity): Admission;
  /** A change the owner was asked for is over, whichever way (made, denied, expired, failed, unknown): its card says so. */
  settled?(caller: PetIdentity, write: ConnectorWriteView): void;
}
/** The hash of a value's JSON: a request id's key and a request's hash, byte for byte as they always were. */
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const view = ({ house, pet, key, fingerprint, result, ...rest }: Write): ConnectorWriteView => structuredClone(rest);
/** Its records' provider: the connector's kind, as the approvals name providers. */
const providerOf = (kind: ConnectorProvider) => `connector:${kind}`;
/** The kind of a record's provider (a connector's: only this service writes those in its key space); none for another's. */
const kindOf = (provider: string): ConnectorProvider | undefined =>
  provider.startsWith("connector:") ? (provider.slice("connector:".length) as ConnectorProvider) : undefined;
/** A record's state as a change's view says it: being prepared or waiting is pending; done succeeded; expired or failed cancelled. */
const VIEW_STATE: Record<ApprovalState, ConnectorWriteView["state"]> = {
  preparing: "pending", pending: "pending", executing: "executing", done: "succeeded", failed: "cancelled", unknown: "unknown", denied: "denied", cancelled: "cancelled", expired: "cancelled",
};
/** The change a record of this service is: undefined for a record of another provider. */
function writeOf(record: StoredApproval, approved: boolean): Write | undefined {
  const provider = kindOf(record.provider);
  if (!provider || record.keyNamespace !== "writes") return undefined;
  const { label, preview } = record.data as { label?: unknown; preview?: unknown };
  return {
    id: record.id, provider, connection: record.connection ?? "", account: record.account, operation: record.operation, params: record.params,
    state: VIEW_STATE[record.state], expiresAt: new Date(record.expiresAt).toISOString(), ...(record.detail !== undefined ? { detail: record.detail } : {}),
    ...(preview !== undefined ? { preview: preview as ApprovalPreview } : {}), ...(typeof label === "string" ? { label } : {}),
    // The owner approved it (a chat's answer kept with it, or one this run holds while it is checked again).
    ...(approved || (record.decidedBy !== undefined && record.decidedBy.via !== "policy") ? { approved: true as const } : {}),
    house: record.house, pet: record.agent, key: record.idempotencyKey, fingerprint: record.requestHash,
    ...(record.result !== undefined ? { result: record.result } : {}), ...(record.incarnation !== undefined ? { incarnation: record.incarnation } : {}),
  };
}

/** A parameter's name as a label: `addLabelIds` → «Add label ids». */
const labelOf = (key: string) => {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * Every parameter of a change as facts: a short single-line string on its line, anything longer, with a line break,
 * or not a string (a list, an object) quoted whole. What a bot gives is never left out, nor read as the card's own.
 */
export function paramFacts(params: unknown, keys?: readonly string[]): ApprovalFact[] {
  return Object.entries((params ?? {}) as Record<string, unknown>)
    .filter(([key, value]) => value !== undefined && (!keys || keys.includes(key)))
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
      return { label: labelOf(key), value: text, quote: typeof value !== "string" || text.length > 120 || /[\r\n]/.test(text) };
    });
}

/**
 * A change no preview of its connector describes fully (a record from before previews, an operation with no words
 * of its own, a parameter its preview does not show): the operation's own first sentence, then every parameter.
 */
function genericPreview(write: ConnectorWriteView): ApprovalPreview {
  const registry: Record<string, { description: string }> = { google: GOOGLE_OPERATIONS, slack: SLACK_OPERATIONS, microsoft: MICROSOFT_OPERATIONS, mail: MAIL_OPERATIONS, whatsapp: WHATSAPP_OPERATIONS }[write.provider];
  const action = registry[write.operation]?.description.split(/\.\s/)[0] ?? write.operation;
  return { kind: "change", where: write.label ?? write.account, action, facts: paramFacts(write.params), shown: Object.keys((write.params ?? {}) as object) };
}

/**
 * Whether `preview` shows every parameter the change carries (`shown`): what it leaves out falls back to the generic
 * card. Only a parameter not given is nothing to show: an empty one (a list emptied, a text cleared) is a change too.
 */
export function showsAll(preview: ApprovalPreview, params: unknown): boolean {
  return Object.entries((params ?? {}) as Record<string, unknown>).every(([key, value]) => value === undefined || preview.shown.includes(key));
}

/** The card a change is asked on: the one card builder (core/approvals.ts), with its connector's words for it. */
const cardOf = (write: ConnectorWriteView, now: number) => approvalCard(write.preview ?? genericPreview(write), { account: write.account, expiresAt: write.expiresAt, now });

/**
 * The owner's card for a change: Send / Don't send for a message, Approve change / Don't change for any other; once
 * answered, the card keeps what it asked (without its expiry) and ends with the answer. `posted`: the card's handle,
 * to end it with the change's result once it is over (`connectorWriteResult`).
 */
export function connectorWriteCard(write: ConnectorWriteView, now = Date.now(), posted?: (notice: PostedNotice) => void): OwnerCard<"pending" | "approved" | "denied"> {
  const card = cardOf(write, now);
  return {
    text: card.text, format: "html", start: "pending",
    view: state => state === "pending" ? { choices: [[card.approve], [card.deny]], text: card.text } : (state === "approved" ? { outcome: card.working, text: card.body, interim: true } : { outcome: card.outcome("denied"), text: card.body }),
    press: (state, index) => state !== "pending" ? state : index === 0 ? "approved" : index === 1 ? "denied" : state,
    cancelledText: () => `${card.body}\n\n${html(card.outcome("closed"))}`,
    ...(posted ? { posted } : {}),
  };
}

/** How a change ended, for its card: made, denied, expired unanswered, failed after approval, unknown, or closed. */
export function writeResult(write: Pick<ConnectorWriteView, "state" | "approved" | "expiresAt">, at: Date): ApprovalResult {
  if (write.state === "succeeded") return "done";
  if (write.state === "unknown") return "unknown";
  if (write.state === "denied") return "denied";
  if (write.approved) return "failed";
  return at.getTime() >= Date.parse(write.expiresAt) ? "expired" : "closed";
}

/** A change's card once it is over: what it asked, and the line saying how it ended («Sent ✓ 09:41», «Expired: not sent»). */
export function connectorWriteResult(write: ConnectorWriteView, at: Date, timezone?: string): { text: string; line: string } {
  const card = cardOf(write, at.getTime());
  const line = card.outcome(writeResult(write, at), at, timezone, write.detail);
  return { text: `${card.body}\n\n${html(line)}`, line };
}

/**
 * Durable, single-use approvals of connectors' changes, kept as stored approvals (`ApprovalStore`). No write is retried
 * after a crash or an uncertain result: a start ends what was waiting or under way (`ApprovalStore.claimStart`, after
 * the single-instance guard), never this service as it is made. Its records are not durable yet: an in-run
 * continuation executes each, so a restart cancels what waited.
 */
export class ConnectorWrites {
  private jobs = new Map<string, Promise<unknown>>();
  private active = new Map<string, AbortController>();
  /** Changes the owner approved that are being checked again: approved, not claimed yet (no stored «approved»). */
  private approvedNow = new Set<string>();
  private stopped = false;
  private readonly store: ApprovalStore;
  /**
   * `records`: where the approvals are kept (the database's). `incarnation`: the caller's live incarnation: a change is
   * its bot's, not its name's. A bot made again under a deleted one's name sees none of its changes, nor replays them;
   * the owner's record of them stays.
   */
  constructor(records: { readonly approvals: ApprovalStore }, private approval?: ConnectorWriteApproval, private now = Date.now, private lifetimeMs = 600_000, private incarnation: (caller: PetIdentity) => string | undefined = () => undefined, private gate?: CallerGate) {
    this.store = records.approvals;
  }
  /** Every change of this service, as kept now (another provider's records are not its own). */
  private writes(filter?: { house: string; agent: string }): Write[] {
    return this.store.list(filter).flatMap((record) => writeOf(record, this.approvedNow.has(record.id)) ?? []);
  }
  private find(id: string): Write | undefined {
    const record = this.store.get(id);
    return record ? writeOf(record, this.approvedNow.has(record.id)) : undefined;
  }
  /** The record's state moved (only from `from`) with `change`; the change's view as it is then. */
  private moved(w: Write, from: readonly ApprovalState[], change: ApprovalChange): void {
    const next = this.store.update(w.id, from, change, this.now());
    if (!next) throw new HouseholdError(`Connector change ${w.id} changed meanwhile. Nothing more was done.`);
    const now = writeOf(next, this.approvedNow.has(next.id));
    if (now) Object.assign(w, { state: now.state, ...(now.detail !== undefined ? { detail: now.detail } : {}) });
    if (next.state === "done" || next.state === "failed" || next.state === "unknown" || next.state === "denied" || next.state === "cancelled" || next.state === "expired") this.store.prune(this.now());
  }
  private prior(w: Write): unknown {
    if (w.state === "succeeded") return structuredClone(w.result);
    throw new HouseholdError(`Connector change ${w.state} (${w.id}). ${w.detail ?? "Nothing was changed."} Do not retry with a new clientRequestId without reviewing the outcome.`);
  }
  /** Whether the change is the caller's: its name's, and its incarnation's (one from before incarnations: its name's while it lives). */
  private mine(w: Write, caller: PetIdentity): boolean {
    return w.house === caller.house && w.pet === caller.pet && (w.incarnation === undefined || w.incarnation === this.incarnation(caller));
  }
  status(caller: PetIdentity, accessible: (provider: ConnectorProvider, connection: string) => boolean, id?: string) {
    return this.writes({ house: caller.house, agent: caller.pet }).filter(w => this.mine(w, caller) && (!id || w.id === id) && accessible(w.provider, w.connection)).map(view);
  }
  cancel(caller: PetIdentity, id: string, accessible: (provider: ConnectorProvider, connection: string) => boolean) {
    const w = this.find(id);
    if (!w || !this.mine(w, caller) || !accessible(w.provider, w.connection)) throw new HouseholdError("Connector change unavailable to this bot");
    if (w.state !== "pending") return { cancelled: false, state: w.state };
    this.active.get(id)?.abort();
    return { cancelled: true, state: "cancelled" };
  }
  /**
   * `preview`: the connector's prepare hook for the owner's card: what the change is, in its words, from the parameters
   * as reviewed (after `prepare`, when there is one). Without it, or when it throws, the card lists the parameters.
   * `recheck`: after the owner's approval, before anything is done: throws (a `HouseholdError`, in the owner's words)
   * when what was reviewed is no longer what would be changed; nothing is then done.
   * `gate`: the connector's own caller check, asked right before the change is executed (one not working admits no one).
   */
  run<T>(input: { caller: PetIdentity; provider: ConnectorProvider; connection: string; account: string; operation: string; params: unknown; review?: unknown; prepare?: (signal: AbortSignal) => Promise<unknown>; preview?: (reviewed: unknown) => ApprovalPreview | undefined; label?: string; requireApproval?: boolean; clientRequestId?: string; signal: AbortSignal; validate: () => void; recheck?: (signal: AbortSignal) => Promise<void>; execute: (signal: AbortSignal) => Promise<T>; gate?: CallerGate }): Promise<T> {
    if (this.stopped) throw new HouseholdError("Connector approvals are stopped");
    // Its bot's admission as the change is asked for (`revocations`): fenced off by a revocation, it never executes,
    // whatever recovers meanwhile (the same incarnation included).
    const admitted = this.gate?.admit(input.caller);
    const at = this.approval?.admit?.(input.caller);
    if (!input.clientRequestId || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.clientRequestId)) throw new HouseholdError("This connection asks for approval. Supply a stable clientRequestId for this intended change; reuse it when checking the same request.");
    input.validate(); input.signal.throwIfAborted();
    // Byte for byte as they always were: the connector's short kind name, never the record's provider (p2-design.md §2.4).
    const key = digest([input.caller.house, input.caller.pet, input.provider, input.connection, input.clientRequestId]);
    const fingerprint = digest([input.operation, input.params]);
    const stored = this.store.byKey("writes", key);
    const prior = stored ? writeOf(stored, this.approvedNow.has(stored.id)) : undefined;
    // Another incarnation's under the same name: never replayed to this one, nothing of it said.
    if (prior && !this.mine(prior, input.caller)) throw new HouseholdError("clientRequestId was already used; choose another for this change");
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new HouseholdError("clientRequestId was already used for different parameters");
      return (this.jobs.get(prior.id) ?? Promise.resolve().then(() => this.prior(prior))) as Promise<T>;
    }
    if (this.store.used("writes", key)) throw new HouseholdError("clientRequestId was already used; its history expired. No change was retried.");
    if (this.active.size >= 20) throw new HouseholdError("Too many connector approvals in progress");
    let params = structuredClone(input.review ?? input.params);
    if (Buffer.byteLength(JSON.stringify(params)) > 128 * 1024) {
      if (input.requireApproval !== false) throw new HouseholdError("This change is too large to review in a chat. Split it into smaller changes.");
      params = { note: "Large parameters omitted from automatic-write history." };
    }
    const incarnation = this.incarnation(input.caller);
    const asked = input.requireApproval !== false;
    const created = this.now();
    const w: Write = { id: randomUUID(), provider: input.provider, connection: input.connection, account: input.account, ...(input.label ? { label: input.label } : {}), operation: input.operation, params, state: "pending", expiresAt: new Date(created + this.lifetimeMs).toISOString(), ...input.caller, key, fingerprint, ...(incarnation ? { incarnation } : {}) };
    this.store.insert({
      id: w.id, provider: providerOf(input.provider), operation: input.operation, operationVersion: 1, house: input.caller.house, agent: input.caller.pet,
      ...(incarnation ? { incarnation } : {}), connection: input.connection, accountId: "", account: input.account, policy: asked ? "approval" : "auto",
      durable: false, keyNamespace: "writes", idempotencyKey: key, requestHash: fingerprint, params, fingerprint: "", state: "preparing",
      cards: [], run: this.store.run, createdAt: created, updatedAt: created, expiresAt: created + this.lifetimeMs, data: input.label ? { label: input.label } : {},
    });
    const controller = new AbortController(); this.active.set(w.id, controller);
    // Its admission ending aborts this change (its own controller): a listener taken off as the job ends, never the
    // long-lived admission signal combined into another.
    const revoked = () => controller.abort();
    if (admitted?.signal.aborted) controller.abort();
    else admitted?.signal.addEventListener("abort", revoked, { once: true });
    const combined = AbortSignal.any([input.signal, controller.signal]);
    const job = this.perform(w, input, controller, combined, at, admitted);
    this.jobs.set(w.id, job);
    return job.finally(() => { admitted?.signal.removeEventListener("abort", revoked); this.jobs.delete(w.id); this.active.delete(w.id); this.approvedNow.delete(w.id); }) as Promise<T>;
  }
  private async perform<T>(w: Write, input: { caller: PetIdentity; prepare?: (signal: AbortSignal) => Promise<unknown>; preview?: (reviewed: unknown) => ApprovalPreview | undefined; requireApproval?: boolean; validate: () => void; recheck?: (signal: AbortSignal) => Promise<void>; execute: (signal: AbortSignal) => Promise<T>; gate?: CallerGate }, controller: AbortController, signal: AbortSignal, at?: Admission, admitted?: GateAdmission) {
    const timer = setTimeout(() => controller.abort(), Math.max(0, Date.parse(w.expiresAt) - this.now()));
    let abort!: () => void;
    const asked = input.requireApproval !== false;
    /** Its last state as kept: what an end moves it from. */
    const open: readonly ApprovalState[] = ["preparing", "pending"];
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined); signal.addEventListener("abort", abort, { once: true }); });
      if (input.prepare) {
        const prepared = await Promise.race([input.prepare(signal), cancelled]);
        signal.throwIfAborted(); input.validate();
        if (Buffer.byteLength(JSON.stringify(prepared)) > 128 * 1024) throw new HouseholdError("This change is too large to review in a chat. Split it into smaller changes.");
        w.params = structuredClone(prepared);
        this.moved(w, ["preparing"], { params: w.params });
      }
      if (input.preview) {
        // Its connector's words only when they show every parameter: otherwise the generic card, which shows all.
        try {
          const preview = input.preview(w.params);
          if (preview && showsAll(preview, w.params)) { w.preview = preview; this.moved(w, ["preparing"], { data: { ...(w.label ? { label: w.label } : {}), preview } }); }
        } catch { /* the generic card */ }
      }
      if (asked) this.moved(w, ["preparing"], { state: "pending" });
      const answer = !asked ? "approved" : await Promise.race([this.approval?.ask(input.caller, view(w), signal, at), cancelled]);
      if (answer !== "approved" || signal.aborted || this.now() >= Date.parse(w.expiresAt)) {
        this.moved(w, open, {
          // Unanswered in its time: expired (its view, as before, says cancelled).
          state: answer === "denied" && !signal.aborted ? "denied" : this.now() >= Date.parse(w.expiresAt) && w.state === "pending" ? "expired" : "cancelled",
          detail: signal.aborted ? "Approval expired, access was revoked or the call was cancelled." : "No owner approval was granted. Nothing changed.",
        });
        if (asked) this.settle(input.caller, w);
        return this.prior(w);
      }
      /** When the owner decided: what its expiry is measured at (a slow check after it never turns it into an expiry). */
      const decidedAt = this.now();
      if (asked) { this.approvedNow.add(w.id); w.approved = true; }
      clearTimeout(timer);
      input.validate(); signal.throwIfAborted();
      // What was reviewed is still what would be changed (a draft not edited since): otherwise nothing is done.
      await input.recheck?.(signal);
      signal.throwIfAborted();
      // Its connector's own gate when it gave one (`gate`: none admitted while that connector is not working), else
      // the one every connector shares.
      const own = input.gate ?? this.gate;
      if (admitted && own && !own.admitted(admitted)) throw new HouseholdError("Its bot lost its access meanwhile. Nothing changed.");
      // Claimed: from here on it may have happened, and it never runs again.
      if (asked) {
        if (!this.store.claim(w.id, { fingerprint: "", lockedAt: decidedAt, decidedBy: { via: "chat" }, at: this.now() })) throw new HouseholdError("This change was no longer waiting for approval. Nothing changed.");
        w.state = "executing";
      } else this.moved(w, ["preparing"], { state: "executing", decidedBy: { via: "policy" }, decidedAt });
      const result = await input.execute(signal);
      w.result = result;
      this.moved(w, ["executing"], { state: "done", result });
      if (asked) this.settle(input.caller, w);
      return result;
    } catch (error) {
      const current = this.store.get(w.id)?.state;
      if (current === "executing") {
        this.moved(w, ["executing"], { state: "unknown", detail: "The change may have happened. Inspect the account; this request will never execute again." });
      } else if (current === "preparing" || current === "pending") {
        // After the owner's approval, why it did not go on, in the words a HouseholdError has for it.
        const detail = w.approved && error instanceof HouseholdError ? error.message : w.approved && signal.aborted ? "access was revoked or the call was cancelled. Nothing changed." : "Approval could not be completed. Nothing changed.";
        this.moved(w, open, { state: "cancelled", detail, ...(w.approved ? { decidedBy: { via: "chat" as const }, decidedAt: this.now() } : {}) });
      }
      // Every end of a change the owner was asked about goes on its card (one never asked has none: no entry).
      if (asked) this.settle(input.caller, w);
      if (w.state === "unknown") return this.prior(w);
      if (error instanceof HouseholdError) throw error;
      return this.prior(w);
    } finally { clearTimeout(timer); if (abort) signal.removeEventListener("abort", abort); controller.abort(); }
  }
  /** Its card says how the change ended; a card that cannot be written to keeps its answer. */
  private settle(caller: PetIdentity, w: Write) {
    try { this.approval?.settled?.(caller, view(w)); } catch { /* the change's record is what counts */ }
  }
  stop() { this.stopped = true; for (const controller of this.active.values()) controller.abort(); }
  /**
   * A deleted bot's changes (of its incarnation `incarnation`, and its name's from before incarnations): those waiting
   * for approval are withdrawn (their cards close, nothing changes); one being carried out finishes as it would. All stay
   * in the owner's record, under the deleted incarnation (those from before stamped so): a bot made again under its
   * name never sees them, nor replays them.
   */
  forgetBot(house: string, pet: string, incarnation?: string) {
    const own = (w: Write) => w.house === house && w.pet === pet && (w.incarnation === undefined || w.incarnation === incarnation);
    const items = this.writes({ house, agent: pet });
    for (const w of items) if (own(w) && w.state === "pending") this.active.get(w.id)?.abort();
    this.store.transaction(() => {
      for (const w of items) if (own(w) && w.incarnation === undefined) this.store.update(w.id, APPROVAL_STATES, { incarnation: incarnation ?? RETIRED }, this.now());
    });
  }
}
