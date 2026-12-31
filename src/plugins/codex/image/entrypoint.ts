import { codexModelOptions, acceptsCodexReasoningEffort } from "./models";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { codexPermissions, codexSandboxArgs } from "./modes";

/** A JSON-RPC message from Codex or to it. What Codex sends is read where it is used, narrowed from `unknown`. */
type Packet = { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
type BridgeOptions = { command?: string[]; socket?: string; home?: string; env?: Record<string, string | undefined>; post?: (packet: Packet, signal?: AbortSignal) => Promise<unknown> };

/*
 * The bridge runs in the VM, which has no zod: what Codex and the host send is narrowed by hand, read just as plain
 * property access always read it. `maybeFieldsOf(value)` reads like `value?.field`; `fieldsOf(value)` like
 * `value.field`, so a value that is missing throws where it always threw.
 */
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const maybeFieldsOf = (value: unknown): Fields => isFields(value) ? value : {};
function fieldsOf(value: unknown): Fields {
  if (value === null || value === undefined) throw new TypeError("Codex sent a message without a part it needs");
  return maybeFieldsOf(value);
}
const isOneOf = (value: unknown, names: readonly string[]) => typeof value === "string" && names.includes(value);
const APPROVALS = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"];
const QUESTIONS = ["item/tool/requestUserInput", "tool/requestUserInput"];
const FORWARDED = ["thread/compacted", "item/started", "item/completed", "turn/completed", "item/autoApprovalReview/started", "item/autoApprovalReview/completed"];

/**
 * Where a failed bridge leaves its reason, next to its socket: the socket closes as the bridge stops, and the control
 * script reads this instead, so the host's readiness check can say why the bot is down rather than nothing.
 */
export const failureFileFor = (socket: string) => join(dirname(socket), "household-codex.failure");

/** Startup failures name their step and kind only; native messages can carry account metadata. */
const OWN_STARTUP_ERRORS = ["Unexpected authentication mode", "Unsupported Codex reasoning effort for selected model", "Unexpected model/provider",
  "Codex model discovery timed out", "Invalid model catalog", "Invalid model cursor", "Codex request timed out", "Codex process disconnected", "Codex unavailable"];
function startupFailure(step: string, error: unknown): string {
  const why = error instanceof CodexRequestError ? `Codex rejected the request (code ${error.code})`
    : error instanceof Error && OWN_STARTUP_ERRORS.includes(error.message) ? error.message : "unexpected error";
  return `Codex startup failed while ${step}: ${why}`;
}

/** Keep native error details private; only this precise local resume failure permits a new thread. */
class CodexRequestError extends Error {
  readonly missingRollout: boolean;
  readonly code: number;
  constructor(error: unknown) {
    super("Codex rejected the request");
    const { code, message } = maybeFieldsOf(error);
    this.code = typeof code === "number" && Number.isInteger(code) ? code : 0;
    this.missingRollout = code === -32600 && /^no rollout found for thread id [a-zA-Z0-9-]+$/.test(String(message));
  }
}

/**
 * The variables Household declares for the agent's own commands (`HOUSEHOLD_COMMAND_ENV`, core's `COMMAND_ENV`: its
 * secrets' placeholders, where root's per-user tools went), as Codex's own setting for the commands it runs
 * (`shell_environment_policy.set`): set after Codex's default filtering, which drops names with KEY, SECRET or TOKEN,
 * so the declared names, and no other, reach every command whatever that default. The bridge's child itself still gets
 * only its fixed list. Names only of a variable's form, never Household's or Codex's own; values as the VM has them
 * (placeholders and paths, never a secret: the gateway swaps a placeholder on the wire).
 */
export function commandEnvArgs(env: Record<string, string | undefined>): string[] {
  const names = (env.HOUSEHOLD_COMMAND_ENV ?? "").split(",").map((name) => name.trim()).filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && !/^(HOUSEHOLD_|CODEX_)/.test(name));
  const set = [...new Set(names)].flatMap((name) => (env[name] === undefined ? [] : [`${name}=${JSON.stringify(env[name])}`]));
  return set.length ? ["-c", `shell_environment_policy.set={${set.join(",")}}`] : [];
}

