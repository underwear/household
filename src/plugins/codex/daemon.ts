import { z } from "zod";
import { keyProblemOf, withEnvNames, type AgentAdapter, type Exec, type ExecMark, type KeyKindSpec, type SourceUse } from "../../core/agent";
import { acceptsCodexModel, acceptsCodexReasoningEffort, codexFallbackModel } from "./image/models";
import { createPlaceholderJwt, isPlaceholderJwt, SUBSCRIPTION_MARKER } from "../../agent-adapters/codex-app-server/auth";
import { answerFor, askOf } from "./dialogs";
import { translatePacket } from "./translate";
import { CODEX_MODES } from "./image/modes";

const CHATGPT = { host: "chatgpt.com", port: 443 };
const OPENAI_API = { host: "api.openai.com", port: 443 };
export const PLACEHOLDER_API_KEY = "sk-household-codex-placeholder-not-a-real-key";
/** An OpenAI API key: its placeholder, and the entrypoint told to log in with one (`HOUSEHOLD_CODEX_AUTH`, a fixed literal). */
const KEY_KINDS: KeyKindSpec[] = [{ provider: "openai", kind: "API key", match: { prefix: "sk-", minLength: 11 }, env: { HOUSEHOLD_CODEX_AUTH: "apiKey", HOUSEHOLD_CODEX_TOKEN: PLACEHOLDER_API_KEY }, wire: [{ target: OPENAI_API, header: "authorization", prefix: "Bearer " }], help: "an OpenAI API key" }];
/** A ChatGPT subscription signed in through Household (`codex-chatgpt:`): its account and a placeholder token naming it. */
const SUBSCRIPTION_USE: SourceUse = {
  source: "codex-chatgpt", marker: SUBSCRIPTION_MARKER, kind: "subscription", accountConnectors: true, withoutToken: "refuse",
  env: (account) => ({ HOUSEHOLD_CODEX_ACCOUNT: account, HOUSEHOLD_CODEX_TOKEN: createPlaceholderJwt(account) }),
  wire: [{ target: CHATGPT, header: "authorization", prefix: "Bearer " }],
};
const CONTROL = ["bun", "/etc/household/control.ts"];
/** The bridge's control replies. One that doesn't match its schema is read as no reply, as one that is not JSON. */
const statusReply = z.object({ ready: z.boolean(), busy: z.boolean().optional(), dialog: z.boolean().optional(), failure: z.string().optional() });
const modelsReply = z.object({
  authType: z.string(), accountId: z.string().nullish(),
  models: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string(), description: z.string() })).optional(), defaultReasoningEffort: z.string().optional() })),
});
const sendReply = z.object({ sent: z.boolean() });
const interruptReply = z.object({ status: z.string() });
function reply<T extends z.ZodType>(output: string, schema: T): z.infer<T> | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return undefined; }
  const result = schema.safeParse(parsed);
  return result.success ? result.data : undefined;
}
async function control<T extends z.ZodType>(exec: Exec, action: string, schema: T, body?: unknown, mark?: ExecMark): Promise<z.infer<T> | undefined> {
  const result = await exec([...CONTROL, action], body === undefined ? undefined : JSON.stringify(body), undefined, mark);
  return result.ok ? reply(result.output, schema) : undefined;
}

