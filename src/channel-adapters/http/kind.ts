import { z } from "zod";
import type { ChannelKindSpec, FieldCheck, PlatformSpec } from "../../core/channels";
import type { MessengerDescription } from "../../core/messenger";
import { credentialSchema } from "../../core/config-fields";
import { HouseholdError } from "../../core/errors";

/** An endpoint's path, which is also its chat: starts with a letter, so YAML never reads it back as a number. */
export const isHttpSlug = (id: string): boolean => /^[a-z][a-z0-9-]{0,39}$/.test(id);

/** The shortest token an endpoint takes: it is all that stands between the network and the bot. */
export const HTTP_TOKEN_MIN = 16;
/** A token as a header carries it: printable ASCII without spaces, as the config's credentials. */
export const isHttpToken = (token: string): boolean => token.length >= HTTP_TOKEN_MIN && token.length <= 4096 && /^[\x21-\x7e]+$/.test(token);

/** The longest an endpoint waits for its bot to answer a request. */
export const HTTP_WAIT_MAX_S = 120;

/**
 * Whoever calls an endpoint: one caller per endpoint, named by its path. Holding the token is all a caller has, so an
 * owner here is a path: whoever holds that endpoint's token speaks as the owner.
 */
export const http: PlatformSpec = {
  platform: "http",
  label: "HTTP",
  // A globe (Lucide's, ISC): the open web, no vendor's mark.
  icon: {
    viewBox: "0 0 24 24",
    d: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm7.93 9h-3.95a15.7 15.7 0 0 0-1.38-6.08A8.02 8.02 0 0 1 19.93 11zM12 4.04c.94 1.16 1.9 3.38 2.06 6.96H9.94C10.1 7.42 11.06 5.2 12 4.04zM9.4 4.92A15.7 15.7 0 0 0 8.02 11H4.07A8.02 8.02 0 0 1 9.4 4.92zM4.07 13h3.95a15.7 15.7 0 0 0 1.38 6.08A8.02 8.02 0 0 1 4.07 13zM12 19.96c-.94-1.16-1.9-3.38-2.06-6.96h4.12c-.16 3.58-1.12 5.8-2.06 6.96zm2.6-.88A15.7 15.7 0 0 0 15.98 13h3.95a8.02 8.02 0 0 1-5.33 6.08z",
  },
  ownerId: { label: "Endpoint path", placeholder: "homepod", hint: "An HTTP endpoint's path: whoever holds its token speaks as this owner." },
  valid: isHttpSlug,
};

// A whole number a form gives as text (all of a channel's own fields are strings there), or YAML's number.
const wholeNumber = (what: string, min: number, max: number) => z.union([z.number(), z.string().trim().regex(/^\d+$/, `${what} is a whole number`).transform(Number)])
  .pipe(z.number().int(`${what} is a whole number`).min(min, `${what} is ${min} to ${max}`).max(max, `${what} is ${min} to ${max}`));

/**
 * An endpoint's own fields in household.yaml. Its chat is the path it answers at, so it starts with a letter (a number
 * would be kept as YAML's, and read back as another chat). Its token is the only thing between the network and the
 * bot: long enough.
 */
const endpointFields = z.strictObject({
  token: credentialSchema("an endpoint token").pipe(z.string().min(HTTP_TOKEN_MIN, `an endpoint token has at least ${HTTP_TOKEN_MIN} characters`)),
  chat: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "an endpoint's path is lowercase letters, digits and -, starting with a letter (40 at most)"),
  port: wholeNumber("a port", 1, 65535),
  bindAddress: z.union([z.ipv4(), z.ipv6()], { error: "Use an IPv4 or IPv6 listening address" }).default("127.0.0.1"),
  authHeader: z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, "a header name: letters, digits and -").default("Authorization"),
  replyText: z.string().trim().min(1, "the reply text is empty").max(1000),
  waitSeconds: wholeNumber("waiting", 0, HTTP_WAIT_MAX_S).default(20),
});

