import type { DescribedHarness, Exec, ExecMark, HarnessDriver, HarnessKeyKind, HarnessSourceUse, HouseholdPlugin, PluginContext, PluginLib, z as Z } from "../../plugin-api/index.ts";
import { acceptsCodexModel, acceptsCodexReasoningEffort, codexFallbackModel } from "./image/models.ts";
import { CODEX_MODES } from "./image/modes.ts";
import { codexDialogs } from "./dialogs.ts";
import { codexTranslation } from "./translate.ts";

/*
 * The Codex harness (p6-design.md §2, §3.3): Codex's app server in its bot's VM, behind the bridge its image runs
 * (`image/entrypoint.ts`), which the driver asks through `image/control.ts`. What it declares is `describe`'s (`CODEX`);
 * its driver, which talks to the bridge through the exec handle it is given and reads what the bot sends with the zod
 * Household hands it (`lib.z`), is `activate`'s. Its image is `./image`; of it the daemon imports only the two files its
 * manifest shares with the guest (`image.shared`: `models.ts`, `modes.ts`). Its manifest names its files, the variables
 * it sets, its keys' hosts.
 */

const CHATGPT = "chatgpt.com";
const OPENAI_API = "api.openai.com";
const BEARER = { header: "authorization", prefix: "Bearer " } as const;
export const PLACEHOLDER_API_KEY = "sk-household-codex-placeholder-not-a-real-key";

/** The signature of every placeholder token a ChatGPT sign-in's bot holds: no credential has it. */
const PLACEHOLDER_SIGNATURE = "household-not-a-real-signature";
/**
 * How a typed value is told to be one of those placeholders (its manifest's `placeholders.suffix`, which core matches,
 * held equal to this by a test): a sign-in's placeholder names its account, so it is no value its key kinds take, and
 * only its last part is the same for all.
 */
export const PLACEHOLDER_SUFFIX = `.${PLACEHOLDER_SIGNATURE}`;

/** Deliberately invalid as a credential; only the gateway can authorize it. */
export function createPlaceholderJwt(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "HS256", typ: "JWT" }),
    encode({ exp: 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "unknown" } }),
    PLACEHOLDER_SIGNATURE,
  ].join(".");
}

/** An OpenAI API key: its placeholder, and the entrypoint told to log in with one (`HOUSEHOLD_CODEX_AUTH`, a fixed literal). */
const KEY_KINDS: HarnessKeyKind[] = [{ provider: "openai", kind: "API key", match: { prefix: "sk-", minLength: 11 }, env: { HOUSEHOLD_CODEX_AUTH: "apiKey", HOUSEHOLD_CODEX_TOKEN: PLACEHOLDER_API_KEY }, wire: [{ target: OPENAI_API, ...BEARER }], help: "an OpenAI API key" }];
/** A ChatGPT subscription signed in through Household (credential source `codex-chatgpt`, by its id): its account and a placeholder token naming it. */
const SUBSCRIPTION_USE: HarnessSourceUse = {
  source: "codex-chatgpt", kind: "subscription", accountConnectors: true, withoutToken: "refuse",
  env: (account) => ({ HOUSEHOLD_CODEX_ACCOUNT: account, HOUSEHOLD_CODEX_TOKEN: createPlaceholderJwt(account) }),
  wire: [{ target: CHATGPT, ...BEARER }],
};
const CONTROL = ["bun", "/etc/household/control.ts"];

/**
 * What a harness's model list may hold (the plugin contract's limits, core/harness-contract.ts `modelsOf`): the bridge
 * gives up to 1000 models, descriptions of 1200 characters and 20 efforts, so the driver shortens them to these, never
 * dropping a model for its metadata.
 */
export const MODEL_LIMITS = { models: 200, label: 160, description: 400, efforts: 16, effortDescription: 400 } as const;
/**
 * `text` as the contract reads a model's words (no control or format character, no line or paragraph separator):
 * separators and controls become spaces, format characters (a soft hyphen, a joiner) go, runs of spaces become one.
 */
const plain = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\p{Cf}/gu, "").replace(/ {2,}/g, " ").trim();
/** `text` cut to at most `max` UTF-16 units, never inside a character. */
const clip = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let out = "";
  for (const char of text) { if (out.length + char.length > max) break; out += char; }
  return out;
};
type CatalogModel = { id: string; label: string; description?: string | undefined; supportedReasoningEfforts?: { reasoningEffort: string; description: string }[] | undefined; defaultReasoningEffort?: string | undefined };
/**
 * The bridge's catalog within the contract: its words made plain first (`plain`), then within `MODEL_LIMITS` (the first
 * 200 models, each label, description and effort description shortened, at most 16 efforts, its default effort kept
 * among them, in the last place if it came later). A label left empty is the model's id; a description left empty goes.
 */
export function boundedModels(models: readonly CatalogModel[]) {
  return models.slice(0, MODEL_LIMITS.models).map(({ id, label, description, supportedReasoningEfforts, defaultReasoningEffort }) => {
    let efforts = supportedReasoningEfforts?.slice(0, MODEL_LIMITS.efforts);
    const fallback = supportedReasoningEfforts?.find((option) => option.reasoningEffort === defaultReasoningEffort);
    if (efforts && fallback && !efforts.includes(fallback)) efforts = [...efforts.slice(0, MODEL_LIMITS.efforts - 1), fallback];
    const shown = description === undefined ? "" : clip(plain(description), MODEL_LIMITS.description);
    return {
      id, label: clip(plain(label), MODEL_LIMITS.label) || id,
      ...(shown ? { description: shown } : {}),
      ...(efforts === undefined ? {} : { supportedReasoningEfforts: efforts.map((option) => ({ reasoningEffort: option.reasoningEffort, description: clip(plain(option.description), MODEL_LIMITS.effortDescription) })) }),
      ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    };
  });
}