export const codexAppServer: AgentAdapter = withEnvNames<Omit<AgentAdapter, "envNames">>({
  name: "codex-app-server",
  label: "Codex",
  description: "OpenAI's agent. Runs on a ChatGPT subscription or an OpenAI API key.",
  setup: [{
    provider: "openai", label: "ChatGPT / OpenAI",
    description: "Your bots run Codex. A ChatGPT Plus or Pro subscription, or an OpenAI API key.",
    keys: [{
      id: "openai-api", name: "openai",
      label: "OpenAI API key", description: "Pay per use, billed by OpenAI.",
      steps: [
        "Open [API keys on the OpenAI Platform](https://platform.openai.com/api-keys) and sign in.",
        "Press **Create new secret key** and name it, for example “Household”.",
        "Copy the key (`sk-…`) and paste it here. The Platform shows it only once.",
      ],
      field: "API key", placeholder: "sk-proj-…", prefix: "sk-", wrong: "That does not look like an OpenAI API key (sk-…).",
    }],
  }],
  imageContext: `${import.meta.dir}/image`,
  workspaceInstructionsFile: "AGENTS.md",
  instructionOverrides: ["AGENTS.override.md"],
  formerInstructionsFiles: [".codex/AGENTS.md"],
  skillsDirectory: ".agents/skills",
  workspaceSkillsDirectory: ".agents/skills",
  home: "/home/agent",
  // The picker's list when no account catalog is at hand: the pinned Codex's offline GPT-6 models, the default first.
  models: ["gpt-6.1-terra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"],
  acceptsModel: acceptsCodexModel,
  modelOptions: codexFallbackModel,
  acceptsReasoningEffort: acceptsCodexReasoningEffort,
  async listModels(exec, key) {
    const catalog = await control(exec, "models", modelsReply);
    const account = key.account;
    const expected = account ? "chatgpt" : "apiKey";
    if (key.provider !== "openai" || !catalog || catalog.authType !== expected || (account && catalog.accountId !== account)) {
      throw new Error("Codex model discovery is unavailable for this account");
    }
    return catalog.models;
  },
  defaultModel: "gpt-6.1-terra",
  modes: CODEX_MODES,
  providers: ["openai"],
  keys: KEY_KINDS,
  accepts: [SUBSCRIPTION_USE],
  keyProblem: keyProblemOf({ label: "Codex", keys: KEY_KINDS }, [{ source: SUBSCRIPTION_USE.source, label: SUBSCRIPTION_MARKER.label }]),
  reservedEnv: ["OPENAI_", "CODEX_"],
  // A subscription's placeholder names its account, so it is no value its key kinds take: told apart by its signature.
  isPlaceholder: isPlaceholderJwt,
  credentialHeaders: [{ target: CHATGPT, headers: ["authorization", "x-api-key"] }, { target: OPENAI_API, headers: ["authorization", "x-api-key"] }],
  settings: [{
    key: "chatgptApps",
    label: "ChatGPT apps",
    description: "The bot and its sideworkers use the apps connected in the ChatGPT account its key signed in to (Drive, GitHub…), as that account. Scouts never do.",
    checkbox: true,
    petOnly: true,
    needsAccountConnectors: true,
    options: [{ id: "true", label: "Enabled" }, { id: "false", label: "Disabled" }],
    defaultLabel: "disabled",
  }],
  env: ({ caCertPath, eventsUrl, mcpUrl, instructions, model, mode, reasoningEffort, settings, home, workspace, scout }) => ({
    HOUSEHOLD_CODEX_APPS: !scout && settings?.chatgptApps === "true" ? "true" : "false",
    ...(home === undefined ? {} : { HOME: home }),
    ...(workspace === undefined ? {} : { HOUSEHOLD_WORKSPACE: workspace }), CODEX_CA_CERTIFICATE: caCertPath, NODE_EXTRA_CA_CERTS: caCertPath,
    HOUSEHOLD_EVENTS_URL: eventsUrl, HOUSEHOLD_MCP_URL: mcpUrl, HOUSEHOLD_INSTRUCTIONS: instructions, HOUSEHOLD_MODEL: model, ...(reasoningEffort === undefined ? {} : { HOUSEHOLD_REASONING_EFFORT: reasoningEffort }), HOUSEHOLD_PERMISSION_MODE: mode ?? CODEX_MODES.default }),
  async isReady(exec) {
    const state = await control(exec, "status", statusReply);
    return { ready: state?.ready === true, ...(state?.failure ? { output: state.failure } : {}) };
  },
  async isIdle(exec) {
    const state = await control(exec, "status", statusReply);
    return state?.ready === true && state.busy === false && state.dialog === false;
  },
  translate: translatePacket,
  dialogs: { ask: askOf, answer: answerFor },
  async send(exec, text, canSubmit) {
    if (!canSubmit()) return { status: "refused", reason: "a dialog is open" };
    const state = await control(exec, "status", statusReply);
    if (!state?.ready || state.dialog) return { status: "refused", reason: "Codex is not ready for input" };
    if (!canSubmit()) return { status: "refused", reason: "a dialog opened" };
    // The one command that types: one refused before it ran (a backup's freeze) typed nothing, and core keeps the message.
    const result = await control(exec, "send", sendReply, { text }, { writes: true });
    if (!result) return { status: "stuck", reason: "Codex did not acknowledge the input" };
    return result.sent ? { status: "sent" } : { status: "refused", reason: "Codex declined the input" };
  },
  sessionFile: ".household-codex-thread",
  async interrupt(exec, still) {
    // Asked right before the request goes: one held meanwhile is not interrupted (nothing reaches it).
    if (still && !still()) return { status: "fenced" };
    // The guard goes with the request too: the runtime asks it right before it spawns it (after its own waits).
    const sent = await exec([...CONTROL, "interrupt"], undefined, still, { writes: true });
    if (sent.fenced) return { status: "fenced" };
    const result = sent.ok ? reply(sent.output, interruptReply) : undefined;
    return { status: result?.status === "stopped" ? "stopped" : result?.status === "idle" ? "idle" : "failed" };
  },
  async dialogVisible(exec) { const state = await control(exec, "status", statusReply); return !state || state.failure !== undefined ? undefined : state.dialog === true; },
});
