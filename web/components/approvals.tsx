import { useCallback, useEffect, useState } from "react";
import { approvalBlocks, approvalCard, asSentence, oneLine, visible, type ApprovalBlock } from "../../src/core/approvals";
import { cardDeliveryWords } from "../../src/core/approval-records";
import { api, ApiError, SignedOut, type ApprovalView, type WorkspaceView } from "../api";
import { approvalsPath } from "../router";
import { Cluster, Page, Section, Stack } from "./layout";
import { Link } from "./link";

type Notify = (text: string, warning?: boolean) => void;

/** Where an approval stands, in the owner's words. */
export const STATE_WORDS: Record<ApprovalView["state"], string> = {
  preparing: "Being prepared", pending: "Waiting for your decision", executing: "Being carried out", done: "Done", failed: "Failed: nothing was done",
  unknown: "May have happened: check the account before asking again", denied: "Denied", cancelled: "Cancelled: nothing was done", expired: "Expired: nothing was done",
};

/** «Expires in 7 min»: how long it waits for a decision still. */
export function expiresIn(expiresAt: string, now = Date.now()): string {
  const left = Date.parse(expiresAt) - now;
  return left <= 0 ? "Expired" : left < 60_000 ? "Expires in less than 1 min" : `Expires in ${Math.ceil(left / 60_000)} min`;
}

/** Who decided, in the owner's words. */
const decider = (view: ApprovalView) => !view.decidedBy ? undefined : view.decidedBy.via === "chat" ? "in the chat" : view.decidedBy.via === "policy" ? "without asking (full access)" : view.decidedBy.via === "cli" ? "from the CLI" : "here";

/**
 * One block of what an approval shows, as its chat card shows it (`approvalBlocks`, the one source of both): text,
 * never markup; a value from a bot or a third party on one line or quoted whole, every invisible character as its code.
 */
function Block({ block }: { block: ApprovalBlock }) {
  if (block.kind === "title") return <p className="approval-title"><strong>{block.parts.map((part, at) => ("value" in part ? <span key={at}>{oneLine(part.value)}</span> : <span key={at}>{part.text}</span>))}</strong></p>;
  if (block.kind === "quote") return <blockquote className="approval-quote">{visible(block.text.replace(/\r\n?/g, "\n"))}</blockquote>;
  return (
    <div className="approval-lines">
      {block.lead !== undefined && <p>{oneLine(block.lead)}</p>}
      {block.facts.map((fact, at) => fact.quote
        ? <div key={at}><p>{oneLine(fact.label)}:</p><blockquote className="approval-quote">{visible(fact.value.replace(/\r\n?/g, "\n"))}</blockquote></div>
        : <p key={at}>{oneLine(fact.label)}: {oneLine(fact.value)}</p>)}
    </div>
  );
}

/** What an approval would do, in full, as its card shows it, with its files. */
export function ApprovalBody({ view }: { view: ApprovalView }) {
  return (
    <div className="approval-body">
      {approvalBlocks(view.preview, view.account).map((block, at) => <Block key={at} block={block} />)}
      {view.blobs.map((blob, at) => <p key={`f${at}`} className="hint">File: {oneLine(blob.name ?? "(unnamed)")} ({oneLine(blob.type)}, {blob.size} bytes, sha256 {oneLine(blob.sha256.slice(0, 16))}…)</p>)}
    </div>
  );
}

