import { z } from "zod";
import type { ConnectorWritePolicy } from "./connector-write-policy";
import type { ConnectFlowKind, ConnectFlowSpec, FormField } from "./plugin";

/*
 * The frame core keeps around every connect flow of a plugin's connector kind (p4-design.md §3.3, M4): pure checks of
 * what the plugin hands back (the URL the owner's browser is sent to) and of what the owner pastes, the fields a flow
 * asks, and the one path the sign-in page may return to. The plugin is given only what passed: a code, never an address.
 */

/** How long a flow under way waits for its owner, and how many of a kind may wait at once. */
export const FLOW_TTL_MS = 10 * 60_000;
export const FLOW_CAP = 20;
/** The most a device code may be polled at: never faster than this. */
export const DEVICE_MIN_INTERVAL_S = 5;
/** How long a device code is waited for at most, whatever the provider says. */
export const DEVICE_MAX_WAIT_S = 30 * 60;
/** The longest code the provider may hand back in a redirect. */
export const CODE_MAX = 4096;

/** A connector kind, as a path segment (`provides.connectors`). */
export const CONNECTOR_KIND_SEGMENT = "[a-z][a-z0-9]{1,30}";

/**
 * The places `/login` may send a browser after signing in (`next`): a flow's begin link the CLI printed, and the admin's
 * setup (`house onboard`'s link). Anything else goes to the admin's start page, so the sign-in link is never an open
 * redirect.
 */
export const BEGIN_LINK = new RegExp(`^/api/connectors/${CONNECTOR_KIND_SEGMENT}/begin/[A-Za-z0-9_-]{43}$`);

/** The admin's guided setup, where `house onboard`'s sign-in link lands. */
export const SETUP_PATH = "/setup";

/** Where `/login` sends a browser once it is signed in: `next` when it is a flow's begin link or the setup, else the start page. */
export const signedInPath = (next: string | null | undefined): string => (typeof next === "string" && (next === SETUP_PATH || BEGIN_LINK.test(next)) ? next : "/");

/**
 * The cookie that lets a provider's redirect back to a kind's callback carry the owner's session (the dashboard's is
 * SameSite=Strict, so a top-level return from the provider's site comes without it): ten minutes, its path the
 * callback's alone, never accepted anywhere else.
 */
export const oauthCookieName = (port: string) => `household_oauth_${port}`;
export const oauthCookie = (port: string, kind: string, session: string, clear = false) =>
  `${oauthCookieName(port)}=${clear ? "" : session}; HttpOnly; SameSite=Lax; Path=/api/connectors/${kind}/callback; Max-Age=${clear ? 0 : FLOW_TTL_MS / 1000}`;

/** A kind's callback path, the redirect of its `oauth` flows. */
export const callbackPath = (kind: string) => `/api/connectors/${kind}/callback`;

/** A host as a manifest's `browserHosts` holds it: lower case, no trailing dot. */
const canonicalHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

/**
 * The URL a plugin's `authorize` gave, checked before the owner's browser is sent to it (§3.3 oauth step 2): https on a
 * host the manifest declares (`browserHosts`, the default port), no user or password, carrying exactly this flow's
 * `state` and PKCE challenge with exactly one `code_challenge_method=S256` (a provider's default without one is plain),
 * and its `redirect_uri`, when it has one, exactly core's. The URL, or why not.
 */
export function checkedAuthorizeUrl(raw: unknown, expect: { browserHosts: readonly string[]; state: string; challenge: string; redirectUri: string }): { url: URL } | { refused: string } {
  const text = raw instanceof URL ? raw.href : typeof raw === "string" ? raw : undefined;
  if (text === undefined || text.length > 8192) return { refused: "it gave no sign-in address" };
  const url = URL.parse(text);
  if (!url) return { refused: "it gave no sign-in address" };
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") return { refused: "its sign-in address is not a plain https address" };
  if (!expect.browserHosts.map(canonicalHost).includes(canonicalHost(url.hostname))) return { refused: `its sign-in address is on ${canonicalHost(url.hostname)}, which its manifest does not name (household.connect.browserHosts)` };
  const params = url.searchParams;
  if (params.getAll("state").length !== 1 || params.get("state") !== expect.state) return { refused: "its sign-in address does not carry this sign-in's state" };
  if (params.getAll("code_challenge").length !== 1 || params.get("code_challenge") !== expect.challenge) return { refused: "its sign-in address does not carry this sign-in's challenge" };
  if (params.getAll("code_challenge_method").length !== 1 || params.get("code_challenge_method") !== "S256") return { refused: "its sign-in address does not ask for its challenge as S256 (code_challenge_method)" };
  const redirects = params.getAll("redirect_uri");
  if (redirects.length > 1 || (redirects.length === 1 && redirects[0] !== expect.redirectUri)) return { refused: "its sign-in address returns somewhere other than Household's own" };
  return { url };
}

