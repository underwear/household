import type { SubscriptionMarker } from "./agent";
import type { BackupData } from "./backup-data";
import type { CredentialSource, LegacySweepSpec } from "./credential-source";
import type { Endpoint } from "./network-policy";
import type { Provider } from "./keys";
import type { SigninSetup } from "./onboarding";

/*
 * The shipped facts of a plugin's key source (p68-design.md §2.1): what core knows of a sign-in source without its
 * plugin, from Household's registry alone (`LegacyGrant.signinSource`), whatever plugin is installed, on, off, failed or
 * overridden. Core checks everything a sign-in hands it against these before anything is staged, reset or shown: the
 * files by their schemas, the account by the marker's pattern, the metadata against the account (H1), the result for an
 * echo of the code or of a token (H4), the link a sign-in shows by its pin. Data and pure functions only.
 */

/** One file of a key's sign-in folder: its name, its bound, and its schema (pure: a problem, or undefined). */
export interface SigninFileFacts {
  readonly name: string;
  readonly maxBytes: number;
  /** Why `text` is not this file as the source writes it (shape only, never its values in the words); undefined: it is. */
  readonly check: (text: string) => string | undefined;
}

/** Where the owner-facing fields of a sign-in are, in its metadata file (JSON): field names of its top-level object. */
export interface SigninMetaFacts {
  /** The file (one of `files`, never the canonical one). */
  readonly file: string;
  /** The field holding the account (the organization): it must equal the checked account. */
  readonly account: string;
  readonly email?: string;
  readonly orgName?: string;
  /**
   * Where an older release kept the email (M4: one that release says in its bots' chats after a downgrade). Shown to the
   * owner when `email` is absent; never written by a new sign-in (left out of what C0 keeps), kept as it was by a renewal.
   */
  readonly legacyEmail?: string;
  /**
   * The metadata file's fields as core reads them, for a file that is not a flat JSON object of them (pure; undefined
   * when it doesn't parse): ChatGPT's store, whose account and email are in its tokens' claims (P6.9). With it, the
   * metadata file may be the canonical file itself; core then never rewrites it (no safe projection: a shown field that
   * fails its check is not shown, checked again at display time), and no renewal writes it (`writeMeta` refused).
   */
  readonly fields?: (text: string) => Readonly<Record<string, unknown>> | undefined;
}

/**
 * A sign-in source's link, pinned: its origin and path exactly, these parameters with these values, these present; and,
 * when `query` is given, its whole query (without `?`) of that anchored pattern (a short link of one opaque part).
 */
export interface SigninLinkPin {
  readonly origin: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly required: readonly string[];
  readonly query?: RegExp;
}

/** When a sign-in's current token runs out and when the sign-in itself ends (epoch ms), as its canonical file says. */
export interface SigninTimes { readonly expiresAt?: number; readonly endsAt?: number }