/**
 * `http-endpoint` (beta): no chat, a request and its answer. Something that cannot hold a conversation (a voice
 * shortcut, a script) posts text with a token, the endpoint's one bot gets it as the owner's message, and the request
 * gets the bot's words back, or the owner's reply text when it waits for none or none came in time.
 */
export const httpEndpoint: ChannelKindSpec = {
  kind: "http-endpoint",
  platform: "http",
  audience: "private",
  oneWay: true,
  // Whoever holds its token may speak as the owner its path names; a request has one answer: one bot.
  callerOwner: "chat",
  maxBots: 1,
  label: "HTTP endpoint",
  description: "A bot answers HTTP requests: a voice shortcut or a script posts text with a token and gets the bot's reply back.",
  replyFormat: { name: "plain-text", instructions: "Send plain text without markup, links or lists: your reply is the answer to an HTTP request and may be read aloud. Buttons and files cannot be shown here." },
  chat: { key: "chat", label: "Path", placeholder: "homepod", mono: true, hint: "Requests go to POST /<path>: lowercase letters, digits and -." },
  fields: [
    { key: "token", label: "Token", mono: true, wide: true, secret: true, placeholder: `at least ${HTTP_TOKEN_MIN} characters`, hint: "What a request carries in its header. Kept on the host and never shown again: copy it now." },
    { key: "port", label: "Port", mono: true, placeholder: "8790" },
    { key: "bindAddress", label: "Listen on", mono: true, initial: "127.0.0.1", hint: "127.0.0.1 is this computer only; your computer's LAN IP lets your phone reach it." },
    { key: "authHeader", label: "Header", mono: true, initial: "Authorization", hint: "Authorization carries Bearer and the token; any other header carries the token alone." },
    { key: "waitSeconds", label: "Wait for the bot, seconds", initial: "20", hint: `0 answers at once with the reply text; up to ${HTTP_WAIT_MAX_S} waits for the bot's answer.` },
    { key: "replyText", label: "Reply text", wide: true, initial: "Got it.", hint: "The answer when the bot is not waited for, or says nothing in time." },
  ],
};

/** What an endpoint is set to, from its own fields as its schema read them (`ChannelConfig.fields`). */
export interface EndpointSettings {
  port: number;
  bindAddress: string;
  authHeader: string;
  replyText: string;
  waitSeconds: number;
}

/** An endpoint's settings from its fields: each as its schema read it, or what one missing means. */
export function endpointSettings(fields: Readonly<Record<string, unknown>> | undefined): EndpointSettings {
  const text = (key: string, missing: string) => { const value = fields?.[key]; return typeof value === "string" ? value : missing; };
  const whole = (key: string, missing: number) => { const value = fields?.[key]; return typeof value === "number" ? value : missing; };
  return { port: whole("port", 0), bindAddress: text("bindAddress", "127.0.0.1"), authHeader: text("authHeader", "Authorization"), replyText: text("replyText", ""), waitSeconds: whole("waitSeconds", 0) };
}

/** An endpoint's token: its shape only (no service to ask), never shown back, whose it is known to nobody. */
export const httpTokenCheck: FieldCheck = {
  async accept(raw) {
    const value = raw.trim();
    if (!isHttpToken(value)) throw new HouseholdError(`A token is ${HTTP_TOKEN_MIN} or more printable characters, without spaces.`);
    return { value, identity: "http-endpoint token", shown: "token set" };
  },
  identityOf: () => undefined,
  describe: (value) => (isHttpToken(value) ? "token set" : null),
};

/** The HTTP endpoints' messenger as it is described (`MessengerDescription`): its platform, and its one kind with its schema and token check. */
export const httpDescription: MessengerDescription = {
  platforms: [http],
  kinds: [{ spec: httpEndpoint, schema: endpointFields, checks: { token: httpTokenCheck } }],
};