/**
 * What the owner pasted after a `paste` flow's sign-in (§3.3 paste step 2), checked as Household always checked it: an
 * address whose origin and path are the flow's redirect, with no user, password or `#`, exactly one `state`, at most
 * one `code` of at most `CODE_MAX` characters. Its `state` (matched against an open flow by the caller), its code, or
 * that the owner did not allow it (an `error`); else why it is refused, in the owner's words.
 */
export function checkedPaste(text: unknown, redirectUri: string): { state: string; code: string } | { state: string; denied: true } | { refused: string } {
  const refused = { refused: "That is not the address the sign-in ended on: copy the whole address from the browser's address bar, and paste it here" };
  if (typeof text !== "string" || text.length > 16_384) return refused;
  const url = URL.parse(text.trim());
  const redirect = URL.parse(redirectUri);
  if (!url || !redirect) return refused;
  if (url.username !== "" || url.password !== "" || url.hash !== "" || `${url.protocol}//${url.host}${url.pathname}` !== `${redirect.protocol}//${redirect.host}${redirect.pathname}`) return refused;
  const params = url.searchParams;
  if (params.getAll("state").length !== 1 || params.getAll("code").length > 1) return refused;
  const state = params.get("state") ?? "";
  if (!state) return refused;
  if (params.has("error")) return { state, denied: true };
  const code = params.get("code") ?? "";
  if (!code || code.length > CODE_MAX) return refused;
  return { state, code };
}

/**
 * A provider's redirect to a kind's callback (§3.3 oauth step 3): exactly one `state`, at most one `code` (of at most
 * `CODE_MAX`); an `error` is the owner's no. Undefined when it is no such redirect.
 */
export function callbackParams(url: URL): { state: string; code: string } | { state: string; denied: true } | undefined {
  const params = url.searchParams;
  if (params.getAll("state").length !== 1 || params.getAll("code").length > 1) return undefined;
  const state = params.get("state") ?? "";
  if (!state) return undefined;
  if (params.has("error")) return { state, denied: true };
  const code = params.get("code") ?? "";
  if (!code || code.length > CODE_MAX) return undefined;
  return { state, code };
}

/** A device flow's start, as core waits on it: its code, its https page on a declared host, its pace and its end. Or why not. */
export function checkedDeviceStart(raw: unknown, browserHosts: readonly string[]): { userCode: string; verificationUri: string; intervalS: number; expiresInS: number; handle: string } | { refused: string } {
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { userCode, verificationUri, intervalS, expiresInS, handle } = given;
  if (typeof userCode !== "string" || !/^[\x20-\x7e]{1,64}$/.test(userCode) || userCode.trim() !== userCode) return { refused: "it gave no code to enter" };
  if (typeof handle !== "string" || handle.length === 0 || handle.length > 4096) return { refused: "it gave no way to ask for the result" };
  const page = typeof verificationUri === "string" && verificationUri.length <= 2000 ? URL.parse(verificationUri) : null;
  if (!page || page.protocol !== "https:" || page.username || page.password || page.port !== "" || !browserHosts.map(canonicalHost).includes(canonicalHost(page.hostname))) return { refused: "its page to enter the code on is not an https page on a host its manifest names (household.connect.browserHosts)" };
  const whole = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback);
  return { userCode, verificationUri: page.href, handle, intervalS: Math.max(DEVICE_MIN_INTERVAL_S, Math.min(whole(intervalS, DEVICE_MIN_INTERVAL_S), 60)), expiresInS: Math.min(whole(expiresInS, 900), DEVICE_MAX_WAIT_S) };
}

