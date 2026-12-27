import type { CapabilityKey } from "./scouts";
import { formatAllowEntry, isIpLiteral, parseEndpoint, sameEndpoint, type Endpoint } from "./network-policy";

/**
 * The owner's own secrets (a GitHub token, an npm token, …): unlike the agents' keys, whose hosts and headers
 * their adapters declare, a secret names its hosts itself. Its pets see only a placeholder, in an environment
 * variable; the gateway opens their requests to those hosts and, where the named header holds the placeholder
 * (as is, or inside `Basic` credentials, as git sends them), puts the value in its place. Nowhere else.
 */
export interface Secret {
  name: string;
  value: string;
  /** Exact `host[:port]`s (443 by default), never a wildcard. */
  hosts: Endpoint[];
  /** Lower case; `authorization` unless said. */
  header: string;
  /** The variable the pets get the placeholder in. */
  env: string;
  /** The owner's own words about it: for the web UI only. */
  note?: string;
  /** Keys of these capabilities only (in this house): never a pet's or a sideworker's, not even as a placeholder. */
  onlyForCapabilities?: string[];
}

/** A secret as a pet's VM and the gateway need it, without its value. */
export interface PlacedSecret {
  name: string;
  hosts: Endpoint[];
  header: string;
  env: string;
  placeholder: string;
}

export const DEFAULT_SECRET_HEADER = "authorization";

/**
 * What the value of a secret a plugin's credential source keeps starts with (`household-source:<source>:<account>`,
 * core/secret-sources.ts): such a value is a marker, never the credential itself.
 */
export const SOURCE_MARKER = "household-source:";

/** Whether a secret's value is a credential source's marker (well formed or not): a literal value never is. */
export const isSourceManaged = (value: string): boolean => value.startsWith(SOURCE_MARKER);

/** What a pet holds in place of a secret: plain, so a person reading its environment knows it for one. */
export const secretPlaceholder = (name: string) => `household-secret-${name}`;

/** Whether a provider key is for `house` (none named: for every house). */
export const availableTo = (item: { houses?: string[] }, house: string) => item.houses === undefined || item.houses.includes(house);

/** The secrets a house's pets get, from that house's own catalog. */
export function houseSecrets(secrets: readonly Secret[]): PlacedSecret[] {
  return secrets.filter((secret) => secret.onlyForCapabilities === undefined).map(({ name, hosts, header, env }) => ({ name, hosts, header, env, placeholder: secretPlaceholder(name) }));
}

/** A scout's gateway keys, from its capabilities: each a secret restricted to the capability it comes from. Nothing inherited. */
export function scoutSecrets(secrets: readonly Secret[], keys: readonly (CapabilityKey & { capability: string })[]): PlacedSecret[] {
  return keys.filter(key => key.via === "gateway").flatMap(key => {
    const secret = secrets.find(item => item.name === key.secret && item.onlyForCapabilities?.includes(key.capability));
    return secret ? [{ name: secret.name, hosts: secret.hosts, header: secret.header, env: secret.env, placeholder: secretPlaceholder(secret.name) }] : [];
  });
}

/**
 * The value of a scout's key that sits inside its VM, if its secret is restricted to that capability in this house. Never
 * a secret whose value a credential source gives (p4-design.md §5.2): that value reaches no VM, and its marker is no value.
 */
export function scoutVmSecret(secrets: readonly Secret[], key: CapabilityKey & { capability: string }): Secret | undefined {
  return secrets.find(item => item.name === key.secret && item.onlyForCapabilities?.includes(key.capability) && !isSourceManaged(item.value));
}

export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
// What Household sets in a pet's VM itself, or what would reroute or untrust its traffic.
const RESERVED_ENV = /^(PATH|HOME|USER|SHELL|LANG|TERM|PWD|HOSTNAME|.*_PROXY|SSL_CERT_.*|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|HOUSEHOLD_.*)$/;

/**
 * Why `name` cannot be a secret's variable, or undefined. `reserved`: the prefixes the harnesses keep for themselves
 * (`AgentAdapter.reservedEnv`), besides Household's own names.
 */
