import { keptVmLine, leftoverHomeLine, unresolvedHomeLine, type KeptVm } from "../app/deletions";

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