/** The credential-free bridge and all Codex tools run inside the pet container. */
export async function runBridge(options: BridgeOptions = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? "/home/agent";
  const socket = options.socket ?? "/tmp/household-codex.sock";
  const failureFile = failureFileFor(socket);
  const model = env.HOUSEHOLD_MODEL ?? "gpt-6.1-terra";
  const reasoningEffort = env.HOUSEHOLD_REASONING_EFFORT;
  if (reasoningEffort !== undefined && !acceptsCodexReasoningEffort(model, reasoningEffort)) throw new Error("Unsupported Codex reasoning effort");
  const account = env.HOUSEHOLD_CODEX_ACCOUNT;
  const token = env.HOUSEHOLD_CODEX_TOKEN;
  const apiKey = env.HOUSEHOLD_CODEX_AUTH === "apiKey";
  if (!token || (!apiKey && !account)) throw new Error("OpenAI credential placeholder is required");
  const workspace = env.HOUSEHOLD_WORKSPACE ?? `${home}/work`, codexHome = `${home}/.codex`, threadFile = `${home}/.household-codex-thread`;
  if (!env.HOUSEHOLD_WORKSPACE) await mkdir(workspace, { recursive: true });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await rm(socket, { force: true });
  await rm(failureFile, { force: true });
  const permissions = codexPermissions(env.HOUSEHOLD_PERMISSION_MODE);
  const config = { ...(reasoningEffort === undefined ? {} : { config: { model_reasoning_effort: reasoningEffort } }), model, modelProvider: "openai", cwd: workspace, ...permissions,
    developerInstructions: env.HOUSEHOLD_INSTRUCTIONS ?? "",
  };
  const args = ["app-server", "--stdio", "-c", `forced_login_method="${apiKey ? "api" : "chatgpt"}"`, "-c", 'model_provider="openai"', "-c", `model=${JSON.stringify(model)}`,
    "-c", `approval_policy=${JSON.stringify(permissions.approvalPolicy)}`, "-c", `sandbox_mode=${JSON.stringify(permissions.sandbox)}`, "-c", `approvals_reviewer=${JSON.stringify(permissions.approvalsReviewer)}`,
    ...codexSandboxArgs(permissions.sandbox, home),
    ...(reasoningEffort === undefined ? [] : ["-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]),
    "-c", "features.guardian_approval=true",
    "-c", 'cli_auth_credentials_store="ephemeral"', "-c", "check_for_update_on_startup=false", "-c", "features.default_mode_request_user_input=true",
    "-c", "features.in_app_local_automation=false",
    "-c", "features.memories=false",
    "-c", "memories.generate_memories=false",
    "-c", "memories.use_memories=false",
    // ChatGPT's apps (Codex's built-in codex_apps server, on chatgpt.com) only when the bot's owner turned them on.
    "-c", `features.apps=${env.HOUSEHOLD_CODEX_APPS === "true" && !apiKey}`, "-c", "features.plugins=false", "-c", "features.remote_plugin=false",
    // On an API key Codex still fetches its model catalog from chatgpt.com (on start, at turns, every few minutes,
    // each with retries), which a bot on a key may not reach: it uses the catalog it ships with instead.
    ...(apiKey ? ["-c", "features.api_key_model_discovery=false"] : []),
    "-c", "features.browser_use=false", "-c", "features.browser_use_external=false", "-c", "features.computer_use=false", "-c", "features.in_app_browser=false",
    "-c", `mcp_servers.household.url=${JSON.stringify(env.HOUSEHOLD_MCP_URL)}`, "-c", "mcp_servers.household.required=true",
    // Household's tools enforce routing and owner approvals themselves. In manual mode, a second MCP
    // consent would otherwise block even reply/react and prevent the person hearing the outcome.
    "-c", 'mcp_servers.household.default_tools_approval_mode="approve"',
    // Guest setup has a five-minute limit plus termination grace; let its result return.
    "-c", "mcp_servers.household.tool_timeout_sec=330",
    ...(env.HOUSEHOLD_PET_TOKEN ? ["-c", `mcp_servers.household.http_headers={\"x-household-token\"=${JSON.stringify(env.HOUSEHOLD_PET_TOKEN)}}`] : []),
    ...commandEnvArgs(env),
  ];
  // In particular, no API keys, access tokens, provider/base overrides or host config.
  const childEnv = Object.fromEntries(["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "CODEX_CA_CERTIFICATE", "NODE_EXTRA_CA_CERTS"]
    .flatMap(k => env[k] ? [[k, env[k]!]] : []));
  childEnv.HOME = home; childEnv.CODEX_HOME = codexHome;
  const command = options.command ?? ["codex"];
  const child = spawn(command[0]!, [...command.slice(1), ...args], { cwd: workspace, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  // Codex diagnostics can contain account metadata; operational failures have a generic message below.
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  let markClosed: () => void;
  const closed = new Promise<void>(resolve => { markClosed = resolve; });
  let ready = false, stopped = false, failure: string | undefined, activeTurn: string | undefined, seq = 0;
  // As Codex sent them: compared and passed back, never read.
  let threadId: unknown = "", lastCompleted: unknown = "", lastMessage: unknown = "";
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: Timer }>();
  const dialogs = new Map<unknown, AbortController>();
  const cancelledTurns = new Set<string>();
  const turnCommands = new Map<string, Set<unknown>>();
  let stoppingTurn: string | undefined, stopWork: Promise<"stopped" | "failed"> | undefined;
  let stoppedCompletion: Packet | undefined;
  let eventQueue = Promise.resolve();
  const post = options.post ?? (async (packet: Packet, signal?: AbortSignal) => {
    const response = await fetch(env.HOUSEHOLD_EVENTS_URL!, { method: "POST", headers: { "content-type": "application/json", ...(env.HOUSEHOLD_PET_TOKEN ? { "x-household-token": env.HOUSEHOLD_PET_TOKEN } : {}) }, body: JSON.stringify(packet), signal });
    if (!response.ok) throw new Error("Household event delivery failed");
    return response.json();
  });
  const cancelled = (turn: unknown) => typeof turn === "string" && cancelledTurns.has(turn);
  const emit = (packet: Packet) => { eventQueue = eventQueue.then(() => cancelled(maybeFieldsOf(packet.params).turnId) ? undefined : post(packet)).then(() => {}, () => {}); return eventQueue; };
  const send = (packet: Packet) => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(packet) + "\n"); };
  const rpc = (method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> => new Promise((resolve, reject) => {
    if (stopped || failure) return reject(new Error("Codex unavailable"));
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Codex request timed out")); }, timeoutMs);
    pending.set(id, { resolve, reject, timer }); send({ id, method, params });
  });
  const closeDialogs = () => { for (const controller of dialogs.values()) controller.abort(); dialogs.clear(); };
  async function serverRequest(packet: Packet) {
    if (!apiKey && packet.method === "account/chatgptAuthTokens/refresh") {
      // Refreshing the real credential is exclusively the trusted host broker's job.
      send({ id: packet.id, result: { accessToken: token, chatgptAccountId: account, chatgptPlanType: null } }); return;
    }
    const permissionsRequest = packet.method === "item/permissions/requestApproval";
    const isApproval = isOneOf(packet.method, APPROVALS);
    if (cancelled(maybeFieldsOf(packet.params).turnId)) {
      send({ id: packet.id, result: permissionsRequest ? { permissions: {}, scope: "turn" } : isApproval ? { decision: "cancel" } : { answers: {} } }); return;
    }
    if (!isApproval && !isOneOf(packet.method, QUESTIONS)) {
      send({ id: packet.id, error: { code: -32601, message: "Unsupported Household dialog" } }); return;
    }
    const abort = new AbortController(); dialogs.set(packet.id, abort);
    try {
      await eventQueue;
      const answer = await post(packet, abort.signal);
      if (dialogs.get(packet.id) !== abort) return;
      // A malformed/unsupported question never leaves Codex waiting indefinitely.
      const given = maybeFieldsOf(answer);
      const result = permissionsRequest ? (given.permissions && given.scope === "turn" ? answer : { permissions: {}, scope: "turn" }) : isApproval ? (isOneOf(given.decision, ["accept", "decline", "cancel"]) ? answer : { decision: "decline" }) : (given.answers ? answer : { answers: {} });
      send({ id: packet.id, result });
    } catch {
      send({ id: packet.id, result: permissionsRequest ? { permissions: {}, scope: "turn" } : isApproval ? { decision: "cancel" } : { answers: {} } });
    } finally { if (dialogs.get(packet.id) === abort) dialogs.delete(packet.id); }
  }
  lines.on("line", line => {
    let parsed: unknown; try { parsed = JSON.parse(line); } catch { return; }
    const packet: Packet = fieldsOf(parsed);
    if (packet.id !== undefined && !packet.method) {
      const request = pending.get(Number(packet.id));
      if (request) { clearTimeout(request.timer); pending.delete(Number(packet.id)); packet.error ? request.reject(new CodexRequestError(packet.error)) : request.resolve(packet.result); }
      return;
    }
    if (packet.id !== undefined && packet.method) { void serverRequest(packet); return; }
    // The packet's own params: the last message is added to them before they are forwarded.
    const params = maybeFieldsOf(packet.params);
    if (params.threadId && threadId && params.threadId !== threadId) return;
    const turn = packet.method === "turn/completed" || packet.method === "turn/started" ? fieldsOf(params.turn).id : params.turnId;
    if (isOneOf(packet.method, ["item/started", "item/completed"]) && fieldsOf(params.item).type === "commandExecution" && typeof turn === "string") {
      const item = fieldsOf(params.item);
      let commands = turnCommands.get(turn); if (!commands) turnCommands.set(turn, commands = new Set());
      commands.add(item.id);
      if (item.processId) commands.add(item.processId);
    }
    if (cancelled(turn)) {
      if (packet.method === "turn/completed" && turn === stoppingTurn) {
        if (activeTurn === turn) activeTurn = undefined;
        stoppedCompletion = packet; params.lastMessage = "";
      }
      return;
    }
    if (packet.method === "turn/started") { activeTurn = typeof turn === "string" ? turn : undefined; lastMessage = ""; }
    if (packet.method === "item/completed" && fieldsOf(params.item).type === "agentMessage" && turn === activeTurn) lastMessage = fieldsOf(params.item).text;
    if (packet.method === "turn/completed") {
      if (activeTurn && activeTurn !== turn) return;
      lastCompleted = turn; activeTurn = undefined; closeDialogs(); params.lastMessage = lastMessage;
      if (typeof turn === "string") turnCommands.delete(turn);
    }
    if (isOneOf(packet.method, FORWARDED)) void emit(packet);
  });
  // In order: a disconnect noticed mid-startup is overwritten by the startup step that it failed.
  let recording = Promise.resolve();
  const recordFailure = (reason: string) => recording = recording.then(() => writeFile(failureFile, JSON.stringify({ failure: reason }) + "\n", { mode: 0o600 })).catch(() => {});
  const failed = () => {
    markClosed();
    if (stopped) return;
    failure = "Codex process disconnected"; ready = false; closeDialogs();
    void recordFailure(failure);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(failure)); } pending.clear();
    void emit({ method: "household/failed", params: {} });
  };
  child.stdin.on("error", failed);
  child.on("error", failed); child.on("exit", failed);
  async function interruptTurn(turnId: string): Promise<"stopped" | "failed"> {
    const deadline = Date.now() + 4000;
    const call = (method: string, params: object) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return Promise.reject(new Error("Stop verification timed out"));
      return rpc(method, params, Math.min(remaining, 1000));
    };
    try {
      if (activeTurn === turnId) await call("turn/interrupt", { threadId, turnId });
      // Interrupting generation does not terminate unified-exec sessions. Stop only this turn's terminals,
      // identified by the item/process IDs Codex emitted; unrelated earlier background work is preserved.
      let empty = 0;
      while (Date.now() < deadline) {
        const listed: unknown[] = [];
        let cursor: unknown = null;
        do {
          const page = fieldsOf(await call("thread/backgroundTerminals/list", { threadId, limit: 100, cursor }));
          if (!Array.isArray(page.data)) throw new Error("Invalid terminal inventory");
          listed.push(...page.data); cursor = page.nextCursor ?? null;
        } while (cursor);
        const commands = turnCommands.get(turnId) ?? new Set();
        const matching = listed.map(fieldsOf).filter(item => commands.has(item.itemId) || commands.has(item.processId));
        for (const item of matching) await call("thread/backgroundTerminals/terminate", { threadId, processId: item.processId });
        if (!matching.length && activeTurn !== turnId) {
          if (++empty >= 2) {
            lastCompleted = turnId; stoppingTurn = undefined; turnCommands.delete(turnId);
            if (stoppedCompletion) { const completed = stoppedCompletion; stoppedCompletion = undefined; void emit(completed); }
            return failure ? "failed" : "stopped";
          }
        } else empty = 0;
        await Bun.sleep(40);
      }
    } catch { /* Remain blocked for input; another Stop can retry verification. */ }
    return "failed";
  }
  async function listModels() {
    const rows: unknown[] = [];
    const seen = new Set<string>();
    const deadline = Date.now() + 3500;
    let cursor: string | null = null;
    do {
      if (Date.now() >= deadline) throw new Error("Codex model discovery timed out");
      const page = fieldsOf(await rpc("model/list", { includeHidden: false, limit: 100, cursor }, deadline - Date.now()));
      if (!Array.isArray(page.data) || rows.length + page.data.length > 1000) throw new Error("Invalid model catalog");
      rows.push(...page.data);
      const next = page.nextCursor ?? null;
      if (next !== null && (typeof next !== "string" || seen.has(next))) throw new Error("Invalid model cursor");
      cursor = typeof next === "string" ? next : null;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return codexModelOptions(rows);
  }
  const server = Bun.serve({ unix: socket, ...({ idleTimeout: 0 } as object), async fetch(request) {
    const action = new URL(request.url).pathname;
    if (action === "/status") return Response.json({ ready, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), dialog: dialogs.size > 0, busy: !!activeTurn || !!stoppingTurn, ...(failure ? { failure } : {}) });
    if (!ready || failure) return Response.json({ sent: false }, { status: 503 });
    if (action === "/models") {
      try {
        return Response.json({ models: await listModels(), authType: apiKey ? "apiKey" : "chatgpt", accountId: account ?? null });
      } catch { return Response.json({ error: "Codex model discovery is unavailable" }, { status: 503 }); }
    }
    if (action === "/send") {
      if (dialogs.size || stoppingTurn) return Response.json({ sent: false });
      const body = await request.json().catch(() => undefined) as { text?: unknown } | undefined;
      if (typeof body?.text !== "string" || !body.text.trim()) return Response.json({ sent: false });
      try {
        const started = maybeFieldsOf(fieldsOf(await rpc("turn/start", { threadId, model, ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }), input: [{ type: "text", text: body.text, text_elements: [] }] })).turn);
        if (!cancelled(started.id)) activeTurn = started.status === "completed" || started.id === lastCompleted || typeof started.id !== "string" ? undefined : started.id;
        return Response.json({ sent: true });
      } catch { return Response.json({ sent: false }, { status: 502 }); }
    }
    if (action === "/interrupt") {
      const turnId = stoppingTurn ?? activeTurn;
      if (!turnId) return Response.json({ status: "idle" });
      stoppingTurn = turnId; cancelledTurns.add(turnId);
      closeDialogs();
      if (!stopWork) stopWork = interruptTurn(turnId).finally(() => { stopWork = undefined; });
      return Response.json({ status: await stopWork });
    }
    return new Response("not found", { status: 404 });
  } });
  const stop = async () => {
    if (stopped) return;
    stopped = true; ready = false; closeDialogs(); await server.stop(true);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Bridge stopped")); } pending.clear();
    child.stdin.end(); child.kill("SIGTERM"); lines.close();
    await Promise.race([new Promise(resolve => child.exitCode !== null || child.signalCode !== null || !child.pid ? resolve(undefined) : child.once("close", resolve)), Bun.sleep(1000)]);
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  let step = "starting Codex";
  try {
    await rpc("initialize", { clientInfo: { name: "household", title: "Household", version: "0.1.0" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized", params: {} });
    step = "signing in";
    await rpc("account/login/start", apiKey ? { type: "apiKey", apiKey: token } : { type: "chatgptAuthTokens", accessToken: token, chatgptAccountId: account });
    step = "reading the account";
    const auth = fieldsOf(await rpc("account/read", { refreshToken: false }));
    if (maybeFieldsOf(auth.account).type !== (apiKey ? "apiKey" : "chatgpt")) throw new Error("Unexpected authentication mode");
    if (reasoningEffort !== undefined) {
      step = "checking the model's reasoning efforts";
      const selected = (await listModels()).find(option => option.id === model);
      if (selected?.supportedReasoningEfforts && !selected.supportedReasoningEfforts.some(option => option.reasoningEffort === reasoningEffort)) throw new Error("Unsupported Codex reasoning effort for selected model");
    }
    let previous = ""; try { previous = (await readFile(threadFile, "utf8")).trim(); } catch {}
    let result: unknown;
    if (previous) {
      step = "resuming the saved conversation";
      try { result = await rpc("thread/resume", { ...config, threadId: previous, excludeTurns: true }); }
      catch (error) {
        // Codex persists a new thread only after its first turn. Restarting before that leaves a valid
        // pointer without a rollout. Recover only this case; auth/corruption/other failures must not erase history.
        if (!(error instanceof CodexRequestError) || !error.missingRollout) throw error;
        previous = "";
      }
    }
    if (!previous) { step = "starting a new conversation"; result = await rpc("thread/start", config); }
    const opened = fieldsOf(result);
    if (opened.model !== model || fieldsOf(opened.thread).modelProvider !== "openai") throw new Error("Unexpected model/provider");
    threadId = fieldsOf(opened.thread).id;
    step = "saving the conversation pointer";
    await writeFile(`${threadFile}.tmp`, String(threadId) + "\n", { mode: 0o600 }); await rename(`${threadFile}.tmp`, threadFile);
    await emit({ method: "household/sessionStarted", params: { model, continues: !!previous } }); ready = true;
  } catch (error) {
    failure = startupFailure(step, error);
    await recordFailure(failure);
    await stop();
  }
  return { stop, socket, closed, get ready() { return ready; }, get failure() { return failure; } };
}

/**
 * Whether this VM is one of Household's throwaway ones (`HOUSEHOLD_UTILITY`: a ChatGPT sign-in or a renewal of one):
 * never a bot. It only stays up while Household runs its commands in it; no bridge, no workspace, no socket.
 */
export const isUtilityVm = (env: Record<string, string | undefined>): boolean => env.HOUSEHOLD_UTILITY === "signin" || env.HOUSEHOLD_UTILITY === "renew";

if (import.meta.main && isUtilityVm(process.env)) {
  // Kept up until Household removes the VM: its sign-in or renewal runs as Household's own commands.
  setInterval(() => {}, 1 << 30);
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
} else if (import.meta.main) {
  const bridge = await runBridge();
  if (!bridge.ready) { console.error(`${bridge.failure ?? "Codex startup failed"}; the bot stopped`); process.exit(1); }
  let shuttingDown = false;
  void bridge.closed.then(async () => { if (!shuttingDown) { await bridge.stop(); process.exit(1); } });
  const shutdown = () => { shuttingDown = true; void bridge.stop().then(() => process.exit(0)); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