export function envProblem(name: string, reserved: readonly string[]): string | undefined {
  if (!ENV_NAME.test(name)) return "an environment variable: A–Z, 0–9 and _, not starting with a digit";
  if (RESERVED_ENV.test(name) || reserved.some((prefix) => name.startsWith(prefix))) return `${name} is set by Household or the agent itself`;
  return undefined;
}

/** A secret's host, or why it cannot be one (a wildcard, an IP address, not a host). */
export function secretHost(text: string): Endpoint | { problem: string } {
  const trimmed = text.trim().toLowerCase();
  if (trimmed.includes("*")) return { problem: `${trimmed}: a secret names exact hosts, never a wildcard` };
  const endpoint = parseEndpoint(trimmed);
  if (!endpoint) return { problem: `${trimmed}: not a host (example.com or example.com:8443)` };
  if (isIpLiteral(endpoint.host)) return { problem: `${trimmed}: name the host, not an IP address` };
  return endpoint;
}

/**
 * Which of `hosts` (as typed: `api.github.com:443` is `api.github.com`) are none of `among` (a source's declared hosts):
 * compared as endpoints, a host that isn't one left out (its own check says what is wrong with it).
 */
export function hostsOutside(hosts: readonly string[], among: readonly string[]): string[] {
  const declared = among.flatMap((text) => { const host = secretHost(text); return "problem" in host ? [] : [host]; });
  return hosts.filter((text) => { const host = secretHost(text); return !("problem" in host) && !declared.some((each) => sameEndpoint(each, host)); });
}

/** A starting point for a common secret: its hosts and variable (the header is `authorization` for all of them). */
export interface SecretPreset {
  id: string;
  label: string;
  hosts: string[];
  env: string;
}

export const SECRET_PRESETS: SecretPreset[] = [
  { id: "github", label: "GitHub", hosts: ["github.com", "api.github.com", "uploads.github.com", "raw.githubusercontent.com"], env: "GITHUB_TOKEN" },
  { id: "npm", label: "npm", hosts: ["registry.npmjs.org"], env: "NPM_TOKEN" },
  { id: "huggingface", label: "Hugging Face", hosts: ["huggingface.co"], env: "HF_TOKEN" },
];

/** «github.com, example.com:8443»: the default port left out. */
export const formatHosts = (hosts: readonly Endpoint[]) => hosts.map(formatAllowEntry);

/** What an edit that sends a secret to a new host without its value is refused with (values are write-only). */
export const SECRET_MOVED = "Enter the value again to change where this secret goes";
/** What an edit that changes a key's provider without its value is refused with. */
export const KEY_MOVED = "Enter the value again to change the key's provider";

/**
 * Whether `hosts` (as a form gives them; none: unchanged) add a host the secret does not go to now. A kept value
 * (write-only: nobody re-enters what they cannot see) goes only where it went: a host added takes the value again.
 * Removing one, reordering or writing one otherwise (`Example.com:443`) moves nothing.
 */
export function secretMoves(saved: readonly Endpoint[], hosts: readonly string[] | undefined): boolean {
  if (hosts === undefined) return false;
  const now = new Set(formatHosts(saved));
  return hosts.some((text) => { const found = secretHost(text); return "problem" in found || !now.has(formatAllowEntry(found)); });
}

/**
 * A header value with the placeholder replaced by the value: where it stands as is (`Bearer …`, `token …`), or
 * inside `Basic` credentials (`user:placeholder`, base64). Undefined when the placeholder is in neither.
 */
export function fillPlaceholder(header: string, placeholder: string, value: string): string | undefined {
  // Names may share a prefix (github and github-atlas); only a complete placeholder selects a credential.
  const escaped = placeholder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const token = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g");
  const replace = (text: string): string | undefined => {
    let matched = false;
    const result = text.replace(token, () => { matched = true; return value; });
    return matched ? result : undefined;
  };
  const filled = replace(header);
  if (filled !== undefined) return filled;
  const basic = /^basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!basic) return undefined;
  const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
  const credentials = replace(decoded);
  return credentials === undefined ? undefined : `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

/** The most hosts one secret goes to: what the admin's routes take, and the CLI checks with Household stopped too. */
export const SECRET_HOSTS_MAX = 20;
