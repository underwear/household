import { cardDeliveryWords, cardResendWords, type ApprovalView } from "../core/approval-records";
import { approvalBlocks, approvalCard, oneLine, visible } from "../core/approvals";
import { HouseholdError } from "../core/errors";
import type { ApprovalsView, CardResendView, DecisionView } from "../app/approval-routes";
import type { Paths } from "../infra/paths";
import { api } from "./commands";
import { noSuchForm, UsageError } from "./usage";
import { say } from "./print";

/*
 * The admin's Approvals from the CLI: what bots asked to do outside, across workspaces, and the owner's decision on it,
 * through the daemon's own routes (`/api/approvals…`, over the control socket). Approving takes the fingerprint
 * `show` prints (its 16 characters exactly) or the whole one the API returns (64): the decision is taken
 * on exactly what was shown. A denial takes none, and is checked on one given the same way.
 */

export const APPROVALS_USAGE = `  house approvals [--workspace <workspace>] [--all]
                                 changes bots asked to make outside that wait for your decision (every workspace's, or
                                 one's); --all adds the last week's ended ones
  house approvals show <id>      one in full: what it would do, as its card shows it, and its fingerprint
  house approvals approve <id> --fingerprint <fingerprint>
                                 approve it: the fingerprint \`show\` printed, or the full one the API returns (it is
                                 refused if what it would do changed)
  house approvals deny <id> [--fingerprint <fingerprint>]
                                 deny it: nothing is done
  house approvals resend <id>    post its card in the chat again, when it was not delivered (it still runs at most once)`;

export interface ApprovalValues {
  house?: string;
  all?: boolean;
  fingerprint?: string;
}

const enc = encodeURIComponent;
/** The fingerprint as shown: its first 16 hex digits (what `approve` takes back; the daemon checks the whole). */
export const shortFingerprint = (fingerprint: string) => fingerprint.slice(0, 16);
/** An approval as listed: its id's first 8 characters (what the commands take back). */
const shortId = (id: string) => id.slice(0, 8);

const STATE_WORDS: Record<ApprovalView["state"], string> = {
  preparing: "being prepared", pending: "waiting for your decision", executing: "being carried out", done: "done", failed: "failed: nothing was done",
  unknown: "may have happened: check the account", denied: "denied", cancelled: "cancelled: nothing was done", expired: "expired: nothing was done",
};

/** «in 7 min», «now»: how long it waits for a decision still. */
function expiresIn(view: ApprovalView, now: number): string {
  const left = Date.parse(view.expiresAt) - now;
  return left <= 0 ? "expired" : left < 60_000 ? "expires in less than 1 min" : `expires in ${Math.ceil(left / 60_000)} min`;
}

/** Who asked, as the owner knows them: the workspace and the bot's title. */
const who = (view: ApprovalView) => `${view.house}/${view.agentTitle}${view.agentTitle.toLowerCase() === view.agent ? "" : ` (${view.agent})`}`;

/** Its card's title, on one line: what is asked. */
function headline(view: ApprovalView): string {
  const [title] = approvalBlocks(view.preview, view.account);
  return title?.kind === "title" ? title.parts.map((part) => ("value" in part ? oneLine(part.value) : part.text)).join("") : view.operation;
}

/** Where one stands, in a word, before the reason it gives (which says what was done itself). */
const STATE_WORD: Record<ApprovalView["state"], string> = {
  preparing: "being prepared", pending: "waiting", executing: "being carried out", done: "done", failed: "failed",
  unknown: "may have happened", denied: "denied", cancelled: "cancelled", expired: "expired",
};

/** One line of `house approvals`: one that is not waiting says why it ended when its record does (its connection disconnected). */
export function approvalLine(view: ApprovalView, now = Date.now()): string {
  const when = view.state === "pending" ? `${expiresIn(view, now)}${view.card ? " · card not delivered" : ""}` : view.detail ? `${STATE_WORD[view.state]}: ${oneLine(view.detail)}` : STATE_WORDS[view.state];
  return `${shortId(view.id)}  ${who(view)}  ${view.providerLabel}  ${oneLine(headline(view))}  ${when}`;
}

/**
 * An approval in full, as its card shows it, in plain text: its blocks (a quote's lines each under «> », every invisible
 * character shown as its code), then where it stands, its fingerprint and what to type to decide.
 */