/** What Household ships of a plugin's key source (`LegacyGrant.signinSource`). */
export interface SigninFacts {
  /** Its id: a key source of exactly this id, of the registry's plugin, keeps these keys. */
  readonly id: string;
  /** What people sign in to through it ("Claude"), in messages. */
  readonly service: string;
  readonly provider: Provider;
  /** The harnesses whose bots run on its keys: only these may declare a use of it. */
  readonly harnesses: readonly string[];
  /** The hosts its tokens may go to (`host`, or `host:port` when not 443). */
  readonly hosts: readonly string[];
  /** Its keys' marker: `prefix` + an account matching `account` (anchored). */
  readonly marker: { readonly prefix: string; readonly account: RegExp; readonly label: string };
  /** Its folder beside household.yaml: one folder per key in it. */
  readonly folder: string;
  /** The files a key's folder holds; `canonical` names the one a renewal rotates. */
  readonly files: readonly SigninFileFacts[];
  readonly canonical: string;
  readonly meta: SigninMetaFacts;
  /** A code typed back: its whole shape. */
  readonly code: RegExp;
  /** Its link's pin, or the pins of the forms it may take (each measured on the shipped harness). */
  readonly link: SigninLinkPin | readonly SigninLinkPin[];
  /** The plans a sign-in may say it is on; absent: it says none. */
  readonly plans?: readonly string[];
  /** The note every key it adds gets (fixed: never what a provider said). */
  readonly note: string;
  /** Notes older releases wrote from a provider's answer (an email, an org name): shown as `note` instead (M4). */
  readonly legacyNote?: RegExp;
  /** The reviewed status command, the only one a verify-only lease runs (M3): exactly these parts. */
  readonly status: readonly string[];
  /** The exchange command a renewal dispatches (m2): exactly these parts, once per lease. */
  readonly exchange: readonly string[];
  /**
   * What the exchange is sent by stdin (P6.9 H3): `canonical`, the canonical file's bytes as they are. Core then binds
   * their digest to the lease at the spawn, and a candidate is kept only while the canonical file is still those bytes
   * (one written meanwhile from outside is kept, the rotation set aside). Absent: what it sends is the plugin's own.
   */
  readonly exchangeStdin?: "canonical";
  /**
   * The secret values of a set of the source's files, parsed (H9): what no account or shown field may echo. Pure; a file
   * that doesn't parse gives none.
   */
  readonly secrets: (files: Readonly<Record<string, string>>) => readonly string[];
  /** Days before a sign-in ends its bots' chats are reminded; absent: never. */
  readonly remindDays?: number;
  /**
   * The one value of its canonical file the gateway may serve (an access token, never the refresh token), pure;
   * absent: any secret of the file (`secrets`).
   */
  readonly published?: (canonical: string) => string | undefined;
  /**
   * The credential a canonical file carries (its refresh token), pure; undefined when it doesn't parse. What tells a real
   * replacement from the same sign-in rewritten or reformatted (P6.9 round 2, H-A): core compares it, never the bytes.
   */
  readonly credential?: (canonical: string) => string | undefined;
  /** Its canonical file's times (pure; undefined when it doesn't parse): the owner's `expiresAt`, reminders' end. */
  readonly times?: (canonical: string) => SigninTimes | undefined;
  /** What signing in through it means for the owner, said before a sign-in starts (plain sentences). */
  readonly about?: readonly string[];
  /** How setup offers its sign-in (the admin's setup and Keys, `house onboard`). */
  readonly setup?: SigninSetup;
  /** Its data in a backup: absent, excluded with the marker's label. */
  readonly backup?: BackupData;
  /**
   * How a sign-in is made (P6.9): `code` (absent), a link out and a code typed back (`CodeFlow`); `device`, a pinned page
   * and a device code of `code`'s shape shown to the owner, entered there (`DeviceFlow`): the link and the code are both
   * checked by core before either is shown.
   */
  readonly connect?: "code" | "device";
  /** What older releases left in its folder (P6.4's attempts and renewal scratch), swept by core at a start (P6.9). */
  readonly legacy?: LegacySweepSpec;
  /** What its sign-in VMs are known to try and be refused, harmlessly (an audit line, never a warning). */
  readonly vmExpectedMisses?: readonly Endpoint[];
}

/** The pins of `facts`' link, as a list. */
export const linkPins = (facts: Pick<SigninFacts, "link">): readonly SigninLinkPin[] => (isPinList(facts.link) ? facts.link : [facts.link]);
const isPinList = (link: SigninLinkPin | readonly SigninLinkPin[]): link is readonly SigninLinkPin[] => Array.isArray(link);

