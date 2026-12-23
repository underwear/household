import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { CREDENTIAL_SHORT, credentialLength, type CredentialView } from "../core/credentials";
import { channelSecrets, type ChannelKinds } from "../core/channels";
import type { Household } from "../core/household";
import type { ConfigStore } from "../infra/config-store";
import type { KeyValueStore } from "../infra/sqlite-store";

/**
 * What a stored value is, for what may be shown of it. `token`: a high-entropy token of a known type (a provider's
 * API key by its prefix, a Telegram, Slack or endpoint token), whose last four characters and fingerprint give
 * nothing away. `opaque`: anything else (a workspace secret, which may well be a password or sent inside Basic
 * credentials, a mailbox password, a header's value), which a dictionary could find from either: its length only.
 */
export type CredentialKind = "token" | "opaque";

/** A provider key's value of a known token shape (`sk-ant-…`, `sk-proj-…`, `sk-…`); a sign-in's marker or anything else is not. */
export const keyCredentialKind = (value: string): CredentialKind => (/^sk-[A-Za-z0-9_-]{20,}$/.test(value) ? "token" : "opaque");

/**
 * What the owner's screens show of a stored value instead of it: its length bucket, and for a `token` its last four
 * characters and a fingerprint (the start of its SHA-256), unless it is short (under 16 characters).
 */
export function describeCredential(value: string, kind: CredentialKind): CredentialView {
  const shown = kind === "token" && value.length >= CREDENTIAL_SHORT;
  return {
    last4: shown ? value.slice(-4) : null,
    length: credentialLength(value.length),
    fingerprint: shown ? createHash("sha256").update(value).digest("hex").slice(0, 8) : null,
  };
}

/** When a key's or a secret's value was first saved and last replaced (epoch ms); null where Household cannot tell. */
export interface CredentialTimesView {
  createdAt: number | null;
  updatedAt: number | null;
}

const storedSchema = z.object({
  seeded: z.boolean(),
  entries: z.record(z.string(), z.object({ fingerprint: z.string(), createdAt: z.number().nullable(), updatedAt: z.number().nullable() })),
});
type Stored = z.infer<typeof storedSchema>;

const STORE_KEY = "credentials.times";

/** A key's scope (`key:<name>`), a workspace secret's (`secret:<workspace>/<name>`), a channel token's (`channel:<workspace>/<chat>/<field>`). */
export const keyScope = (name: string) => `key:${name}`;
export const secretScope = (house: string, name: string) => `secret:${house}/${name}`;
export const channelScope = (house: string, chat: string, field: string) => `channel:${house}/${chat}/${field}`;

/**
 * When each key and secret was added and its value last changed, as Household saw them: the config holds no times,
 * so each look at it (every reload, every list) notes a value new or changed since the last one. Values that were
 * there before Household first looked (an upgrade) have no times; one changed by hand shows the change from the
 * next look on. Only a short HMAC of each value is kept (keyed with this install's own key), never the value.
 */
export class CredentialTimes {
  /**
   * `key`: this install's own random key (kept in its state folder), so a noted value cannot be confirmed by a guess
   * offline. `kinds`: what tells a channel's secret fields (`channelSecrets`).
   */
  constructor(private readonly store: KeyValueStore, private readonly key: Uint8Array, private readonly kinds: () => ChannelKinds, private readonly now: () => number = Date.now) {}

  /** Notes the household's keys and secrets as they are now; forgets the ones gone (one added again is new). */
  observe(household: Pick<Household, "keys" | "houses">): void {
    const before = this.read();
    const now = this.now();
    const entries: Stored["entries"] = {};
    const note = (scope: string, value: string) => {
      const fingerprint = createHmac("sha256", this.key).update(value).digest("hex").slice(0, 16);
      const old = before.entries[scope];
      const created = before.seeded ? now : null;
      entries[scope] = !old ? { fingerprint, createdAt: created, updatedAt: created } : old.fingerprint === fingerprint ? old : { ...old, fingerprint, updatedAt: now };
    };
    for (const key of household.keys) note(keyScope(key.name), key.value);
    for (const house of household.houses) {
      for (const secret of house.secrets ?? []) note(secretScope(house.name, secret.name), secret.value);
      for (const channel of house.channels) for (const [field, value] of channelSecrets(this.kinds(), channel)) note(channelScope(house.name, channel.chat, field), value);
    }
    const after: Stored = { seeded: true, entries };
    if (JSON.stringify(after) !== JSON.stringify(before)) this.store.set(STORE_KEY, JSON.stringify(after));
  }

