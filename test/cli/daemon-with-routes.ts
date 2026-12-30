import { join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { channelChecks } from "../../src/app/channel-fields";
import { apiAnswerOf, type ApiCall } from "../../src/app/daemon";
import { Deletions } from "../../src/app/deletions";
import { SourceSignins } from "../../src/app/source-signins";
import { CODEX_CHATGPT } from "../../src/plugins/codex-chatgpt/facts";
import { WebAuth } from "../../src/app/web-auth";
import { ScoutSecretAccess } from "../../src/app/scout-secret-access";
import { webRoutes } from "../../src/app/web-routes";
import type { CodeSignin, DeviceSignin, SigninInfo } from "../../src/core/credential-source";
import { HouseholdError } from "../../src/core/errors";
import type { ConfigStore } from "../../src/infra/config-store";
import { serveControl } from "../../src/infra/control-socket";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { EventLog } from "../../src/infra/event-log";
import type { Paths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { httpFeatures, withHttpChecks, withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";

/*
 * A daemon on a Household's control socket whose `/api` is the real web routes (`webRoutes`, as `startDaemon` serves
 * them over the socket: the same request, the same `apiAnswerOf`), with the two built-in sign-in sources' flows faked
 * underneath (no VM, no Codex): what the CLI reads is exactly what the daemon answers, so a test of the CLI cannot pass
 * on a mock of another shape. `/status` says `starting` for its first `startingFor` answers, then `running`; meanwhile
 * `/api` refuses as the daemon does before its API is up.
 */

export const CODE_URL = "https://claude.example/oauth?state=abc";
export const DEVICE_URL = "https://auth.example/device";
export const DEVICE_CODE = "WXYZ-12345";

export interface RoutesDaemonOptions {
  /** A device sign-in is done at this poll of its state (never by default). */
  deviceDoneAt?: number;
  /** …or fails then, with these words. */
  deviceFails?: string;
  startingFor?: number;
  /** A device start's first phase, told at once, and how long the start then takes (ms) before its code. */
  deviceStart?: { phase: "queued" | "image" | "booting"; ms: number };
  /** Removed keys' sign-ins still being deleted, as the daemon lists them (`KeyDeletions.deleting`). */
  signinDeletions?: { key: string; source: string; why: string }[];
}

export async function daemonWithRoutes(paths: Paths, config: ConfigStore, { deviceDoneAt = Infinity, deviceFails, startingFor = 0, deviceStart, signinDeletions = [] }: RoutesDaemonOptions = {}) {
  const calls: ApiCall[] = [];
  /** The ids of the sign-ins the routes started, in order. */
  const started: string[] = [];
  let links = 0, polls = 0, statuses = 0;
  const signedIn = new Map<string, SigninInfo>();
  const save = async (name: string, fields: { provider: "anthropic" | "openai"; value: string; note: string }) => {
    if ((await config.load()).keys.some((key) => key.name === name)) await config.updateKey(name, fields);
    else await config.addKey(name, fields);
  };
  let pending: { id: string; key: string } | undefined;
  const code: CodeSignin = {
    start: async (key) => { pending = { id: `link-${++links}`, key }; return { ...pending, url: CODE_URL, startedAt: 1 }; },
    finish: async (id) => {
      if (pending?.id !== id) throw new HouseholdError("That sign-in has ended (10 minutes, or Household restarted): start it again");
      const { key } = pending;
      pending = undefined;
      await save(key, { provider: "anthropic", value: "claude-signin:org-1", note: "Claude sign-in: me@example.com · Home" });
      signedIn.set(key, { email: "me@example.com", orgName: "Home", subscriptionType: "max", expiresAt: Date.now() + 3_600_000 });
      return { orgId: "org-1", email: "me@example.com", orgName: "Home", subscriptionType: "max" };
    },
    cancel: async (id) => { if (pending?.id === id) pending = undefined; },
    cancelKey: async (key) => { if (pending?.key === key) pending = undefined; },
    waitingFor: (key) => (pending?.key === key ? { ...pending, url: CODE_URL, startedAt: 1 } : undefined),
    progress: () => undefined,
  };
  let settle: (() => Promise<void>) | undefined;
  const device: DeviceSignin = {
    start: async (name, note, options) => {
      if (deviceStart) { options?.progress?.(deviceStart.phase); await Bun.sleep(deviceStart.ms); }
      let end!: (error?: Error) => void;
      const done = new Promise<void>((resolve, reject) => { end = (error) => (error ? reject(error) : resolve()); });
      settle = async () => {
        if (deviceFails) return end(new HouseholdError(deviceFails));
        await save(name, { provider: "openai", value: "codex-chatgpt:own-account", note: note ?? "Household ChatGPT subscription" });
        end();
      };
      return { url: DEVICE_URL, code: DEVICE_CODE, done, cancel: () => { settle = undefined; return true; } };
    },
  };
  const sourceSignins = new SourceSignins({
    apply: async () => {},
    flows: [
      { source: { id: "claude-signin", service: "Claude", about: ["Your bots can use this account's connectors."] }, mint: { kind: "code", flow: code } },
      // Where ChatGPT says what to allow when it refuses device codes, as its source declares it.
      { source: { id: "codex-chatgpt", service: "ChatGPT", about: ["It's Household's own sign-in."], setup: CODEX_CHATGPT.setup }, mint: { kind: "device", flow: device } },
    ],
  });
  // "Scouts may use", as the daemon keeps it (in its database).
  const scoutAccess = new ScoutSecretAccess(new SqliteStore(":memory:"));
  const handle = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: knownAgents(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
    sourceSignins, signins: (key) => signedIn.get(key.name), removeSignin: async (_key, edit) => ({ value: await edit({}), done: Promise.resolve() }), signinDeletions: () => signinDeletions,
    scoutAccess,
  });
  // The daemon's lock, as a running Household holds it from its first step: a `house` command takes it first and, finding
  // it the daemon's, goes through `/api`.
  const lock = await holdInstanceLock(paths.stateDir, { makeDir: true });
  const control = await serveControl(paths.socket, {
    "/status": async () => ({ state: ++statuses > startingFor ? "running" : "starting" }),
    "/reload": async () => ({ warnings: [] }),
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      // As the daemon's own `/api` before its API is up.
      if (startingFor > 0 && statuses <= startingFor) throw new HouseholdError("the daemon is still starting: try again in a moment");
      if (call.method === "GET" && /^\/api\/sources\/codex-chatgpt\/signin\/[^/?]+$/.test(call.path) && ++polls >= deviceDoneAt && settle) {
        const ending = settle;
        settle = undefined;
        await ending();
        await Bun.sleep(5); // the sign-in's outcome is taken in once its promise settles
      }
      const response = await handle.local(new Request(`http://household${call.path}`, {
        method: call.method,
        ...(call.body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(call.body) }),
      }));
      const answer = apiAnswerOf(response.status, await response.text(), response.headers.get("content-type"));
      if (call.method === "POST" && /^\/api\/sources\/[^/]+\/signin$/.test(call.path) && answer.status === 201) started.push((answer.body as { id: string }).id);
      return answer;
    },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    sourceSignins.stopAll();
    await control.stop();
    lock.release();
  };
  return { calls, started, stop, scoutAccess, said: () => calls.map(({ method, path }) => `${method} ${path}`) };
}
