/**
 * Codex 0.162.1 native presets. Household's host allowlist applies independently to every one. There is no plain
 * sandboxed "Auto": the bot's VM is already its boundary, and Codex's default sandbox (no network, writes only in
 * the workspace) made it ask the person before every call Household's own instructions require (an API call, a
 * file to send, an edit of its instructions). A bot configured as `auto` (or the older `manual`) runs with full
 * access inside its VM.
 */
export const CODEX_MODES = {
  options: [
    { id: "bypassPermissions", label: "Full access inside bot", description: "Runs freely inside the bot; Household still controls allowed hosts." },
    { id: "autoReview", label: "Approve for me", description: "A separate reviewer decides requests to go beyond the workspace, the network and the bot's Household folder." },
    { id: "readOnly", label: "Read-only", description: "Reads files; asks before changes or network access." },
  ],
  default: "bypassPermissions",
  aliases: { auto: "bypassPermissions", manual: "bypassPermissions" },
} as const;

export interface CodexPermissionConfig {
  approvalPolicy: "on-request" | "never";
  sandbox: "workspace-write" | "read-only" | "danger-full-access";
  approvalsReviewer: "user" | "auto_review";
}

export function codexPermissions(mode: string = CODEX_MODES.default): CodexPermissionConfig {
  switch (mode) {
    case "auto":
    case "manual":
    case "bypassPermissions": return { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" };
    case "autoReview": return { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" };
    case "readOnly": return { approvalPolicy: "on-request", sandbox: "read-only", approvalsReviewer: "user" };
    default: throw new Error("Unsupported Codex permission mode");
  }
}

/**
 * What a workspace-write sandbox may do besides the workspace: the network (Household's proxy decides which hosts)
 * and the bot's Household folder (its outbox, inbox files, AGENTS.md), which Household's instructions send it to.
 * Without them every such call goes to the reviewer.
 */
export function codexSandboxArgs(sandbox: CodexPermissionConfig["sandbox"], home: string): string[] {
  if (sandbox !== "workspace-write") return [];
  return ["-c", "sandbox_workspace_write.network_access=true", "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([`${home}/.household`])}`];
}