  /** The times of one scope; both null when Household never saw it saved. */
  of(scope: string): CredentialTimesView {
    const entry = this.read().entries[scope];
    return { createdAt: entry?.createdAt ?? null, updatedAt: entry?.updatedAt ?? null };
  }

  /** What was noted; a record that cannot be read starts over as Household's first look did (its times are lost, never made up). */
  private read(): Stored {
    const raw = this.store.get(STORE_KEY);
    if (!raw) return { seeded: false, entries: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { seeded: false, entries: {} };
    }
    return storedSchema.safeParse(parsed).data ?? { seeded: false, entries: {} };
  }
}

const GENERATED_KEY = "credentials.generated.v2";
/** How many tokens generated but not saved yet are remembered, and for how long. */
const PENDING_KEPT = 20;
const PENDING_MS = 24 * 3600_000;

const generatedSchema = z.object({
  pending: z.array(z.object({ mark: z.string(), at: z.number() })),
  saved: z.record(z.string(), z.string()),
});
type Generated = z.infer<typeof generatedSchema>;

/**
 * The tokens Household generated itself (an HTTP endpoint's, on Generate): 24 random bytes, so their last four and a
 * fingerprint give nothing away. One typed by hand may be anything short of that (a word, a date): it shows only
 * that it is set. Generate notes a pending mark (a keyed HMAC, this install's key as `CredentialTimes`; at most
 * `PENDING_KEPT`, for a day); once a channel saves that token, its field gets the mark for good, so drafts generated
 * later never push it out. A mark no saved field holds is dropped; a token of unknown origin counts as typed.
 */
export class GeneratedTokens {
  constructor(private readonly store: KeyValueStore, private readonly key: Uint8Array, private readonly kinds: () => ChannelKinds, private readonly now: () => number = Date.now) {}

  /** A new token, noted as Household's own (pending until a channel saves it): given once to the form that asked. */
  mint(): string {
    const token = randomBytes(24).toString("base64url");
    const now = this.now(), { pending, saved } = this.read();
    const fresh = [{ mark: this.mark(token), at: now }, ...pending.filter((each) => now - each.at < PENDING_MS)].slice(0, PENDING_KEPT);
    this.write({ pending: fresh, saved });
    return token;
  }

  /**
   * Notes the household's channel tokens as they are now: a field whose token was generated (pending) keeps that
   * for good; a field whose token changed, or that is gone, loses its mark.
   */
  observe(household: Pick<Household, "houses">): void {
    const before = this.read(), now = this.now();
    let pending = before.pending.filter((each) => now - each.at < PENDING_MS);
    const saved: Generated["saved"] = {};
    for (const house of household.houses) for (const channel of house.channels) {
      for (const [field, value] of channelSecrets(this.kinds(), channel)) {
        if (!value) continue;
        const scope = channelScope(house.name, channel.chat, field), mark = this.mark(value);
        if (before.saved[scope] === mark) saved[scope] = mark;
        else if (pending.some((each) => each.mark === mark)) { saved[scope] = mark; pending = pending.filter((each) => each.mark !== mark); }
      }
    }
    const after = { pending, saved };
    if (JSON.stringify(after) !== JSON.stringify(before)) this.write(after);
  }

  /** Whether the token saved in this channel field (`channelScope`) is one Household generated. */
  generated(scope: string, value: string): boolean {
    return this.read().saved[scope] === this.mark(value);
  }

  private mark(value: string): string {
    return createHmac("sha256", this.key).update(`generated\0${value}`).digest("hex");
  }

  private read(): Generated {
    try {
      return generatedSchema.parse(JSON.parse(this.store.get(GENERATED_KEY) ?? "{\"pending\":[],\"saved\":{}}"));
    } catch {
      return { pending: [], saved: {} };
    }
  }

  private write(value: Generated): void {
    this.store.set(GENERATED_KEY, JSON.stringify(value));
  }
}

/**
 * Keeps what is noted of the credentials (`CredentialTimes`, `GeneratedTokens`) following the config, from the config
 * as it is, never from a snapshot a slow answer still holds: every write of `config` is observed under its lock, and
 * `now()` observes the current config under that lock (at start, after a reload, a write made elsewhere: the CLI).
 * What shows the credentials only reads.
 */
export function reconcileCredentials(config: Pick<ConfigStore, "onWrite" | "withCurrent">, times: Pick<CredentialTimes, "observe">, tokens: Pick<GeneratedTokens, "observe">): { now(): Promise<void> } {
  const observe = (household: Household) => { times.observe(household); tokens.observe(household); };
  config.onWrite(observe);
  return { now: () => config.withCurrent(observe) };
}