/** What Codex declares (`describe`): known without its driver, with no IO. */
export const CODEX: DescribedHarness = {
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
  // Where it keeps its files (AGENTS.md and its override, the one it had before, skills, its thread) is its manifest's.
  home: "/home/agent",
  // The picker's list when no account catalog is at hand: the pinned Codex's offline GPT-6 models, the default first.
  models: ["gpt-6.1-terra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"],
  acceptsModel: acceptsCodexModel,
  modelOptions: codexFallbackModel,
  acceptsReasoningEffort: acceptsCodexReasoningEffort,
  defaultModel: "gpt-6.1-terra",
  modes: CODEX_MODES,
  keys: KEY_KINDS,
  accepts: [SUBSCRIPTION_USE],
  credentialHeaders: [{ target: CHATGPT, headers: ["authorization", "x-api-key"] }, { target: OPENAI_API, headers: ["authorization", "x-api-key"] }],
  settings: [{
    key: "chatgptApps",
    label: "ChatGPT apps",
    description: "The bot and its sideworkers use the apps connected in the ChatGPT account its key signed in to (Drive, GitHub…), as that account. Household never turns them on for scouts.",
    checkbox: true,
    petOnly: true,
    needsAccountConnectors: true,
    options: [{ id: "true", label: "Enabled" }, { id: "false", label: "Disabled" }],
    defaultLabel: "disabled",
  }],
};

/** Codex's driver (`activate`): its bot's environment, and its bridge asked through `exec`; what the bot sends read with `z`. */
export function codexDriver(z: PluginLib["z"]): HarnessDriver {
  /** The bridge's control replies. One that doesn't match its schema is read as no reply, as one that is not JSON. */
  const statusReply = z.object({ ready: z.boolean(), busy: z.boolean().optional(), dialog: z.boolean().optional(), failure: z.string().optional() });
  const modelsReply = z.object({
    authType: z.string(), accountId: z.string().nullish(),
    models: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string(), description: z.string() })).optional(), defaultReasoningEffort: z.string().optional() })),
  });
  const sendReply = z.object({ sent: z.boolean() });
  const interruptReply = z.object({ status: z.string() });
  function reply<T extends Z.ZodType>(output: string, schema: T): Z.infer<T> | undefined {
    let parsed: unknown;
    try { parsed = JSON.parse(output); } catch { return undefined; }
    const result = schema.safeParse(parsed);
    return result.success ? result.data : undefined;
  }
  async function control<T extends Z.ZodType>(exec: Exec, action: string, schema: T, body?: unknown, mark?: ExecMark): Promise<Z.infer<T> | undefined> {
    const result = await exec([...CONTROL, action], body === undefined ? undefined : JSON.stringify(body), undefined, mark);
    return result.ok ? reply(result.output, schema) : undefined;
  }
  const dialogs = codexDialogs(z);
  return {
    name: "codex-app-server",
    // Whether its ChatGPT apps are on (HOUSEHOLD_CODEX_APPS) is Household's to set, never the driver's: its manifest's
    // accountConnectors.env.
    env: ({ caCertPath, eventsUrl, mcpUrl, instructions, model, mode, reasoningEffort, home, workspace }) => ({
      ...(home === undefined ? {} : { HOME: home }),
      ...(workspace === undefined ? {} : { HOUSEHOLD_WORKSPACE: workspace }), CODEX_CA_CERTIFICATE: caCertPath, NODE_EXTRA_CA_CERTS: caCertPath,
      HOUSEHOLD_EVENTS_URL: eventsUrl, HOUSEHOLD_MCP_URL: mcpUrl, HOUSEHOLD_INSTRUCTIONS: instructions, HOUSEHOLD_MODEL: model, ...(reasoningEffort === undefined ? {} : { HOUSEHOLD_REASONING_EFFORT: reasoningEffort }), HOUSEHOLD_PERMISSION_MODE: mode ?? CODEX_MODES.default }),
    async listModels(exec, key) {
      const catalog = await control(exec, "models", modelsReply);
      const account = key.account;
      const expected = account ? "chatgpt" : "apiKey";
      if (key.provider !== "openai" || !catalog || catalog.authType !== expected || (account && catalog.accountId !== account)) {
        throw new Error("Codex model discovery is unavailable for this account");
      }
      return boundedModels(catalog.models);
    },
    async isReady(exec) {
      const state = await control(exec, "status", statusReply);
      return { ready: state?.ready === true, ...(state?.failure ? { output: state.failure } : {}) };
    },
    async isIdle(exec) {
      const state = await control(exec, "status", statusReply);
      return state?.ready === true && state.busy === false && state.dialog === false;
    },
    translate: codexTranslation(z, dialogs.askOf),
    dialogs: { ask: dialogs.askOf, answer: dialogs.answerFor },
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
  };
}

/** The plugin: its harness as described, and its driver as each activation makes it, with that activation's zod. */
const plugin: HouseholdPlugin = {
  describe: () => ({ harnesses: [CODEX] }),
  activate: (ctx: PluginContext) => ({ harnesses: [codexDriver(ctx.lib.z)] }),
};
export const { describe, activate } = plugin;
