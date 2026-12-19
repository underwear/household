/** The roles of the subject kinds a daemon reported before agent subjects: a scout run's, a sign-in VM's. */
const LEGACY_ROLES: Readonly<Record<string, string>> = { scout: "scout", household: "utility" };

/**
 * How `house status` names a network subject: `house work`, `agent (scout) work`, `agent (utility) household-auth`.
 * The daemon may be older than the CLI (updated, not yet restarted): it reports scouts and sign-in VMs as `scout` and
 * `household` subjects with their house in `name`, and they read the same.
 */
export function subjectLine(subject: { kind: string; name?: string; house?: string; pet?: string; role?: string }): string {
  const house = subject.house ?? subject.name ?? "?";
  if (subject.kind === "house") return `house ${house}`;
  const role = subject.kind === "agent" ? subject.role : LEGACY_ROLES[subject.kind];
  return role ? `agent (${role}) ${house}` : `${subject.kind} ${house}`;
}
