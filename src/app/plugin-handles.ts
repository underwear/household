import type { RouteBot, ToolCaller } from "../core/plugin";
import type { Admission, CallerGate } from "./revocations";

/*
 * Caller handles and route bot handles (p5-design.md §3.2, D5, M6): the frozen objects core hands a plugin's tool call
 * (`ToolCaller`) and a bot-scoped owner route (`RouteBot`), recognised by identity, never by shape. Each is recorded in
 * its plugin's activation generation (`HandleSet`) while its call or request runs, and the set is emptied at the
 * generation's end, so a handle copied, kept past its call, kept in module state across a disable and an enable, or built
 * from arguments is never one core vouches for. The one core does vouch for is checked again at each use
 * (`handleProblem`): its caller still placed and admitted (`Revocations`' rule), and the incarnation the member binds
 * still the live one. Against an honest plugin this is structural; against a malicious one it is no wall (P3 §7.1).
 */

/** Which incarnation a member that acts for a caller holds it to: the agent's own (a preview dials its VM), or its bot's (a turn target). */
export type Binds = "agent" | "bot";

/** What core keeps of a handle while it is valid: whose kind it is, and the caller's admission as its call came in. */
type HandleRecord = { kind: "caller"; caller: ToolCaller; admission?: Admission } | { kind: "owner"; bot: RouteBot };

/** The handles core handed one generation's code, while each one's call runs: emptied at the generation's end. */
export class HandleSet {
  private handles: WeakMap<object, HandleRecord> | undefined = new WeakMap();

  /** A caller handle for one tool call: frozen, recorded until `forget`. Nothing is recorded once the set has ended. */
  caller(fields: ToolCaller, admission?: Admission): ToolCaller {
    const caller: ToolCaller = Object.freeze({ ...fields });
    this.handles?.set(caller, { kind: "caller", caller, ...(admission ? { admission } : {}) });
    return caller;
  }

  /** A route bot handle for one request: frozen, recorded until `forget`. */
  routeBot(fields: RouteBot): RouteBot {
    const bot: RouteBot = Object.freeze({ ...fields });
    this.handles?.set(bot, { kind: "owner", bot });
    return bot;
  }

  /** Its call or request is over: the handle is no longer one core vouches for. */
  forget(handle: object): void { this.handles?.delete(handle); }

  /** What core keeps of `given`, when it is a handle of this set still valid; undefined for anything else. */
  recordOf(given: unknown): HandleRecord | undefined {
    return given !== null && typeof given === "object" ? this.handles?.get(given) : undefined;
  }

  /** The generation ended: every handle of it dies at once, and none is recorded after. */
  end(): void { this.handles = undefined; }
}

/** A handle core vouched for, as the member it was given to (and a later check, at an owner's press) knows it. */
export type Vouched =
  | { kind: "caller"; plugin: string; generation: number; caller: ToolCaller; admission?: Admission }
  | { kind: "owner"; plugin: string; generation: number; bot: RouteBot };

/** What a handle is checked against at each use: who is placed now, the live incarnations, the admissions. */
export interface HandleChecks {
  /** The agent placed under the name now: whose bot-scoped data it uses, and its role; none when it is placed no more. */
  callerOf(house: string, agent: string): { bot: string; role: ToolCaller["role"] } | undefined;
  /** The name's live incarnation now. */
  incarnationOf(house: string, name: string): string | undefined;
  /** Whether `bot` is a bot of `house`'s config as last applied. */
  configured(house: string, bot: string): boolean;
  gate?: Pick<CallerGate, "admitted">;
}

const roleWords = { bot: "bot", sideworker: "sideworker", scout: "scout run" } as const;

/**
 * Why `vouched` may not be acted for now, binding `binds`, or undefined when it may: its caller still placed under the
 * same bot and role, still admitted (not revoked, lifted or pruned since its call came in), the agent still at the
 * incarnation the relay vouched for and, binding the bot, the bot still at the incarnation the call used. An owner
 * route's bot: still configured, at the incarnation of the request; it binds no agent.
 */
export function handleProblem(vouched: Vouched, binds: Binds, checks: HandleChecks): string | undefined {
  if (vouched.kind === "owner") {
    const { house, bot, botIncarnation } = vouched.bot;
    if (binds === "agent") return "an owner's request names a bot, not an agent";
    const live = checks.configured(house, bot) && botIncarnation !== undefined && checks.incarnationOf(house, bot) === botIncarnation;
    return live ? undefined : `bot ${bot} of workspace ${house} is no longer the one this request was for (deleted or made again since)`;
  }
  const { house, agent, bot, role, agentIncarnation, botIncarnation } = vouched.caller;
  const gone = `${roleWords[role]} ${agent} is no longer the one that called (deleted, made again, or without access since)`;
  const placed = checks.callerOf(house, agent);
  if (!placed || placed.bot !== bot || placed.role !== role) return gone;
  if (vouched.admission && checks.gate && !checks.gate.admitted(vouched.admission)) return gone;
  // A scout run has no incarnation: its name, a run's id, is never reused. Anyone else's must still be the relay's.
  const agentLive = agentIncarnation === undefined ? role === "scout" && checks.incarnationOf(house, agent) === undefined : checks.incarnationOf(house, agent) === agentIncarnation;
  if (!agentLive) return gone;
  if (binds === "bot" && (botIncarnation === undefined || checks.incarnationOf(house, bot) !== botIncarnation)) return `bot ${bot} is no longer the one this call was for (deleted or made again since)`;
  return undefined;
}