export function approvalText(view: ApprovalView, now = Date.now()): string[] {
  const lines: string[] = [];
  for (const block of approvalBlocks(view.preview, view.account)) {
    if (block.kind === "title") lines.push(block.parts.map((part) => ("value" in part ? oneLine(part.value) : part.text)).join(""));
    else if (block.kind === "quote") lines.push(...visible(block.text.replace(/\r\n?/g, "\n")).split("\n").map((line) => `> ${line}`));
    else {
      if (block.lead !== undefined) lines.push(oneLine(block.lead));
      for (const fact of block.facts) {
        if (fact.quote) lines.push(`${oneLine(fact.label)}:`, ...visible(fact.value.replace(/\r\n?/g, "\n")).split("\n").map((line) => `> ${line}`));
        else lines.push(`${oneLine(fact.label)}: ${oneLine(fact.value)}`);
      }
    }
    lines.push("");
  }
  for (const blob of view.blobs) lines.push(`file: ${oneLine(blob.name ?? "(unnamed)")} (${oneLine(blob.type)}, ${blob.size} bytes, sha256 ${oneLine(blob.sha256.slice(0, 16))}…)`);
  lines.push(
    `id: ${view.id}`,
    `asked by: ${who(view)}  through ${view.providerLabel}  (${view.policy === "auto" ? "made without asking" : "ask me first"})`,
    `state: ${STATE_WORDS[view.state]}${view.state === "pending" ? `, ${expiresIn(view, now)}` : ""}${view.checking ? " (checking after Household restarted: decide in a moment)" : ""}${view.detail ? ` (${oneLine(view.detail)})` : ""}`,
    ...(view.decidedBy ? [`decided: ${view.decidedBy.via === "chat" ? "in the chat" : view.decidedBy.via === "policy" ? "by the connection's access (full access)" : view.decidedBy.via === "cli" ? "from the CLI" : "in the admin"}`] : []),
    // Its card not up in a chat: said apart from its state, which it does not change.
    ...(view.state === "pending" && view.card ? [
      `card: ${cardDeliveryWords(view.card)}; ${cardResendWords(view.card, `house approvals resend ${shortId(view.id)}`)}`,
      ...(view.card.detail !== undefined ? [`card detail: ${oneLine(view.card.detail)}`] : []),
    ] : []),
  );
  if (view.state === "pending") {
    const card = approvalCard(view.preview, { account: view.account, expiresAt: view.expiresAt, now });
    lines.push(
      `fingerprint: ${shortFingerprint(view.fingerprint)}`,
      "",
      `${card.approve}: house approvals approve ${shortId(view.id)} --fingerprint ${shortFingerprint(view.fingerprint)}`,
      `${card.deny}: house approvals deny ${shortId(view.id)}`,
    );
  }
  return lines;
}

/** The approval an id (or its first characters, at least 6) names, among the waiting and recent ones. */
async function find(paths: Paths, id: string): Promise<ApprovalView> {
  if (id.length < 6) throw new UsageError(`${oneLine(id)} is too short for an approval's id: give at least 6 of its characters (the 8 \`house approvals\` lists will do)`);
  const [waiting, recent] = await Promise.all(["waiting", "recent"].map((state) => api<ApprovalsView>(paths, "GET", `/api/approvals?state=${state}`)));
  const found = [...waiting!.approvals, ...recent!.approvals].filter((each) => each.id.startsWith(id));
  if (found.length === 0) throw new HouseholdError(`no approval ${id}: \`house approvals --all\` lists them`);
  if (found.length > 1) throw new HouseholdError(`${id} names more than one approval: give more of its id`);
  return api<ApprovalView>(paths, "GET", `/api/approvals/${enc(found[0]!.id)}`);
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runApprovals(paths: Paths, command: string | undefined, args: string[], values: ApprovalValues): Promise<boolean> {
  if (command !== "approvals") return false;
  const [verb, id, ...rest] = args;
  if (verb === undefined) {
    const query = (state: string) => `/api/approvals?state=${state}${values.house ? `&house=${enc(values.house)}` : ""}`;
    const waiting = await api<ApprovalsView>(paths, "GET", query("waiting"));
    if (waiting.approvals.length === 0) say(values.house ? `nothing waits for your decision in ${values.house}` : "nothing waits for your decision");
    for (const view of waiting.approvals) say(approvalLine(view));
    if (values.all) {
      const recent = await api<ApprovalsView>(paths, "GET", query("recent"));
      say(recent.approvals.length ? "ended in the last week:" : "none ended in the last week");
      for (const view of recent.approvals) say(`  ${approvalLine(view)}`);
    }
    if (waiting.unreadable) say(`(${waiting.unreadable} approval record(s) could not be read: house doctor)`);
    return true;
  }
  if (verb === "show" && id && rest.length === 0) {
    for (const line of approvalText(await find(paths, id))) say(line);
    return true;
  }
  if ((verb === "approve" || verb === "deny") && id && rest.length === 0) {
    const given = values.fingerprint?.trim().toLowerCase();
    // Said first, whatever the id: what is missing is the fingerprint, and where it comes from.
    if (verb === "approve" && !given) throw new UsageError(`approving takes the fingerprint of what you were shown: \`house approvals show ${oneLine(id)}\` prints it; then \`house approvals approve ${oneLine(id)} --fingerprint <fingerprint>\``);
    const view = await find(paths, id);
    if (given) {
      // The 16 characters shown, or the whole one, exactly: a shorter prefix would decide what was never compared in full.
      if (given.length !== 16 && given.length !== 64) throw new UsageError(`the fingerprint is the 16 characters house approvals show ${shortId(view.id)} printed, or the full 64 the API returns`);
      if (given.length === 16 ? !view.fingerprint.startsWith(given) : view.fingerprint !== given) throw new HouseholdError(`it changed since you saw it (its fingerprint is not ${oneLine(given)}): look at it again with house approvals show ${shortId(view.id)}`);
    }
    const answer = await api<DecisionView>(paths, "POST", `/api/approvals/${enc(view.id)}/decision`, { decision: verb, fingerprint: view.fingerprint });
    say(`${shortId(view.id)}: ${STATE_WORDS[answer.state]}${answer.detail ? ` (${oneLine(answer.detail)})` : ""}`);
    return true;
  }
  if (verb === "resend" && id && rest.length === 0) {
    const view = await find(paths, id);
    await api<CardResendView>(paths, "POST", `/api/approvals/${enc(view.id)}/card`, {});
    say(`${shortId(view.id)}: its card is being posted again in the chat; it is still decided once, here or there`);
    return true;
  }
  // One line naming the command (and its verb), as every usage error: never the usage itself, escaped onto one line.
  throw noSuchForm("approvals", args, APPROVALS_USAGE);
}
