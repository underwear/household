import type { DialogAnswer, DialogQuestion, PluginLib } from "../../plugin-api/index.ts";
import { DIALOG_LIMITS } from "./household.ts";
import { codexPackets } from "./packets.ts";

const USER_INPUT = ["item/tool/requestUserInput", "tool/requestUserInput"];

/** How Codex's dialogs are read and answered (`HarnessDriver.dialogs`), their packets read with `z` (`lib.z`). */
export function codexDialogs(z: PluginLib["z"]) {
  const { fields, list, packet, raw, text } = codexPackets(z);
  /** `isSecret` is tested for truth: anything truthy keeps the question off the chat. */
  const question = fields({ id: text, isSecret: raw, question: text, options: list(fields({ label: text, description: text })) });
  const request = packet(fields({
    itemId: text, command: text, reason: text, grantRoot: text,
    permissions: fields({
      network: fields({ enabled: raw }),
      fileSystem: fields({ read: list(text), write: list(text), entries: list(fields({ access: text, path: raw })) }),
    }),
    questions: list(question),
  }));
  /** What an answer copies back: the requested permissions intact, and the questions' ids. */
  const answered = packet(fields({ permissions: fields({ network: raw, fileSystem: raw }), questions: list(fields({ id: text })) }));

  /** App-server requests forwarded intact by the in-container bridge. */
  function askOf(payload: unknown): DialogQuestion | undefined {
    const { id, method, params } = request.parse(payload);
    if (id === undefined) return undefined;
    if (method === "item/commandExecution/requestApproval") {
      return { kind: "permission", tool: "command", detail: params.command || "Run a command", ...(params.reason ? { about: params.reason } : {}), input: params.itemId };
    }
    if (method === "item/fileChange/requestApproval") {
      return { kind: "permission", tool: "file changes", detail: params.grantRoot || params.reason || "Apply file changes", input: params.itemId };
    }
    if (method === "item/permissions/requestApproval") {
      const { network, fileSystem: fs } = params.permissions;
      const details = [network.enabled === true ? "network access" : "",
        ...fs.read.map(path => `read ${path}`), ...fs.write.map(path => `write ${path}`),
        ...fs.entries.map(e => `${e.access} ${JSON.stringify(e.path)}`)].filter(Boolean);
      return { kind: "permission", tool: "additional permissions", detail: `For this turn: ${details.join("; ") || "additional sandbox permissions"}`, ...(params.reason ? { about: params.reason } : {}), input: params.itemId };
    }
    if (!USER_INPUT.includes(method)) return undefined;
    const questions = params.questions;
    const valid = questions.length > 0 && questions.length <= DIALOG_LIMITS.questions && questions.every(q =>
      q.id && !q.isSecret && q.question.trim() && q.question.length <= DIALOG_LIMITS.text &&
      q.options.length > 0 && q.options.length <= DIALOG_LIMITS.options && q.options.every(o =>
        o.label.trim() && o.label.length <= DIALOG_LIMITS.label && o.description.length <= DIALOG_LIMITS.description));
    if (!valid || new Set(questions.map(q => q.id)).size !== questions.length) return undefined;
    return { kind: "questions", input: params.itemId, questions: questions.map(q => ({ text: q.question, multiSelect: false,
      options: q.options.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
    })) };
  }

  /** Answers grant only this call, never a session, execpolicy or network amendment. */
  function answerFor(payload: unknown, answer: DialogAnswer): object {
    const { method, params } = answered.parse(payload);
    if (method === "item/permissions/requestApproval") {
      const requested = params.permissions;
      const allow = answer.kind === "allow" || answer.kind === "approve";
      return { permissions: allow ? { ...(requested.network ? { network: requested.network } : {}), ...(requested.fileSystem ? { fileSystem: requested.fileSystem } : {}) } : {}, scope: "turn" };
    }
    if (!USER_INPUT.includes(method)) return { decision: answer.kind === "allow" || answer.kind === "approve" ? "accept" : answer.kind === "stopped" ? "cancel" : "decline" };
    const answers = answer.kind === "answers" || answer.kind === "timeout" ? answer.answers : [];
    return { answers: Object.fromEntries(params.questions.map((q, i) => {
      const given = answers[i];
      return [q.id, { answers: given ? "text" in given ? [given.text] : given.chosen : ["No answer was provided. Continue where possible without it."] }];
    })) };
  }

  return { askOf, answerFor };
}
