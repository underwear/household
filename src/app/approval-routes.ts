import { z } from "zod";
import { OPEN_STATES, type ApprovalState, type ApprovalView } from "../core/approval-records";
import type { ApprovalPreview } from "../core/approvals";
import { basisBlobs, type ApprovalStore, type StoredApproval } from "../infra/approval-store";
import type { ApprovalService } from "./approvals";
import type { KeyValueStore } from "../infra/sqlite-store";
import { UNREADABLE_APPROVALS_KEY } from "../infra/sqlite-schema";
import { tabled, type RouteEntry } from "./route-table";

/*
 * The admin's Approvals (p2-design.md §6), for the web and `house approvals` alike: what bots asked to do outside, across
 * workspaces, as the owner is shown it, and their decision on it. One implementation; the CLI reaches it over the
 * control socket. Every decision goes through the approvals' service, on the fingerprint of what was shown.
 */

/** Every request this router answers (`tabled`: nothing else reaches it). */
export const APPROVAL_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/approvals$/ },
  { method: "GET", pattern: /^\/api\/approvals\/[^/]+$/ },
  { method: "POST", pattern: /^\/api\/approvals\/[^/]+\/decision$/ },
  { method: "POST", pattern: /^\/api\/approvals\/[^/]+\/card$/ },
];

/** How many connector writes from before the approvals' table could not become a record (core's third step set them aside). */
export function unreadableApprovalCount(store: Pick<KeyValueStore, "get">): number {
  let kept: unknown;
  try { kept = JSON.parse(store.get(UNREADABLE_APPROVALS_KEY) ?? "[]"); } catch { kept = undefined; }
  return Array.isArray(kept) ? kept.length : 0;
}

/** What `house status` and `house doctor` say of approval records that cannot be read. */
export const unreadableApprovalsLine = (count: number): string =>
  `${count} approval record(s) could not be read: they are never carried out, and Household runs without them`;

/** What `house status` and `house doctor` say of waiting approvals with no card confirmed up in a chat. */
export const undeliveredApprovalsLine = (count: number): string =>
  `${count} waiting with no card delivered in a chat: decide in Approvals in the admin or with house approvals (each says whether its card can be resent)`;

/** How long an ended approval stays among the recent ones. */
export const RECENT_MS = 7 * 86400_000;

/** The approvals as listed: those asked for (waiting, or under way), or recent ones; how many wait; how many cannot be read. */
export interface ApprovalsView {
  approvals: ApprovalView[];
  /** Waiting for a decision now, in the workspace asked for (or every one). */
  waiting: number;
  /** Records that cannot be read: never carried out (`house doctor` says so). */
  unreadable: number;
}

/** What a decision came to: the record's state now (and why it ended, when a check after the decision ended it). */
export interface DecisionView { state: ApprovalState; detail?: string }

/** A resend of a waiting change's card (`POST /api/approvals/:id/card`): a fresh card is being posted. */
export interface CardResendView { resent: true }

export interface ApprovalRoutesDeps {
  store: Pick<ApprovalStore, "list" | "get" | "unreadable">;
  service: Pick<ApprovalService, "decide"> & Partial<Pick<ApprovalService, "isChecking" | "cardDelivery" | "resendCard">>;
  /** What the owner is shown of a record: its provider's words (undefined: a provider that does not say). */
  preview(record: StoredApproval): ApprovalPreview | undefined;
  /** A provider's name for the owner ("Email"). */
  label(provider: string): string;
  /** How a record ended in its provider's words, when its state and detail don't say it all (an email sent, its copy in Sent not confirmed). */
  ending?(record: StoredApproval): string | undefined;
  /** A bot's title as the owner set it. */
  title(house: string, agent: string): string;
  /** Records set aside before they were records (an old store's entries that could not move). */
  setAside(): number;
  now?: () => number;
}

/** Which surface asks: the admin (a signed-in browser) or the CLI (the control socket). */
export type Surface = "admin" | "cli";

const decisionBody = z.strictObject({ decision: z.enum(["approve", "deny"]), fingerprint: z.string().max(128) });
const iso = (at: number) => new Date(at).toISOString();

