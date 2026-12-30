import { pluginLine } from "../app/plugin-host";
import { pythonLine } from "../core/plugin";
import type { PluginStatus } from "../app/daemon";
import { keptVmLine, leftoverHomeLine, unresolvedHomeLine, type KeptVm } from "../app/deletions";
import type { HeldWorkspace, PlacementProblem } from "../app/daemon";
import { pausedWords, unavailableLine } from "../core/resource-state";
import { troubleLine, type ProviderTrouble } from "../app/provider-health";
import { signedOutLine, type SignedOutKey } from "../app/agents";
import { undeliveredApprovalsLine, unreadableApprovalsLine } from "../app/approval-routes";
import { strayErrorsLine } from "../app/stray-errors";
import { signinDeletionLine, type SigninDeletion } from "../app/key-deletions";
import { channelProblemLine, type ChannelProblem } from "../core/channels";
import { outboundOverridesLine } from "../core/outbound";

/** The roles of the subject kinds a daemon reported before agent subjects: a scout run's, a sign-in VM's. */
const LEGACY_ROLES: Readonly<Record<string, string>> = { scout: "scout", household: "utility" };

/**
 * How `house status` names a network subject: `house work`, `agent (scout) work`, `agent (utility) household-auth`.
 * The daemon may be older than the CLI (updated, not yet restarted): it reports scouts and sign-in VMs as `scout` and
 * `household` subjects with their house in `name`, and they read the same.
 */
export function subjectLine(subject: { kind: string; name?: string; house?: string; pet?: string; role?: string }): string {
  const house = subject.house ?? subject.name ?? "?";
  if (subject.kind === "house") return `workspace ${house}`;
  const role = subject.kind === "agent" ? subject.role : LEGACY_ROLES[subject.kind];
  return role ? `agent (${role}) ${house}` : `${subject.kind} ${house}`;
}

/** What `house status` says of kept VMs and deletions: one line each, and the records it cannot read. */
export function keptLines(report: { kept?: KeptVm[]; deletionRecords?: { entries: number; broken: boolean }; homeLeftovers?: string[]; unresolvedHomes?: string[] }): string[] {
  const records = report.deletionRecords;
  return [
    ...(report.kept ?? []).map(keptVmLine),
    ...(report.homeLeftovers ?? []).map(leftoverHomeLine),
    ...(report.unresolvedHomes ?? []).map(unresolvedHomeLine),
    ...(records?.broken ? ["the records of what to delete cannot be read: nothing is deleted (house doctor)"] : records?.entries ? [`${records.entries} record(s) of what to delete cannot be read: nothing is deleted for them`] : []),
  ];
}

/** What `house status` says of microsandbox: why the daemon runs no msb command, when it does not (its storage moved). */
export function storageLines(report: { storageMoved?: string }): string[] {
  return report.storageMoved ? [`microsandbox: ${report.storageMoved}`] : [];
}

/**
 * What `house status` says of the bots that do not run as configured: one unavailable (stopped, everything of it kept)
 * with what it needs and why, one on its last working settings with what is wrong, and one kept as it is while its
 * harness is not working.
 */
export function placementLines(report: { unavailable?: PlacementProblem[]; onLast?: PlacementProblem[]; keptBots?: { house: string; pet: string; reason: string }[]; workspacesHeld?: HeldWorkspace[] }): string[] {
  return [
    ...(report.workspacesHeld ?? []).map(({ house, reason }) => `workspace ${house} ${pausedWords(reason)}`),
    // A workspace's agents unavailable for their workspace: said once, for the workspace, above.
    ...(report.unavailable ?? []).filter(({ needs }) => needs !== "workspace").map(({ house, pet, needs, reason }) => unavailableLine(house, pet, needs, reason)),
    ...(report.onLast ?? []).map(({ house, pet, needs, reason }) => `bot ${house}/${pet}: runs on its last working settings: its ${needs} as configured is wrong: ${reason}`),
    ...(report.keptBots ?? []).map(({ house, pet, reason }) => `bot ${house}/${pet}: kept as it is: ${reason} (its VM is left alone, and its messages wait until that works again)`),
  ];
}

/**
 * What `house status` says of the channels Household cannot open as the config has them: each by its workspace and
 * place, its kind (as a plain name only) and why; never a value of its settings.
 */