/** Plain names of a store (its folder, each file): one lower-case segment, no dotfile. */
const STORE_NAME = /^(?=.{1,63}$)[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;

/** Why `facts` can't be a source's (a build's mistake, never an owner's): words, or undefined. */
export function signinFactsProblem(facts: SigninFacts): string | undefined {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(facts.id)) return "its id is not a plain name";
  if (!facts.marker.prefix.endsWith(":") || facts.marker.prefix.length < 2) return "its marker's prefix ends with ':'";
  if (!facts.marker.account.source.startsWith("^") || !facts.marker.account.source.endsWith("$")) return "its marker's account pattern is anchored";
  if (!STORE_NAME.test(facts.folder)) return "its folder is not a plain name";
  const names = facts.files.map((file) => file.name);
  if (!names.length || !names.every((name) => STORE_NAME.test(name)) || new Set(names).size !== names.length) return "its files are plain names, at least one, each once";
  if (!names.includes(facts.canonical)) return "its canonical file is one of its files";
  if (!names.includes(facts.meta.file) || (facts.meta.file === facts.canonical && facts.meta.fields === undefined)) return "its metadata file is one of its files, not the canonical one (unless its fields are read from it)";
  if (facts.files.some((file) => !Number.isSafeInteger(file.maxBytes) || file.maxBytes < 1 || file.maxBytes > 1_048_576)) return "each file's bound is at most 1 MiB";
  if (!facts.code.source.startsWith("^") || !facts.code.source.endsWith("$")) return "its code pattern is anchored";
  // An empty status command: a verification decides by the candidate's own content (a parsed store), no command runs.
  if (!facts.status.every((part) => typeof part === "string" && part.length > 0)) return "its status command has parts";
  if (!facts.exchange.length || !facts.exchange.every((part) => typeof part === "string" && part.length > 0)) return "its exchange command has parts";
  const pins = linkPins(facts);
  if (!pins.length || pins.some((pin) => !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(pin.origin) || !pin.path.startsWith("/"))) return "its link is pinned to an https origin and a path";
  if (pins.some((pin) => pin.query !== undefined && (!pin.query.source.startsWith("^") || !pin.query.source.endsWith("$")))) return "its link's query pattern is anchored";
  if (!facts.harnesses.length) return "it names the harnesses its keys run on";
  return undefined;
}

/** The marker of `facts` as `SubscriptionMarker` (the harness use's and the config's view of it). */
export function signinMarker(facts: SigninFacts): SubscriptionMarker {
  return Object.freeze({
    prefix: facts.marker.prefix,
    label: facts.marker.label,
    account: (value: string) => {
      if (!value.startsWith(facts.marker.prefix)) return undefined;
      const account = value.slice(facts.marker.prefix.length);
      return facts.marker.account.test(account) ? account : undefined;
    },
  });
}

/** Key value naming `account` of `facts`. */
export const markerValue = (facts: Pick<SigninFacts, "marker">, account: string) => `${facts.marker.prefix}${account}`;

/** Whether a key (as household.yaml has it) is a sign-in of `facts`: its provider, its value starting with the marker. */
export const namesFacts = (facts: Pick<SigninFacts, "provider" | "marker">, key: { provider: string; value: string }): boolean =>
  key.provider === facts.provider && key.value.startsWith(facts.marker.prefix);

/** A run of this many characters or more of `[A-Za-z0-9_-]` reads as a token (never shown, never let into a marker). */
const TOKEN_RUN = /[A-Za-z0-9_-]{24,}/g;

/** The token-shaped runs of `text` (what a credentials file's secrets look like). */
export const tokenRuns = (text: string): string[] => [...text.matchAll(TOKEN_RUN)].map((match) => match[0]);

/**
 * The token-shaped runs of canonical file `canonical` that count as its secrets: all of them, but the account's own text
 * for a source whose canonical file embeds the account (its own metadata: ChatGPT's store). C0 and the owner's display
 * share this rule (P6.9 round 2).
 */
export const canonicalRuns = (facts: Pick<SigninFacts, "meta" | "canonical">, canonical: string, account: string): string[] =>
  tokenRuns(canonical).filter((run) => facts.meta.file !== facts.canonical || run !== account);

