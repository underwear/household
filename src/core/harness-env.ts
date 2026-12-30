/*
 * The checks on a plugin harness's environment (p6-design.md §2.5, D5): what its driver's `env(context)` gives is
 * checked by core before anything is launched with it. A harness never sees a key's or a secret's value (D4), so this is
 * no value scan: the names it may not set, and the size. What it may not set is what would reroute its bot's traffic
 * around the gateway (any proxy variable), what core sets itself (the relay token, the key's placeholders, its other
 * names), and any name that reads as a credential or an endpoint (a key, a token, a secret, a base URL), which a
 * harness has no business setting: its keys reach its bot only as core's placeholders, through its declared kinds.
 * Pure.
 */
import { AGENT_TOOL_ENV } from "./install-env";

/** The most a harness's environment may be, names and values in UTF-8 (`HOUSEHOLD_INSTRUCTIONS` carries the system prompt). */
export const HARNESS_ENV_MAX_BYTES = 512 * 1024;

/** The most variables a harness's environment may set. */
export const HARNESS_ENV_MAX_VARIABLES = 256;

/** A variable's name as a harness may set one: a letter or `_` first, then letters, digits and `_`, at most 64. */
export const HARNESS_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The variable the relay's per-bot token is given in (core sets it last). */
export const RELAY_TOKEN_VARIABLE = "HOUSEHOLD_PET_TOKEN";

/** The variables core's skill links are given in (app/pet-plane.ts `skillLinks`). */
export const SKILL_LINK_VARIABLES: readonly string[] = ["HOUSEHOLD_SKILLS_DIRECTORY", "HOUSEHOLD_SKILLS_LINKS", "HOUSEHOLD_WORKSPACE_SKILLS", "HOUSEHOLD_WORKSPACE_SKILLS_LINKS"];

/**
 * The variable naming, comma-separated, the variables of a VM's environment its agent's own commands must get as they
 * are: its secrets' placeholders and `AGENT_TOOL_ENV` (app/pet-plane.ts). A harness that passes its commands a fixed list
 * of variables (Codex's bridge) adds exactly these. Core's alone: a harness that set it would widen that list.
 */
export const COMMAND_ENV_VARIABLE = "HOUSEHOLD_COMMAND_ENV";

/** What core sets in every launch beside the harness (its tools' variables, its skill links, its command list): never a harness's. */
export const CORE_LAUNCH_NAMES: ReadonlySet<string> = new Set([...Object.keys(AGENT_TOOL_ENV), ...SKILL_LINK_VARIABLES, COMMAND_ENV_VARIABLE]);

/** The proxy variables, either case (`HTTPS_PROXY`, `no_proxy`, `ALL_PROXY`, `FTP_PROXY`): where traffic goes is core's. */
const PROXY = /(?:^|_)PROXY$/i;

/**
 * Names that read as a credential or an endpoint (`…_API_KEY`, `…_TOKEN`, `…_SECRET`, `…_BASE_URL`): a harness sets
 * none of them. A key reaches a bot only as the placeholder of a kind the harness declares (core sets it), and a base
 * URL is where a placeholder would be sent.
 */
const CREDENTIAL_OR_ENDPOINT = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH_HEADER|BASE_URL|API_BASE|API_URL|ENDPOINT)$/i;

/**
 * Whether `name` reads as a credential or an endpoint (`CREDENTIAL_OR_ENDPOINT`): what a harness's `env` may not set,
 * and what a key kind's or source use's env holds only as a placeholder, never as a fixed literal (p6-design.md A.1).
 */
export const credentialOrEndpointName = (name: string): boolean => CREDENTIAL_OR_ENDPOINT.test(name);

const isPlainMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * `env` read once into a plain object of its own (`Object.entries`: each getter, or a Proxy's traps, run once), when it
 * is a plain map; undefined otherwise. What is checked and what is launched is this one copy.
 */
export function envSnapshot(env: unknown): Record<string, unknown> | undefined {
  return isPlainMap(env) ? Object.fromEntries(Object.entries(env)) : undefined;
}

/** Whether `name` is a variable core sets itself or that steers traffic (a proxy, the relay's token, its launch names). */
export const coreVariable = (name: string): boolean => PROXY.test(name) || name === RELAY_TOKEN_VARIABLE || CORE_LAUNCH_NAMES.has(name);

/** What a harness's environment is checked against: the names core sets itself, and the key placeholders' names. */
export interface HarnessEnvRules {
  /** The names core sets in every launch beside the harness (its tools' and skills' variables): never the harness's. */
  coreNames: ReadonlySet<string>;
  /** The names of every key kind's and source use's variables (placeholders and fixed literals): core sets them, after. */
  keyNames: ReadonlySet<string>;
  /** Every variable it may set, as its manifest lists them (`provides.harnesses[].envNames`); absent: no list to hold to. */
  declared?: ReadonlySet<string>;
}

/**
 * Why `env` (what a harness's `env(context)` gave) may not be launched, naming the variable and never its value; undefined
 * when it passes. `env` comes from plugin code: anything but a plain object of strings is refused.
 */
export function harnessEnvProblem(env: unknown, rules: HarnessEnvRules): string | undefined {
  if (!isPlainMap(env)) return "its environment is not a map of variables";
  const names = Object.keys(env);
  if (names.length > HARNESS_ENV_MAX_VARIABLES) return `its environment sets more than ${HARNESS_ENV_MAX_VARIABLES} variables`;
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const name of names) {
    // A name that is none is not repeated (it is the plugin's text, and goes into the owner's status).
    if (!HARNESS_ENV_NAME.test(name)) return "its environment sets a variable whose name is none (letters, digits and _, not starting with a digit, at most 64)";
    const value: unknown = (env as Record<string, unknown>)[name];
    if (typeof value !== "string") return `its environment sets ${name} to something that is not text`;
    if (value.includes("\0")) return `its environment sets ${name} to text with a NUL character`;
    if (PROXY.test(name)) return `its environment sets ${name}, and where its bots' traffic goes is Household's alone (through its gateway)`;
    if (name === RELAY_TOKEN_VARIABLE || rules.coreNames.has(name)) return `its environment sets ${name}, which Household sets itself`;
    if (rules.keyNames.has(name)) return `its environment sets ${name}, a variable of one of its keys (a placeholder, or a fixed literal), which Household sets itself from the key the bot runs on`;
    if (credentialOrEndpointName(name)) return `its environment sets ${name}, which reads as a key, a token or where requests go: a harness's keys reach its bots only as Household's placeholders, through the kinds it declares`;
    if (rules.declared && !rules.declared.has(name)) return `its environment sets ${name}, which its manifest doesn't list (provides.harnesses[].envNames)`;
    bytes += encoder.encode(name).length + encoder.encode(value).length;
    if (bytes > HARNESS_ENV_MAX_BYTES) return `its environment is larger than ${HARNESS_ENV_MAX_BYTES / 1024} KiB`;
  }
  return undefined;
}