/** A connection's id as a flow or a plugin names it: one path segment, printable, not a word core's paths use. */
export const CONNECTION_ID = /^(?!(?:flows|access)$)[A-Za-z0-9._:@-]{1,200}$/;

/** What a flow's handler gave back as its new connection, checked; or why not. */
export function checkedNewConnection(raw: unknown): { connection: string; account: string; accountId: string } | { refused: string } {
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { connection, account, accountId } = given;
  if (typeof connection !== "string" || !CONNECTION_ID.test(connection)) return { refused: "it gave a connection without a usable id" };
  if (typeof accountId !== "string" || accountId.length === 0 || accountId.length > 500) return { refused: "it gave a connection without its account's identity" };
  const shown = typeof account === "string" ? account.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 200) : "";
  return { connection, account: shown || accountId.slice(0, 200), accountId };
}

/** The most a string field may hold unless its spec says less (and at most). */
export const FIELD_MAX = 8192;

/** Names a flow's field may not have: who connects and for whom is core's, never a field's. */
const IDENTITY_FIELDS = new Set(["house", "workspace", "pet", "bot", "bots", "agent", "pets", "writepolicy", "access"]);

/** Why a flow's spec can't be offered (its fields), or undefined: what `describe` is checked for. */
export function flowSpecProblem(spec: unknown): string | undefined {
  const flow = spec && typeof spec === "object" ? (spec as Partial<ConnectFlowSpec>) : undefined;
  if (!flow || !["oauth", "paste", "device", "form"].includes(flow.kind as string)) return "a connect flow is oauth, paste, device or form";
  if (typeof flow.label !== "string" || !/^[^\p{Cc}\p{Cf}]{1,80}$/u.test(flow.label)) return `its ${flow.kind} flow needs a label of one short line`;
  if (flow.reconnect !== undefined && typeof flow.reconnect !== "boolean") return `its ${flow.kind} flow's reconnect is true or false`;
  if (flow.redirect !== undefined && (flow.kind !== "paste" || typeof flow.redirect !== "string")) return `only a paste flow names its redirect, as one of its manifest's pasteRedirects`;
  if (flow.fields === undefined) return undefined;
  if (!Array.isArray(flow.fields) || flow.fields.length > 20) return `its ${flow.kind} flow has at most 20 fields, in a list`;
  const keys = new Set<string>();
  for (const field of flow.fields as unknown[]) {
    const each = field && typeof field === "object" ? (field as Record<string, unknown>) : {};
    const key = each.key;
    if (typeof key !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) return `its ${flow.kind} flow has a field whose key is not a short name`;
    if (IDENTITY_FIELDS.has(key.toLowerCase())) return `its ${flow.kind} flow asks ${key}: who connects, the bots and their access are Household's`;
    if (keys.has(key)) return `its ${flow.kind} flow has two fields ${key}`;
    keys.add(key);
    if (typeof each.label !== "string" || !/^[^\p{Cc}\p{Cf}]{1,80}$/u.test(each.label)) return `its field ${key} needs a label of one short line`;
    if (each.hint !== undefined && (typeof each.hint !== "string" || each.hint.length > 300 || /[\p{Cc}\p{Cf}]/u.test(each.hint))) return `its field ${key}'s hint is one line of at most 300 characters`;
    if (each.type === "string") {
      if (each.maxLength !== undefined && (typeof each.maxLength !== "number" || !Number.isInteger(each.maxLength) || each.maxLength < 1 || each.maxLength > FIELD_MAX)) return `its field ${key}'s maxLength is 1 to ${FIELD_MAX}`;
      continue;
    }
    if (each.type === "boolean") continue;
    if (each.type !== "enum" && each.type !== "enums") return `its field ${key} is a string, enum, enums or boolean`;
    const options = each.options;
    if (!Array.isArray(options) || options.length === 0 || options.length > 50) return `its field ${key} has 1 to 50 options`;
    const values = new Set<string>();
    for (const option of options as unknown[]) {
      const { value, label } = option && typeof option === "object" ? (option as Record<string, unknown>) : {};
      if (typeof value !== "string" || !/^[\x21-\x7e]{1,100}$/.test(value) || values.has(value)) return `its field ${key} has an option without a short value of its own`;
      if (typeof label !== "string" || !/^[^\p{Cc}\p{Cf}]{1,80}$/u.test(label)) return `its field ${key}'s option ${value} needs a label of one short line`;
      values.add(value);
    }
  }
  // Each default is a value its field takes (a secret has none: it is never shown, so never filled in).
  for (const field of flow.fields as FormField[]) {
    const given = (field as { default?: unknown }).default;
    if (given === undefined) continue;
    if (field.type === "string" && field.secret) return `its field ${field.key} is secret, so it has no default`;
    if (!flowFieldsSchema([field]).safeParse({ [field.key]: given }).success) return `its field ${field.key}'s default is not a value it takes`;
  }
  return undefined;
}