/** The shortest run of a code taken as its echo in a shown field (hidden then, never a refusal). */
const CODE_RUN = 4;
/** The shortest run of a code taken as its echo in the account (a refusal: longer, so a coincidence is rare, m1). */
const ACCOUNT_CODE_RUN = 6;
/** The shortest run of a known token taken as its echo. */
const SECRET_RUN = 8;

/** Whether `field` holds a run of at least `length` characters of `secret` (case kept; a shorter secret whole). */
function holdsRun(field: string, secret: string, length: number): boolean {
  const run = Math.min(length, secret.length);
  if (run === 0 || field.length < run) return false;
  for (let at = 0; at + run <= secret.length; at++) if (field.includes(secret.slice(at, at + run))) return true;
  return false;
}

/**
 * What a sign-in's answer may not echo: the code typed back (each of its components, as typed: a `code#state` is two),
 * the token values its files hold, and the words that make a value a key (its marker's prefix, the key's name prefix).
 */
export interface EchoContext {
  /** The code typed for this sign-in, while it is known (until its save is decided). */
  readonly code?: string;
  /** Known secret values (the token-shaped runs of the canonical file, published tokens). */
  readonly secrets: readonly string[];
  /** Prefixes no shown field may hold (the markers' prefixes). */
  readonly prefixes: readonly string[];
}

