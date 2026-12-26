import type { AgentEvent, DialogQuestion, PluginLib, ToolAction, z as Z } from "../../plugin-api/index.ts";
import { MCP_SERVER } from "./household.ts";
import { codexPackets } from "./packets.ts";

const short = (value: string) => Array.from(value).slice(0, 160).join("");
const closed = { kind: "dialog-closed" } as const;
const REVIEW_ACTION: Record<string, string> = { command: "command", execve: "command", writeStdin: "terminal input", applyPatch: "file changes", networkAccess: "network access", mcpToolCall: "tool call", requestPermissions: "extra permissions" };

/**
 * How the packets Codex's bridge forwards become Household's events (`HarnessDriver.translate`), read with `z`
 * (`lib.z`); a dialog in one is read by `askOf`.
 */
export function codexTranslation(z: PluginLib["z"], askOf: (payload: unknown) => DialogQuestion | undefined) {
  const { fields, list, packet, raw, text } = codexPackets(z);

  const commandAction = fields({ type: text, path: text, query: text });
  /** A thread item, as far as progress reads it. `exitCode` and `error` are tested for presence, as Codex leaves them null. */
  const item = fields({
    type: text, id: text, command: text, commandActions: list(commandAction),
    // Not a list at all: the files are named "files".
    changes: z.array(fields({ path: text })).optional().catch(undefined),
    server: text, tool: text, query: text, prompt: text, model: text,
    content: list(fields({ type: text, text })),
    durationMs: z.number().optional().catch(undefined), exitCode: raw, status: text, error: raw,
  });
  /** The params of every notification translated here; each reads its own. */
  const notification = packet(fields({
    turnId: text, item,
    // An automatic review.
    reviewId: text, targetItemId: text, review: fields({ status: text }), action: fields({ type: text }),
    // household/sessionStarted, which the bridge writes itself.
    model: text, continues: raw,
    // turn/completed, with the last message the bridge adds.
    turn: fields({ id: text, status: text, error: fields({ message: text }) }), lastMessage: text,
  }));
  type Notification = Z.infer<typeof notification>;

  /** Never copy the raw reviewer rationale or action input into progress. */
  function reviewEvents({ method, params: p }: Notification): AgentEvent[] | undefined {
    if (!["item/autoApprovalReview/started", "item/autoApprovalReview/completed"].includes(method)) return undefined;
    if (!p.reviewId) return [];
    const status = method.endsWith("/started") ? "inProgress" : p.review.status;
    if (!["inProgress", "approved", "denied", "timedOut", "aborted"].includes(status)) return [];
    // Native targetItemId identifies the reviewed item. Network reviews deliberately have no target.
    // Do not guess from the last command, action input, or the review id itself.
    return [{ kind: "tool-review", review: p.reviewId,
      ...(p.targetItemId ? { call: p.targetItemId } : {}),
      ...(p.turnId ? { turn: p.turnId } : {}),
      status: status as Extract<AgentEvent, { kind: "tool-review" }>["status"],
      scope: REVIEW_ACTION[p.action.type] ?? "action" }];
  }

  function toolOf(item: Notification["params"]["item"]): { tool: string; summary: string; action: ToolAction; internal?: true } | undefined {
    switch (item.type) {
      case "commandExecution": {
        const [first = commandAction.parse(undefined)] = item.commandActions;
        const kind = first.type === "read" ? "read" : first.type === "search" || first.type === "listFiles" ? "search" : "run";
        return { tool: "command", summary: short(item.command), action: { kind, target: short(first.path || first.query || item.command) } };
      }
      case "fileChange": {
        const paths = item.changes ? item.changes.map(c => c.path).join(", ") : "files";
        return { tool: "file changes", summary: short(paths), action: { kind: "edit", target: short(paths) } };
      }
      case "mcpToolCall": return { tool: `${item.server}.${item.tool}`, summary: short(item.tool), action: { kind: "other", target: item.tool }, ...(item.server === MCP_SERVER ? { internal: true as const } : {}) };
      case "dynamicToolCall": return { tool: item.tool, summary: short(item.tool), action: { kind: "other", target: item.tool } };
      case "webSearch": return { tool: "web search", summary: short(item.query), action: { kind: "search", target: short(item.query) } };
      case "collabAgentToolCall": return { tool: item.tool, summary: short(item.prompt), action: { kind: "delegate", target: item.model } };
      default: return undefined;
    }
  }

  /** Only selected app-server events cross the adapter boundary. */
  function translatePacket(payload: unknown): AgentEvent[] {
    const read = notification.parse(payload), { method, params: p } = read, item = p.item;
    const review = reviewEvents(read);
    if (review) return review;
    const turn = p.turnId ? { turn: p.turnId } : {};
    const dialog = askOf(payload);
    if (dialog) return [{ kind: "dialog-opened", dialog: dialog.kind === "questions" ? "question" : "permission", summary: dialog.kind === "questions" ? short(dialog.questions.map(q => q.text).join(" / ")) : short(dialog.kind === "permission" ? dialog.detail : dialog.plan), ...(dialog.input ? { input: dialog.input } : {}) }];
    switch (method) {
      case "household/sessionStarted": return [closed, { kind: "session-started", model: p.model, ...(p.continues ? { continues: true as const } : {}) }];
      case "item/started": {
        if (item.type === "userMessage") return [closed, { kind: "prompt-accepted", text: item.content.filter(part => part.type === "text").map(part => part.text).join("\n"), ...turn }];
        const tool = toolOf(item);
        return tool ? [{ kind: "tool-started", ...tool, ...turn, call: item.id, input: item.id }] : [];
      }
      case "thread/compacted": return [{ kind: "session-started", continues: true }];
      case "item/completed": {
        if (item.type === "contextCompaction") return [{ kind: "session-started", continues: true }];
        const tool = toolOf(item);
        return tool ? [closed, { kind: "tool-finished", tool: tool.tool, ...turn, call: item.id, ...(item.durationMs !== undefined ? { ms: item.durationMs } : {}), ...((item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0) || item.status === "failed" || item.error ? { failed: true } : {}), ...(item.type === "mcpToolCall" && item.server === MCP_SERVER ? { household: true as const } : {}) }] : [];
      }
      case "turn/completed": {
        const completed = p.turn;
        return completed.status === "failed" ? [closed, { kind: "turn-failed", turn: completed.id, error: short(completed.error.message || "Codex turn failed") }] : [closed, { kind: "turn-finished", turn: completed.id, text: p.lastMessage }];
      }
      case "household/failed": return [closed, { kind: "turn-failed", scope: "session", error: "Codex bridge disconnected" }];
      default: return [];
    }
  }

  return translatePacket;
}
