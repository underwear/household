import { z } from "zod";
import { NAME_PATTERN } from "./names";
import type { ProviderSetup, SigninSetup } from "./onboarding";

/*
 * The words a plugin declares for setup (a harness's `setup`, a credential source's `setup` and `about`), checked where
 * the plugin host takes them (p6-design.md §2.2, the P6.1c review): the admin and `house onboard` show them to the owner,
 * so each is plain printable text on one line, capped, and a link in it goes to an https page only. Pure: zod alone.
 */

/** Characters no declared line may hold: control and format characters, line and paragraph separators. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Printable text on one line, trimmed, at most `max` characters. */
export const setupLine = (max: number) => z.string().trim().min(1).max(max).refine((value) => !UNPRINTABLE.test(value), "must be printable text on one line");

/** An https page: no user, nothing but `https:`; what a help link and a guide line's links must be. */
export function httpsPage(text: string): boolean {
  if (!/^https:\/\/[^\s()<>"'`]+$/.test(text)) return false;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && url.hostname.length > 0;
  } catch { return false; }
}

/**
 * A guide line (a setup step): printable text on one line with its little markup (`code`, **bold**, [text](https://…)).
 * Every link's target is an https page; a link of any other kind (`javascript:`, `http:`, a relative one) is refused.
 */
export const guideLine = (max: number) => setupLine(max).refine((value) => {
  for (const match of value.matchAll(/\]\(([^)]*)\)/g)) if (!httpsPage(match[1]!)) return false;
  // A bare address that is not https (`http://…`, `javascript:…`) is refused too: front ends may make it a link.
  return !/(?:^|[\s(])(?!https:)[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/javascript:/i.test(value);
}, "may link only to https pages ([text](https://…))");

/**
 * A dotted word that reads as a host (`example.com`, `api.x.io`, `пример.рф`), in any script: messengers make one a
 * link. Its last label is at least two letters, so a version (`2.1`) or `e.g.` is none.
 */
const HOST_LIKE = /[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/u;
/** Whether `text` holds a dotted host-like word. */
export const hostLike = (text: string): boolean => HOST_LIKE.test(text);
/** A mention (`@here`, `@channel`, `@someone`): a chat would notify whoever it names. */
const MENTION = /(?:^|[^\p{L}\p{N}_`])@[\p{L}\p{N}_.-]/u;
/** Markup a front end or a chat would act on: a link, bold, HTML, an address. */
const MARKUP = /\]\(|\*\*|[<>]|:\/\/|javascript:/i;

/**
 * Why a few plain words of a harness, which go into a key's problem (`keyProblemOf`), are not: markup, an address, a
 * mention or a host-like word. `code`: inline code spans (balanced backticks) may hold what a host or mention looks
 * like (a `help`'s `api.example.com`); otherwise no backtick at all (a harness's label, a kind's name). Undefined when
 * they are plain.
 */
export function plainWordsProblem(value: string, { code }: { code: boolean }): string | undefined {
  const ticks = value.match(/`/g)?.length ?? 0;
  if (code ? ticks % 2 !== 0 : ticks > 0) return code ? "has its inline code (`…`) closed" : "is plain words, without inline code";
  if (MARKUP.test(value)) return code ? "is plain words with inline code (`…`): no link, bold, HTML or address" : "is plain words: no link, bold, HTML or address";
  const outside = code ? value.replace(/`[^`]*`/g, " ") : value;
  if (HOST_LIKE.test(outside)) return code ? "names no host outside inline code (`…`): a chat would make it a link" : "names no host: a chat would make it a link";
  if (MENTION.test(outside)) return code ? "mentions no one (@…) outside inline code (`…`): a chat would notify them" : "mentions no one (@…): a chat would notify them";
  return undefined;
}

/**
 * Where a key of a harness's kind comes from (`HarnessKeyKind.help`, p6-design.md A.4): a few words on one line, at most
 * 80, with inline code spans only (balanced backticks). No link, no bold, no `<` or `>`, no scheme, and outside its code
 * spans no dotted host-like word (in any script) and no mention: a key's problem can reach a chat as text, where Slack
 * and Telegram link a bare domain and notify a mention.
 */
export const keyHelpLine = setupLine(80).superRefine((value, context) => {
  const problem = plainWordsProblem(value, { code: true });
  if (problem) context.addIssue({ code: "custom", message: problem });
});

/** `value` as a key kind's `help`, or why not. */
export function keyHelp(value: unknown, where: string): { help: string } | { problem: string } {
  const result = keyHelpLine.safeParse(value);
  const problem = problemOf(result, where);
  return problem ? { problem } : { help: result.data as string };
}

/** What setup offers for one provider of a harness (`ProviderSetup`), as a plugin may declare it. */
export const providerSetupSchema = z.strictObject({
  provider: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  label: setupLine(60),
  description: setupLine(400),
  keys: z.array(z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/, "an id is 2 to 41 lower-case letters, digits and dashes"),
    label: setupLine(60),
    description: setupLine(400),
    name: z.string().regex(NAME_PATTERN, "a key's name is lower-case letters, digits and dashes, starting with a letter"),
    steps: z.array(guideLine(400)).max(12),
    field: setupLine(60),
    placeholder: setupLine(100),
    prefix: setupLine(40),
    wrong: setupLine(300),
  })).max(8),
});

/** A credential source's sign-in, as setup offers it (`SigninSetup`), as a plugin may declare it. */
export const signinSetupSchema = z.strictObject({
  description: setupLine(400),
  keyName: z.string().regex(NAME_PATTERN),
  recommended: z.literal(true).optional(),
  help: z.string().max(500).refine(httpsPage, "must be an https page").optional(),
  connectors: setupLine(80).optional(),
});

/** What signing in through a source means, said before a sign-in starts (`CredentialSource.about`): a few plain sentences. */
export const aboutSchema = z.array(setupLine(400)).max(6);

/** The first thing wrong with a declaration, where and what, in a sentence; undefined when it passes. */
function problemOf(result: z.ZodSafeParseResult<unknown>, where: string): string | undefined {
  if (result.success) return undefined;
  const issue = result.error.issues[0]!;
  const path = [where, ...issue.path.map(String)].join(".");
  return issue.code === "unrecognized_keys" ? `${path}: ${issue.keys.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")} is not something setup reads` : `${path}: ${issue.message}`;
}

/** `value` as declared setup for providers (a harness's `setup`), or why not. */
export function providerSetups(value: unknown, where: string): { setup: ProviderSetup[] } | { problem: string } {
  const result = z.array(providerSetupSchema).max(8).safeParse(value);
  const problem = problemOf(result, where);
  return problem ? { problem } : { setup: result.data as ProviderSetup[] };
}

/** `value` as a declared sign-in's setup and its `about` lines (a credential source's), or why not. */
export function signinWords(value: { setup?: unknown; about?: unknown }, where: string): { setup?: SigninSetup; about?: string[] } | { problem: string } {
  const setup = value.setup === undefined ? undefined : signinSetupSchema.safeParse(value.setup);
  const about = value.about === undefined ? undefined : aboutSchema.safeParse(value.about);
  const problem = (setup && problemOf(setup, `${where}.setup`)) ?? (about && problemOf(about, `${where}.about`));
  if (problem) return { problem };
  return { ...(setup?.success ? { setup: setup.data as SigninSetup } : {}), ...(about?.success ? { about: about.data } : {}) };
}