/** The components of a typed code an echo check looks for: the whole of it and each part between `#`, `&` or `=`. */
const codeParts = (code: string): string[] => [...new Set([code, ...code.split(/[#&=]/)].filter((part) => part.length > 0))];

/**
 * Whether `field` echoes anything of `echo`: a run of `codeRun` characters of a code component at least that long (a
 * shorter component — `#s`, `x=1` — is no evidence: m1), an 8-character run of a known secret, or a prefix.
 */
export function echoes(field: string, echo: EchoContext, codeRun: number = CODE_RUN): boolean {
  if (echo.code !== undefined && codeParts(echo.code).some((part) => part.length >= codeRun && holdsRun(field, part, codeRun))) return true;
  if (echo.secrets.some((secret) => secret.length >= SECRET_RUN && holdsRun(field, secret, SECRET_RUN))) return true;
  return echo.prefixes.some((prefix) => prefix.length > 0 && field.includes(prefix));
}

/** An email as the owner may see it: `local@domain.tld`, ASCII, at most 254 characters, no spaces or controls. */
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * Whether an owner-facing field passes core's check (§2.3, H4): its shape (an email's, or at most 100 printable
 * characters), no token-shaped run, and no echo of the code, a known secret or a key's prefix (`echoes`).
 */
export function shownFieldProblem(kind: "email" | "orgName", value: unknown, echo: EchoContext): boolean {
  if (typeof value !== "string" || value.length === 0) return true;
  if (kind === "email" && (value.length > 254 || !EMAIL.test(value))) return true;
  if (kind === "orgName" && (value.length > 100 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) || value.trim() !== value)) return true;
  if (tokenRuns(value).length) return true;
  return echoes(value, echo);
}

/** A sign-in's answer, as its plugin's flow gives it (`CodeFlow.finish`), untrusted. */
export interface SigninResultIn { files?: unknown; account?: unknown; plan?: unknown }

/** A sign-in's answer checked (C0): exactly its files (the safe projection of its metadata), its account and plan. */
export interface CheckedSignin {
  readonly files: Readonly<Record<string, string>>;
  readonly account: string;
  readonly plan?: string;
}

/** Why a sign-in's answer is refused, in fixed words (never what it held). */
export type SigninRefusal =
  | "malformed" // not its files, too large, not text, not its schema
  | "account" // no account of the marker's shape
  | "plan" // a plan it may not say
  | "mismatch" // its metadata names another account
  | "echo"; // its account echoes the code or a token

/** What each refusal says to the owner. */
export const SIGNIN_REFUSED_WORDS: Readonly<Record<SigninRefusal, string>> = {
  malformed: "the sign-in's answer was not what Household expects: nothing was saved; sign in again",
  account: "the sign-in's answer named no account Household can keep: nothing was saved; sign in again",
  plan: "the sign-in's answer named a plan Household doesn't know: nothing was saved; sign in again",
  mismatch: "the sign-in's answer didn't agree on its account: nothing was saved; sign in again",
  echo: "the sign-in's answer repeated its code or a token: nothing was saved; sign in again",
};

/** Bytes of `text` in UTF-8. */
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** A JSON object's fields, or undefined (not an object). */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

/**
 * The metadata file's fields (`text`) as core reads them: its source's own reading (`meta.fields`), else its top-level
 * JSON object. A copy (core may drop a field from it); undefined when it doesn't parse or the reading throws.
 */
export function metaFields(facts: Pick<SigninFacts, "meta">, text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  if (facts.meta.fields === undefined) return jsonObject(text);
  try {
    const read = facts.meta.fields(text);
    return read && typeof read === "object" && !Array.isArray(read) ? { ...read } : undefined;
  } catch { return undefined; }
}

/** The account the metadata file `text` names, as core reads it (`metaFields`); undefined when none. */
export const metaAccount = (facts: Pick<SigninFacts, "meta">, text: string | undefined): unknown => metaFields(facts, text)?.[facts.meta.account];

/**
 * C0 (§3.5, with H1 and H4): a sign-in's answer checked before anything is staged or reset. Exactly the declared files,
 * each text within its bound (no NUL, well formed) and of its schema; an account of the marker's shape; a plan it may
 * say; its metadata naming that very account; an account that echoes neither the code nor a token. The metadata's
 * owner-facing fields that fail the display check are left out of what is kept (the safe projection, persisted).
 * Values are copied once.
 */
export function checkSignin(facts: SigninFacts, given: SigninResultIn, echo: EchoContext): CheckedSignin | { refused: SigninRefusal } {
  const raw = given && typeof given === "object" ? given : {};
  const files = raw.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return { refused: "malformed" };
  const names = Object.keys(files);
  if (names.length !== facts.files.length || !facts.files.every((file) => Object.hasOwn(files, file.name))) return { refused: "malformed" };
  const copied: Record<string, string> = {};
  for (const file of facts.files) {
    const text: unknown = (files as Record<string, unknown>)[file.name];
    if (typeof text !== "string" || text.includes("\u0000") || !text.isWellFormed() || utf8Bytes(text) > file.maxBytes) return { refused: "malformed" };
    if (file.check(text) !== undefined) return { refused: "malformed" };
    copied[file.name] = `${text}`;
  }
  const account = raw.account;
  if (typeof account !== "string" || !facts.marker.account.test(account)) return { refused: "account" };
  const plan = raw.plan;
  if (plan !== undefined && (typeof plan !== "string" || !(facts.plans ?? []).includes(plan))) return { refused: "plan" };
  const meta = metaFields(facts, copied[facts.meta.file]!);
  if (!meta || meta[facts.meta.account] !== account) return { refused: "mismatch" };
  // The account goes into the marker (household.yaml, backups): it may echo nothing typed and no secret of this very
  // sign-in, as the shipped parser reads its files (their actual values, not their escaped text: H9).
  let parsed: readonly string[] = [];
  try { parsed = facts.secrets(copied).filter((value) => typeof value === "string" && value.length > 0); } catch { parsed = []; }
  const secrets = [...echo.secrets, ...canonicalRuns(facts, copied[facts.canonical]!, account), ...parsed];
  const full: EchoContext = { ...echo, secrets };
  if (echoes(account, { ...full, prefixes: [] }, ACCOUNT_CODE_RUN)) return { refused: "echo" };
  // Its owner-facing fields: only those that pass are kept (a field that fails is left out, never stored to be hidden).
  // Where an older release kept the email is never written by a new sign-in (M4): that release says it in chats.
  let projected = false;
  if (facts.meta.legacyEmail !== undefined && Object.hasOwn(meta, facts.meta.legacyEmail)) { delete meta[facts.meta.legacyEmail]; projected = true; }
  for (const [kind, field] of [["email", facts.meta.email], ["orgName", facts.meta.orgName]] as const) {
    if (field === undefined || !Object.hasOwn(meta, field)) continue;
    if (!shownFieldProblem(kind, meta[field], full)) continue;
    // A file core never rewrites keeps the field: one that fails only for echoing the code (which display can't know
    // later) would be shown again after the sign-in, so such an answer is refused (P6.9 M4). Any other failure is the
    // same at display time (its shape, a token, a secret of the file), which hides it there.
    // Refused whenever it overlaps the code (M-B), whatever else hides it now: a live value that masks it today may be
    // gone tomorrow, and display never knows the code.
    if (facts.meta.fields !== undefined && echo.code !== undefined && echoes(String(meta[field]), { code: echo.code, secrets: [], prefixes: [] })) return { refused: "echo" };
    delete meta[field];
    projected = true;
  }
  // A file core reads through its source's own reading is never rewritten (its fields are inside its tokens): a field
  // that fails is simply never shown, checked again at display time.
  if (projected && facts.meta.fields === undefined) {
    const text = JSON.stringify(meta);
    const metaFile = facts.files.find((file) => file.name === facts.meta.file)!;
    if (metaFile.check(text) !== undefined || utf8Bytes(text) > metaFile.maxBytes) return { refused: "malformed" };
    copied[facts.meta.file] = text;
  }
  return Object.freeze({ files: Object.freeze(copied), account, ...(plan === undefined ? {} : { plan }) });
}

/** What the owner is shown of a sign-in (its admin's key view, `house key`): each field checked again as it is shown. */
export interface SigninDisplay { email?: string; orgName?: string }

/** The word a field that fails its check is shown as. */
export const HIDDEN_FIELD = "(hidden)";

/**
 * A key's sign-in as its owner is shown it, from its metadata file's text: each field checked at display time
 * (`shownFieldProblem`), shown as "(hidden)" when it fails; nothing when the file names another account (A4).
 */
export function signinDisplay(facts: SigninFacts, metaText: string | undefined, account: string, echo: EchoContext): SigninDisplay {
  const meta = metaFields(facts, metaText);
  if (!meta || meta[facts.meta.account] !== account) return {};
  const out: SigninDisplay = {};
  // An older release's pair keeps its email where that release wrote it (M4): shown, checked the same, when the new field is absent.
  const email = facts.meta.email !== undefined && Object.hasOwn(meta, facts.meta.email) ? facts.meta.email : facts.meta.legacyEmail;
  for (const [kind, field] of [["email", email], ["orgName", facts.meta.orgName]] as const) {
    if (field === undefined || !Object.hasOwn(meta, field)) continue;
    out[kind] = shownFieldProblem(kind, meta[field], echo) ? HIDDEN_FIELD : (meta[field] as string);
  }
  return out;
}

/**
 * The one link a sign-in's prompt holds, checked by its pin (§2.3): exactly one `https://` link, its origin and path
 * one pin's, each of that pin's parameters once with its value, each required one present and not empty, and its whole
 * query of the pin's pattern when it has one. Its URL, or why not.
 */
export function pinnedLink(facts: Pick<SigninFacts, "link">, prompt: unknown): { url: string } | { problem: string } {
  if (typeof prompt !== "string" || prompt.length > 8192) return { problem: "the sign-in gave no link" };
  const links = prompt.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  if (links.length !== 1) return { problem: "the sign-in gave no single link" };
  let url: URL;
  try { url = new URL(links[0]!); } catch { return { problem: "the sign-in's link is not a link" }; }
  if (url.username || url.password || url.hash) return { problem: "the sign-in's link is not where this sign-in goes" };
  return linkPins(facts).some((pin) => matchesPin(pin, url)) ? { url: url.href } : { problem: "the sign-in's link is not where this sign-in goes" };
}

/** Whether `url` is of pin `pin`: its origin and path, its pinned and required parameters, its query's pattern. */
function matchesPin(pin: SigninLinkPin, url: URL): boolean {
  if (url.origin !== pin.origin || url.pathname !== pin.path) return false;
  if (pin.query !== undefined && !pin.query.test(url.search.slice(1))) return false;
  for (const [name, value] of Object.entries(pin.params)) {
    const values = url.searchParams.getAll(name);
    if (values.length !== 1 || values[0] !== value) return false;
  }
  for (const name of pin.required) {
    const values = url.searchParams.getAll(name);
    if (values.length !== 1 || !values[0]) return false;
  }
  return true;
}

/** Why `code` is not a code of `facts` (fixed words), or undefined. */
export function codeProblem(facts: Pick<SigninFacts, "code">, code: unknown): string | undefined {
  if (typeof code !== "string" || code.length > 4096 || !facts.code.test(code.trim())) return "that is not the code the sign-in page shows: copy it again";
  return undefined;
}

/** The fixed codes a sign-in flow's failure is said by (§2.3): the plugin's own `signinRefused`, else `unfinished`. */
export const SIGNIN_FLOW_CODES = ["code-rejected", "expired", "login-failed", "unfinished"] as const;
export type SigninFlowCode = (typeof SIGNIN_FLOW_CODES)[number];

/**
 * A sign-in flow's failure as core classified it inside the host call (H1): its code alone. Whatever the plugin threw
 * (its text, a value it quoted) never leaves that call: no log, no owner, no error message carries it.
 */
export class SigninFlowRefused extends Error {
  constructor(readonly code: SigninFlowCode) { super(`sign-in flow: ${code}`); }
}

/** A plugin's thrown value classified (never read but for its `signinRefused` code, and never thrown again). */
export function signinFlowCode(thrown: unknown): SigninFlowCode {
  try {
    const code = thrown && typeof thrown === "object" ? (thrown as { signinRefused?: unknown }).signinRefused : undefined;
    return typeof code === "string" && (SIGNIN_FLOW_CODES as readonly string[]).includes(code) ? (code as SigninFlowCode) : "unfinished";
  } catch { return "unfinished"; }
}

/** Whether a key's note is one an older release generated from the provider's answer (M4): shown as the fixed note. */
export const legacyGeneratedNote = (facts: Pick<SigninFacts, "legacyNote">, note: string | undefined): boolean =>
  note !== undefined && facts.legacyNote !== undefined && facts.legacyNote.test(note);

/**
 * The declaration of a stored source as the rest of Household reads a credential source (`CredentialSource`), from its
 * shipped facts alone (p68-design.md §2.1): typed-marker and paste-over refusals, the Keys page, setup, offline facts,
 * reminders and backups find it whatever its plugin's state. It boots nothing and is never started (`stored`).
 */
export function staticSource(facts: SigninFacts): CredentialSource {
  return Object.freeze({
    id: facts.id,
    harness: facts.harnesses[0]!,
    marker: signinMarker(facts),
    provider: facts.provider,
    service: facts.service,
    folder: facts.folder,
    connect: facts.connect ?? ("code" as const),
    ...(facts.vmExpectedMisses ? { vmExpectedMisses: facts.vmExpectedMisses } : {}),
    ...(facts.about ? { about: facts.about } : {}),
    ...(facts.setup ? { setup: facts.setup } : {}),
    ...(facts.remindDays === undefined ? {} : { remindDays: facts.remindDays }),
    backup: facts.backup ?? { kind: "excluded" as const, label: facts.marker.label, why: `a restored Household signs in to ${facts.service} again` },
    stored: true as const,
  });
}