/**
 * What a flow begun without some of its fields is given for them: its fields' defaults, then (a reconnect) what its
 * connection says it has (`ConnectionView.fields`, only keys and values the flow's fields take), then what was given.
 */
export function flowFieldsWithDefaults(fields: readonly FormField[] = [], given: Record<string, unknown>, connection?: Record<string, unknown>): Record<string, unknown> {
  const defaults = Object.fromEntries(fields.flatMap((field) => ((field as { default?: unknown }).default === undefined ? [] : [[field.key, (field as { default?: unknown }).default]])));
  const kept = connection ? Object.fromEntries(Object.entries(connection).filter(([key, value]) => fields.some((field) => field.key === key && !(field.type === "string" && field.secret)) && flowFieldsSchema(fields).safeParse({ [key]: value }).success)) : {};
  return { ...defaults, ...kept, ...given };
}

/**
 * A flow's fields as the owner gave them, checked against its spec (only its own keys; each of its type, an option
 * among its options, a string within its bound): the zod schema of them. A field left out stays out.
 */
export function flowFieldsSchema(fields: readonly FormField[] = []): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  for (const field of fields) {
    const options = field.type === "enum" || field.type === "enums" ? field.options.map((option) => option.value) : [];
    shape[field.key] = (field.type === "string" ? z.string().max(field.maxLength ?? FIELD_MAX)
      : field.type === "boolean" ? z.boolean()
      : field.type === "enum" ? z.string().refine((value) => options.includes(value), "not one of its options")
      : z.array(z.string().refine((value) => options.includes(value), "not one of its options")).max(options.length).refine((values) => new Set(values).size === values.length, "an option twice")).optional();
  }
  return z.strictObject(shape) as z.ZodType<Record<string, unknown>>;
}

/** A flow's fields that are secret (write-only): what core marks for redaction and never echoes. */
export const secretFieldKeys = (fields: readonly FormField[] = []): string[] => fields.filter((field) => field.type === "string" && field.secret === true).map((field) => field.key);

/**
 * The page a `paste` flow's sign-in ends on: the one its spec names (`redirect`, one of the manifest's
 * `pasteRedirects`), else the manifest's only entry; undefined when that can't be told (none, or several unnamed).
 */
export const pasteRedirectOf = (spec: Pick<ConnectFlowSpec, "redirect">, pasteRedirects: readonly string[]): string | undefined =>
  spec.redirect !== undefined ? (pasteRedirects.includes(spec.redirect) ? spec.redirect : undefined) : pasteRedirects.length === 1 ? pasteRedirects[0] : undefined;

/** What the admin and the CLI are shown of a kind's flows (`ConnectorSummary.flows`): their specs, nothing of the plugin's code. */
export interface ConnectFlowView {
  kind: ConnectFlowKind;
  label: string;
  fields: FormField[];
  reconnect: boolean;
}

/** A flow as the admin and the CLI see it (`GET …/flows/<id>`). */
export interface FlowView {
  id: string;
  flow: ConnectFlowKind;
  status: "pending" | "connected" | "failed";
  expiresAt: string;
  connection?: string;
  account?: string;
  error?: string;
  url?: string;
  link?: string;
  userCode?: string;
  verificationUri?: string;
  interval?: number;
}

/** A connection of a plugin's kind as the admin and the CLI list it: the plugin's view joined with Household's binding. */
export interface PluginConnectionView {
  id: string;
  account: string;
  services: string[];
  writable: string[];
  bots: string[];
  access: ConnectorWritePolicy;
  needsReconnect: boolean;
  trouble?: string;
  /** What a reconnect of it starts from (`ConnectionView.fields`, checked). */
  fields?: Record<string, unknown>;
}