/** One approval waiting for a decision: what it would do, who asked, when it expires, and its two buttons. */
export function WaitingApproval({ view, onDecided, notify }: { view: ApprovalView; onDecided: () => void; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const card = approvalCard(view.preview, { account: view.account, expiresAt: view.expiresAt });
  const decide = async (decision: "approve" | "deny") => {
    setBusy(true);
    try {
      // On exactly what is shown: its fingerprint goes with the decision, and a change since is refused.
      const answer = await api.decideApproval(view.id, decision, view.fingerprint);
      notify(answer.detail ? `Not done: ${answer.detail}` : decision === "approve" ? `${card.approve}: ${STATE_WORDS[answer.state].toLowerCase()}` : "Denied: nothing is done", answer.detail !== undefined);
      setRefusal(undefined);
      onDecided();
    } catch (error) {
      if (error instanceof SignedOut) return;
      setRefusal((error as Error).message);
      if (error instanceof ApiError && error.status === 409) onDecided();
    } finally {
      setBusy(false);
    }
  };
  // Its card not delivered in the chat: posted again on request; the decision stays here or on that card, taken once.
  const resend = async () => {
    setBusy(true);
    try {
      await api.resendApprovalCard(view.id);
      notify("Its card is being posted again in the chat");
      setRefusal(undefined);
      onDecided();
    } catch (error) {
      if (error instanceof SignedOut) return;
      setRefusal((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="approval" aria-label={`Approval asked by ${view.agentTitle}`}>
      <p className="hint">{view.house} · {view.agentTitle} · {view.providerLabel} · {view.state === "pending" ? expiresIn(view.expiresAt) : STATE_WORDS[view.state]}</p>
      <ApprovalBody view={view} />
      <p className="hint">Fingerprint {view.fingerprint.slice(0, 16)}</p>
      {refusal && <p className="error" role="alert">{refusal}</p>}
      {view.checking && <p className="hint">Checking after Household restarted: you can decide in a moment.</p>}
      {view.state === "pending" && view.card && (
        <p className="hint danger" role="status">
          {asSentence(cardDeliveryWords(view.card))} You can decide it here.{" "}
          {view.card.detail !== undefined && <>{asSentence(`The messenger said: ${oneLine(view.card.detail)}`)}{" "}</>}
          {view.card.resendable ? <button type="button" className="btn small" disabled={busy} onClick={() => void resend()}>Resend card</button>
            : view.card.resendAt !== undefined ? <>Its card can be resent from {new Date(view.card.resendAt).toLocaleTimeString()}.</>
            : view.card.state === "none" ? <>Its card can't be resent.</> : null}
        </p>
      )}
      {view.state === "pending" && !view.checking && (
        <Cluster>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void decide("approve")}>{card.approve}</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void decide("deny")}>{card.deny}</button>
        </Cluster>
      )}
    </article>
  );
}

/** One approval that ended: what it asked, how it ended, who decided. */
export function EndedApproval({ view }: { view: ApprovalView }) {
  const by = decider(view);
  return (
    <article className="approval ended" aria-label={`Approval asked by ${view.agentTitle}, ${STATE_WORDS[view.state].toLowerCase()}`}>
      <p className="hint">{view.house} · {view.agentTitle} · {view.providerLabel} · {STATE_WORDS[view.state]}{by ? ` · decided ${by}` : ""}</p>
      <ApprovalBody view={view} />
      {view.detail && <p className="hint">{asSentence(oneLine(view.detail))}</p>}
    </article>
  );
}

/**
 * The admin's Approvals: what bots asked to do outside that waits for the owner (every workspace's, or one's), soonest
 * expiry first, and the last week's ended ones, automatic changes among them. Reloaded every three seconds. Works
 * whatever the messengers do: nothing here goes through a chat.
 */
export function ApprovalsPage({ houses, workspace, notify, initial }: { houses: WorkspaceView[]; workspace?: string; notify: Notify; initial?: { waiting: ApprovalView[]; recent: ApprovalView[] } }) {
  const [waiting, setWaiting] = useState<ApprovalView[] | undefined>(initial?.waiting);
  const [recent, setRecent] = useState<ApprovalView[] | undefined>(initial?.recent);
  const [unreadable, setUnreadable] = useState(0);
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      const [now, ended] = await Promise.all([api.approvals("waiting", workspace), api.approvals("recent", workspace)]);
      setWaiting(now.approvals);
      setRecent(ended.approvals);
      setUnreadable(now.unreadable);
      setError(undefined);
    } catch (problem) {
      if (!(problem instanceof SignedOut)) setError((problem as Error).message);
    }
  }, [workspace]);
  useEffect(() => {
    if (initial) return;
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load, initial]);
  return (
    <Page title="Approvals">
      <Section hint="Changes your bots asked to make in outside accounts. Approve one here or on its card in the chat: the first decision counts. Nothing on this page goes through a messenger.">
        <Cluster>
          <Link href={approvalsPath()} className={`btn small${workspace ? "" : " primary"}`}>All workspaces</Link>
          {houses.map((house) => <Link key={house.name} href={approvalsPath(house.name)} className={`btn small${workspace === house.name ? " primary" : ""}`}>{house.name}</Link>)}
        </Cluster>
      </Section>
      {error && <p className="error" role="alert">{error}</p>}
      {unreadable > 0 && <p className="hint danger">{unreadable} approval record(s) could not be read: they are never carried out.</p>}
      <Section title="Waiting for you">
        {waiting === undefined ? <p className="hint">Loading…</p> : waiting.length === 0 ? <p className="hint">Nothing waits for your decision.</p> : (
          <Stack>{waiting.map((view) => <WaitingApproval key={view.id} view={view} onDecided={() => void load()} notify={notify} />)}</Stack>
        )}
      </Section>
      <Section title="Last week">
        {recent === undefined ? <p className="hint">Loading…</p> : recent.length === 0 ? <p className="hint">None ended this week.</p> : (
          <Stack>{recent.map((view) => <EndedApproval key={view.id} view={view} />)}</Stack>
        )}
      </Section>
    </Page>
  );
}

/**
 * How many pending approvals each workspace has. A Map: a workspace's name is any name (`constructor` too), never
 * an object's inherited key.
 */
export function waitingCounts(approvals: readonly { house: string; state: string }[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const view of approvals) if (view.state === "pending") counts.set(view.house, (counts.get(view.house) ?? 0) + 1);
  return counts;
}

/** How many approvals wait for a decision, by workspace, read every ten seconds: the counts beside Approvals. */
export function useApprovalsWaiting(enabled: boolean): ReadonlyMap<string, number> {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = async () => {
      try {
        const { approvals } = await api.approvals("waiting");
        if (live) setCounts(waitingCounts(approvals));
      } catch { /* the counts stay as they were */ }
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => { live = false; clearInterval(timer); };
  }, [enabled]);
  return counts;
}