export function approvalRoutes(deps: ApprovalRoutesDeps) {
  const now = deps.now ?? Date.now;
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  const viewOf = (record: StoredApproval): ApprovalView => {
    const label = deps.label(record.provider);
    const detail = deps.ending?.(record) ?? record.detail;
    return {
      id: record.id, provider: record.provider, providerLabel: label, operation: record.operation, house: record.house, agent: record.agent,
      agentTitle: deps.title(record.house, record.agent), account: record.account, policy: record.policy,
      preview: deps.preview(record) ?? { kind: "change", where: label, action: record.operation, shown: [] },
      blobs: basisBlobs(record), fingerprint: record.fingerprint, state: record.state, ...(detail !== undefined ? { detail } : {}),
      // Kept by the start and not yet checked against who runs now: shown, not decidable yet.
      ...(deps.service.isChecking?.(record.id) ? { checking: true as const } : {}),
      // Waiting with no card up in a chat: where its card stands, apart from its decision.
      ...(() => { const card = deps.service.cardDelivery?.(record); return card ? { card } : {}; })(),
      ...(record.decidedBy !== undefined ? { decidedBy: record.decidedBy } : {}),
      createdAt: iso(record.createdAt), expiresAt: iso(record.expiresAt),
      ...(record.decidedAt !== undefined ? { decidedAt: iso(record.decidedAt) } : {}), ...(record.endedAt !== undefined ? { endedAt: iso(record.endedAt) } : {}),
    };
  };
  /** Asked for and not over: waiting for a decision, or claimed and under way (a record still prepared is not shown yet). */
  const asked = (record: StoredApproval) => record.state === "pending" || record.state === "executing";
  const ended = (record: StoredApproval) => !OPEN_STATES.includes(record.state) && now() - (record.endedAt ?? record.updatedAt) <= RECENT_MS;
  const answer = (surface: Surface) => tabled(APPROVAL_ROUTES, async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const [, , , rawId, action] = url.pathname.split("/");
    if (rawId === undefined) {
      const house = url.searchParams.get("house") ?? url.searchParams.get("workspace") ?? undefined;
      const which = url.searchParams.get("state") ?? "waiting";
      if (which !== "waiting" && which !== "recent") return json({ error: "state is waiting or recent" }, 400);
      const records = deps.store.list(house ? { house } : {});
      const shown = which === "waiting"
        ? records.filter(asked).sort((a, b) => a.expiresAt - b.expiresAt)
        : records.filter(ended).sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
      return json({ approvals: shown.map(viewOf), waiting: records.filter((record) => record.state === "pending").length, unreadable: deps.store.unreadable().length + deps.setAside() } satisfies ApprovalsView);
    }
    let id: string;
    try { id = decodeURIComponent(rawId); } catch { return json({ error: "no such approval" }, 404); }
    const record = deps.store.get(id);
    if (!record) return json({ error: "no such approval" }, 404);
    if (action === undefined) return json(viewOf(record));
    // A fresh card for one whose card is not up: posted again, never decided by it (it runs once, whatever decides it).
    if (action === "card") {
      const resent = deps.service.resendCard?.(id) ?? { refused: "Cards can't be resent in this Household" };
      return "refused" in resent ? json({ error: resent.refused }, 409) : json({ resent: true } satisfies CardResendView, 202);
    }
    let body: unknown;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
    const parsed = decisionBody.safeParse(body);
    if (!parsed.success) return json({ error: "Choose approve or deny, with the fingerprint of what you were shown" }, 400);
    const result = await deps.service.decide(id, parsed.data.decision, { via: surface, fingerprint: parsed.data.fingerprint });
    if ("refused" in result) return json({ error: result.words, refused: result.refused, closed: result.closed }, 409);
    const after = deps.store.get(id)!;
    return json({ state: after.state, ...("ended" in result ? { detail: result.detail } : {}) } satisfies DecisionView);
  });
  const routers = { admin: answer("admin"), cli: answer("cli") };
  /** Its answer for `request` from `surface` (a decision says which), or undefined when it is not one of its paths. */
  return Object.assign((request: Request, surface: Surface = "admin") => routers[surface](request), { routes: APPROVAL_ROUTES });
}