export function channelLines(report: { channelsUnavailable?: { house: string; channel: number; kind: string; reason: string }[] }): string[] {
  return (report.channelsUnavailable ?? []).map(({ house, channel, kind, reason }) => `channel ${channel} of workspace ${house} (${kind}): not open: ${reason}`);
}

/** What `house status` says of the open channels that do not receive now (`StatusReport.channelProblems`). */
export function channelProblemLines(report: { channelProblems?: ChannelProblem[] }): string[] {
  return (report.channelProblems ?? []).map(channelProblemLine);
}

/**
 * What `house bot send` and `house scout send` say of a message handed over: queued behind what waits, or, its bot
 * unable to run now, kept until it can (no depth: the daemon does not count such a queue).
 */
export function queuedLine(target: string, result: { activity: string; queued?: number; waiting?: true }, who: "bot" | "scout"): string {
  if (result.waiting) return `queued for ${target}: the ${who} can't run right now (\`house status\` says why); it gets this once it can`;
  return `queued for ${target} (${who === "bot" ? "bot is" : "it is"} ${result.activity}, ${result.queued ?? 0} waiting)`;
}

/** What `house status` says of the connectors and bots' tools not working now (`StatusReport.degraded`). */
export function degradedLines(report: { degraded?: ProviderTrouble[] }): string[] {
  return (report.degraded ?? []).map((trouble) => `${troubleLine(trouble)} (the log says more; a reload tries again)`);
}

/** What `house status` says of the sign-in keys its bots run on with no token (`StatusReport.signedOut`). */
export function signedOutLines(report: { signedOut?: SignedOutKey[] }): string[] {
  return (report.signedOut ?? []).map(signedOutLine);
}

/** What `house status` says of approvals: how many wait for the owner, and records that cannot be read. */
export function approvalLines(report: { approvals?: { waiting: number; unreadable: number; undelivered?: number } }): string[] {
  const { waiting = 0, unreadable = 0, undelivered = 0 } = report.approvals ?? {};
  return [
    ...(waiting ? [`approvals: ${waiting} waiting for your decision (house approvals, or Approvals in the admin)`] : []),
    ...(undelivered ? [`approvals: ${undeliveredApprovalsLine(undelivered)}`] : []),
    ...(unreadable ? [`approvals: ${unreadableApprovalsLine(unreadable)} (house doctor)`] : []),
  ];
}

/** What `house status` says of the python3 plugins' programs run with (`StatusReport.python`, `pythonLine`). */
export const pythonLines = (report: { python?: string | null }): string[] => { const line = pythonLine(report.python); return line ? [line] : []; };

/** What `house status` says of the plugins not working, or listening on ports (`StatusReport.plugins`). */
export const pluginLines = (report: { plugins?: PluginStatus[] }): string[] => (report.plugins ?? []).map(pluginLine);

/** What `house status` says of the data the database's migration left as it was (`StatusReport.dataProblems`). */
export function dataLines(report: { dataProblems?: string[]; parked?: string[]; backup?: string[]; strayErrors?: number; outboundOverrides?: string[]; variableClashes?: string[]; downgrade?: string[]; orphanedSourceAccounts?: string[]; signinDeletions?: SigninDeletion[]; connectorRecords?: { problem?: string; warnings: string[]; notes: string[] }; oldScouts?: { notice?: string[]; summary: string } }): string[] {
  const connectors = report.connectorRecords;
  return [...(report.dataProblems ?? []).map((problem) => `data: ${problem} (house doctor)`), ...(report.parked ?? []), ...(report.backup ?? []), ...(report.strayErrors ? [strayErrorsLine(report.strayErrors)] : []), ...(report.outboundOverrides?.length ? [outboundOverridesLine(report.outboundOverrides)] : []),
    ...(report.variableClashes ?? []), ...(report.downgrade ?? []), ...(report.orphanedSourceAccounts ?? []), ...(report.signinDeletions ?? []).map(signinDeletionLine),
    ...(connectors ? [...(connectors.problem ? [connectors.problem] : []), ...connectors.warnings, ...connectors.notes] : []),
    // Earlier releases' scouts: the one-time notice, until the owner dismisses it (house scout legacy --dismiss).
    ...(report.oldScouts?.notice ? [...report.oldScouts.notice, "Dismiss this notice: house scout legacy --dismiss"] : [])];
}
