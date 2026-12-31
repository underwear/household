import { randomUUID } from "node:crypto";
import { dayWords } from "../core/when";
import { z } from "zod";
import type { KeyView, KeysView, SigninSourceView, SourceSigninStateView, SourceSigninView } from "../app/web-views";
import { removeKeyStopped } from "../app/key-deletions";
import { storeDeletionSources, type SigninStoreSpec } from "../app/signin-stores";
import { StateRecords } from "../infra/state-records";
import type { CredentialSource } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import { deviceCodeRefusal } from "../core/onboarding";
import { assertName } from "../core/names";
import type { ConfigStore } from "../infra/config-store";
import type { EditPlan } from "../app/config-writes";
import type { Paths } from "../infra/paths";
import { daemonState } from "./background-daemon";
import { api } from "./commands";
import { onInterrupt } from "./interrupt";
import { inline } from "./print";
import type { Terminal } from "./terminal";
import { UsageError } from "./usage";

/*
 * Signing a key in at the terminal (`house key signin <source> <name>`, its old forms `house key claude|codex`, and
 * `house onboard`), and removing a key with what its sign-in kept. Each refresh of a source's store rotates its refresh
 * token, so one process alone may touch the stores: with a daemon running, its `/api/sources/…` routes do everything
 * (the web's routes), and this process starts no source and runs no harness. With none, a sign-in starts Household in
 * the background first (as `house onboard` does); a key's removal holds the daemon's lock (no daemon starts meanwhile)
 * and deletes its folders by their declared place, starting nothing.
 */

/** Where a sign-in speaks and asks: the terminal's lines (`house onboard`'s, or print.ts's). */
export type SigninIo = Pick<Terminal, "say" | "ask">;

export interface SigninOptions {
  /** A code sign-in: start it and print its link, without waiting. */
  link?: boolean;
  /** A code sign-in: the code for the key's sign-in waiting for one. */
  code?: string;
  /** A device sign-in's note for a new key. */
  note?: string;
  pollMs?: number;
  /** How long a device sign-in is waited for before it is given up (its code lasts less). */
  waitMs?: number;
  /**
   * `house onboard`'s: only what to do (its link, its code) and what went wrong; no line before it starts and none when
   * it is done (the step says its own ✓).
   */
  brief?: boolean;
}

/** A device code is given up on by its provider well within this; asked a little longer, then let go. */
const DEVICE_WAIT_MS = 16 * 60_000;

/*
 * The daemon's answers this file reads, parsed here at the boundary (never cast): each schema holds what is read of the
 * route's view (web-views.ts), checked below to be what that view gives, so a route whose view changes shape fails the
 * typecheck here, and an answer of another shape (another version's daemon) is a plain error, never a crash.
 */
const keyEntry = z.object({
  name: z.string(),
  signin: z.object({ email: z.string().nullable(), orgName: z.string().nullable(), subscriptionType: z.string().nullable(), endsAt: z.number().nullable() }).nullable(),
});
/** `GET /api/keys`: the keys, a bare list. */
const keyList = z.array(keyEntry);
/** A sign-in's code taken: the keys after it (`KeysView`). */
const keysWritten = z.object({ keys: keyList });
/** `GET /api/sources`. */
const sourceList = z.array(z.object({ id: z.string(), service: z.string(), flow: z.enum(["code", "device"]), about: z.array(z.string()), help: z.string().optional() }));
/** `POST /api/sources/:id/signin`. */
const startedSignin = z.discriminatedUnion("flow", [
  z.object({ id: z.string(), key: z.string(), flow: z.literal("code"), url: z.string() }),
  z.object({ id: z.string(), key: z.string(), flow: z.literal("device"), url: z.string(), code: z.string() }),
]);
/** `GET /api/sources/:id/signin/:key`. */
const signinState = z.object({
  flow: z.enum(["code", "device"]),
  id: z.string().nullable(),
  status: z.enum(["none", "starting", "waiting", "done", "failed"]),
  progress: z.object({ phase: z.enum(["renewal", "queued", "image", "booting", "login"]), since: z.number(), startedAt: z.number() }).nullable(),
  error: z.string().optional(),
});
/** Each route's view (what the route answers, `satisfies` there) gives at least what its schema reads. */
export type ReadsOfViews = [
  KeyView[] extends z.infer<typeof keyList> ? true : never,
  KeysView extends z.infer<typeof keysWritten> ? true : never,
  SigninSourceView[] extends z.infer<typeof sourceList> ? true : never,
  SourceSigninView extends z.infer<typeof startedSignin> ? true : never,
  SourceSigninStateView extends z.infer<typeof signinState> ? true : never,
];
export const READS_OF_VIEWS: ReadsOfViews = [true, true, true, true, true];

/** The daemon's answer to `method path`, read as `schema` says; one it cannot read is said so, never used. */
async function answer<T>(schema: z.ZodType<T>, paths: Paths, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const parsed = schema.safeParse(await api<unknown>(paths, method, path, body));
  if (!parsed.success) throw new HouseholdError(`Household answered ${method} ${path.split("?")[0]} in a form this command does not read: is the running Household the same version as this command (house --version, house status)?`);
  return parsed.data;
}

const enc = encodeURIComponent;
const signinPath = (source: string) => `/api/sources/${enc(source)}/signin`;
const keyPath = (source: string, key: string, signin?: string) => `${signinPath(source)}/${enc(key)}${signin === undefined ? "" : `?id=${enc(signin)}`}`;


/** What `options` asks of a sign-in of kind `flow`, refused when that kind has no such thing. */
function checkOptions(flow: SigninSourceView["flow"], service: string, options: SigninOptions): void {
  if (options.link && options.code !== undefined) throw new UsageError("--link starts a sign-in and --code finishes one: give one of them");
  if (flow === "device" && (options.link || options.code !== undefined)) throw new UsageError(`a ${service} sign-in is by a code you enter at its link, which this command prints: leave out --link and --code`);
  if (flow === "code" && options.note !== undefined) throw new UsageError(`a ${service} sign-in notes its account itself: leave out --note`);
}

const unknownSource = (source: string, known: readonly string[]) =>
  new HouseholdError(`no sign-in '${inline(source)}' in this Household${known.length ? `: ${known.join(", ")}` : ""}`);

/** Key `key` signed in through source `source` by the running daemon: nothing of the source runs here. */
export async function signInThroughDaemon(paths: Paths, io: SigninIo, source: string, key: string, options: SigninOptions = {}): Promise<void> {
  const sources = await answer(sourceList, paths, "GET", "/api/sources");
  const view = sources.find((each) => each.id === source);
  if (!view) throw unknownSource(source, sources.map(({ id }) => id));
  checkOptions(view.flow, view.service, options);
  if (view.flow === "device") return deviceAtTerminal(paths, io, view, key, options);
  if (options.link) return codeLink(paths, io, view, key);
  if (options.code !== undefined) return said(io, view, key, await answer(keysWritten, paths, "POST", `/api/sources/${enc(source)}/keys/${enc(key)}/code`, { code: options.code }));
  return codeAtTerminal(paths, io, view, key, options.pollMs ?? 2000, options.brief === true);
}

/** A device sign-in that did not finish, said with what to allow when its service refuses device codes (`view.help`). */
function deviceFailed(view: z.infer<typeof sourceList>[number], message: string): HouseholdError {
  const refusal = deviceCodeRefusal(view.service, view.help);
  return new HouseholdError(refusal ? `${message.replace(/\.$/, "")}. ${refusal.words}: ${refusal.help}` : message);
}

async function deviceAtTerminal(paths: Paths, io: SigninIo, view: z.infer<typeof sourceList>[number], key: string, options: SigninOptions): Promise<void> {
  const replaces = (await answer(keyList, paths, "GET", "/api/keys")).some((each) => each.name === key);
  // Its id is this command's own, chosen before the start is asked for: a Ctrl-C while the VM comes up cancels exactly
  // this sign-in (never one started elsewhere since), and the handler is there before the request goes.
  const attempt = randomUUID();
  const cancel = async () => {
    const answered = await api<{ tooLate?: boolean }>(paths, "DELETE", keyPath(view.id, key, attempt));
    if (answered?.tooLate) io.say(`Too late to cancel: the ${view.service} sign-in was already being saved.`);
  };
  const undo = onInterrupt(cancel);
  try {
    if (!options.brief) io.say(`Signing key '${key}' in to ${view.service}…`);
    if (replaces) io.say(`A new sign-in replaces the one key '${key}' has.`);
    const started = await withProgress(io, paths, view.id, key, options.pollMs ?? 2000, answer(startedSignin, paths, "POST", signinPath(view.id), { key, attempt, ...(options.note === undefined ? {} : { note: options.note }) }), attempt);
    if (started.flow !== "device") throw new HouseholdError(`the ${view.service} sign-in did not give a code to enter`);
    io.say(`Open ${inline(started.url)} on any device, sign in, and enter the code ${inline(started.code)}.`);
    for (const deadline = Date.now() + (options.waitMs ?? DEVICE_WAIT_MS); ;) {
      const state = await answer(signinState, paths, "GET", keyPath(view.id, key));
      if (state.id !== started.id) throw new HouseholdError(state.id === null ? "the sign-in ended before it finished; no key was saved" : `another sign-in of key '${key}' started meanwhile; this one ended`);
      if (state.status === "done") break;
      if (state.status === "failed") throw deviceFailed(view, state.error ?? `the ${view.service} sign-in did not finish; no key was saved`);
      if (Date.now() > deadline) {
        await cancel().catch(() => undefined);
        throw deviceFailed(view, `the ${view.service} sign-in did not finish in time; no key was saved`);
      }
      await Bun.sleep(options.pollMs ?? 2000);
    }
  } finally {
    undo();
  }
  if (!options.brief) io.say(`✓ key '${key}' signed in to ${view.service}`);
}

/** `--link`: starts key `key`'s sign-in and prints its link, without waiting (the daemon keeps it 10 minutes). */
async function codeLink(paths: Paths, io: SigninIo, view: SigninSourceView, key: string): Promise<void> {
  io.say(`Starting the ${view.service} sign-in (the first one downloads the sign-in VM's image: minutes)…`);
  const started = await answer(startedSignin, paths, "POST", signinPath(view.id), { key });
  io.say(`Open this on any device and sign in to the ${view.service} account the bots should use (it works once, for 10 minutes):`);
  io.say(inline(started.url));
  io.say(`Then: house key signin ${view.id} ${key} --code <the code ${view.service} shows>`);
}

/**
 * Key `key` as a code sign-in: its link, then the code its page shows typed back; asked again on a refused code. `brief`:
 * `house onboard`'s (nothing before the link, nothing after the code: its step says its own ✓).
 */
async function codeAtTerminal(paths: Paths, io: SigninIo, view: SigninSourceView, key: string, pollMs: number, brief: boolean): Promise<void> {
  if (!brief) io.say(`Signing key '${key}' in to ${view.service}…`);
  let current: string | undefined;
  // Before its link: the start under way ends; after: that sign-in, if it still is the key's.
  const undo = onInterrupt(() => api(paths, "DELETE", keyPath(view.id, key, current)));
  try {
    for (;;) {
      // Its own id before it asks: a Ctrl-C before the link names this start alone, never a successor's (M6).
      const attempt = randomUUID();
      current = attempt;
      const started = await withProgress(io, paths, view.id, key, pollMs, answer(startedSignin, paths, "POST", signinPath(view.id), { key, attempt }));
      current = started.id;
      io.say("Open this on any device and sign in to the account your bots should use:");
      io.say(`  ${inline(started.url)}`);
      const code = await io.ask(`Paste the code ${view.service} shows: `);
      if (!code) {
        await api(paths, "DELETE", keyPath(view.id, key, started.id)).catch(() => undefined);
        throw new HouseholdError("no code, so no sign-in: run it again when you have one");
      }
      try {
        const written = await answer(keysWritten, paths, "POST", `${signinPath(view.id)}/${enc(started.id)}/code`, { code });
        return brief ? undefined : said(io, view, key, written);
      } catch (error) {
        io.say(inline((error as Error).message));
        if ((await io.ask("Try again with a new link? [Y/n] ")).toLowerCase().startsWith("n")) throw new HouseholdError("not signed in");
      }
    }
  } finally {
    undo();
  }
}

/** Whose key `key`'s sign-in is, from the keys after it was saved, and when to sign in again. */
function said(io: SigninIo, view: SigninSourceView, key: string, { keys }: z.infer<typeof keysWritten>): void {
  const signin = keys.find((each) => each.name === key)?.signin;
  const who = [signin?.email, signin?.orgName, signin?.subscriptionType].filter(Boolean).join(" · ");
  io.say(`✓ key '${key}' signed in to ${view.service}${who ? `: ${inline(who)}` : ""}`);
  if (signin?.endsAt) io.say(`  Household renews it by itself; sign in again by ${dayWords(signin.endsAt)} (house key signin ${view.id} ${key}).`);
}

const PHASES: Record<NonNullable<SourceSigninStateView["progress"]>["phase"], string> = {
  renewal: "Waiting for the key's renewal under way to finish…",
  queued: "Waiting for a sign-in VM (two at most run at once)…",
  image: "Downloading the sign-in VM's image (only the first time: it can take several minutes)…",
  booting: "Booting the sign-in VM…",
  login: "Starting the sign-in in the VM…",
};

/** `starting`, saying each phase of the sign-in's start as it begins (the first one downloads an image: minutes). */
async function withProgress<T>(io: SigninIo, paths: Paths, source: string, key: string, pollMs: number, starting: Promise<T>, attempt?: string): Promise<T> {
  let said: string | undefined;
  let done = false;
  const look = async () => {
    const state = await answer(signinState, paths, "GET", keyPath(source, key)).catch(() => undefined);
    // A device start's progress is its own (by its id), never another's of the key. Each phase is said as it is seen,
    // the first whatever it is (a cached image goes straight to the boot); a start done within `pollMs` says none.
    if (attempt !== undefined && state?.id !== attempt) return;
    const phase = state?.progress?.phase;
    if (done || !phase || phase === said) return;
    said = phase;
    io.say(PHASES[phase]);
  };
  const timer = setInterval(() => void look(), pollMs);
  try { return await starting; } finally { done = true; clearInterval(timer); }
}

/** What a key command needs of this Household. */
export interface KeyCommandDeps {
  paths: Paths;
  config: ConfigStore;
  /** The credential sources this build declares: read only, never started in this process. */
  sources: () => readonly CredentialSource[];
  /** The sign-in stores core owns (app/signin-stores.ts): what a removal with Household stopped deletes from. */
  stores: () => readonly SigninStoreSpec[];
  io: SigninIo;
  /** A Household that answers: the running one, else one started in the background and waited for (`ensureDaemon`). */
  ensureDaemon: () => Promise<void>;
  /** How a change of the config goes (the daemon's lock first, then the running Household or here: app/config-writes.ts). */
  edit: <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>;
}

/**
 * `house key signin <source> <key>`: always through the daemon, which makes every sign-in. With none running, what is
 * asked is checked against the sources' declarations first (a typo starts nothing), then Household is started in the
 * background, as `house onboard` does, and the sign-in goes through it.
 */
export async function keySignin(deps: KeyCommandDeps, source: string, key: string, options: SigninOptions = {}): Promise<void> {
  assertName("key", key); // before anything is asked or started for it
  // Running: its API and first reload are there. Starting, or none: nothing waits for a code there yet.
  if (await daemonState(deps.paths.socket) !== "running") {
    const signing = deps.sources().filter((each) => each.connect !== undefined);
    const declared = signing.find((each) => each.id === source);
    if (!declared?.connect) throw unknownSource(source, signing.map(({ id }) => id));
    checkOptions(declared.connect, declared.service, options);
    if (options.code !== undefined) throw new HouseholdError(`no sign-in waits for a code: start one with house key signin ${source} ${key} --link`);
    await deps.ensureDaemon(); // one starting is waited for until it runs, never started again
  }
  await signInThroughDaemon(deps.paths, deps.io, source, key, options);
}

/**
 * `house key rm <key>`: the daemon's lock first. A running daemon removes it (it also knows which sideworkers still use
 * it, and cuts a renewal of it under way); with none, here, holding the lock, as the daemon would (`removeKeyStopped`):
 * a sign-in's removal recorded, the key out of the config, its folder deleted, no source started. `pending`: its
 * sign-in could not all be deleted now, and the next start of Household finishes it. Resolves to where it ran.
 */
export async function keyRemove(deps: KeyCommandDeps, key: string): Promise<"daemon" | "here" | "pending" | { deleting: string }> {
  assertName("key", key); // before it can become a path
  let pending = false;
  let deleting: string | undefined;
  const { via } = await deps.edit({
    daemon: async (send) => {
      const answer = await send({ method: "DELETE", path: `/api/keys/${enc(key)}`, expects: "keys" });
      // Its sign-in's deletion not over when the answer came (`KeysView.signinDeletions`): why, as `house status` says it.
      const listed = Array.isArray(answer.signinDeletions) ? (answer.signinDeletions as unknown[]) : [];
      const mine = listed.find((each): each is { why: string } => !!each && typeof each === "object" && (each as { key?: unknown }).key === key && typeof (each as { why?: unknown }).why === "string");
      deleting = mine?.why;
    },
    here: async (config) => {
      const records = new StateRecords(deps.paths.database);
      try {
        ({ pending } = await removeKeyStopped({ config, records, sources: storeDeletionSources(deps.stores(), deps.paths.configFile), log: { info: () => {}, warn: (line) => deps.io.say(line) } }, key));
      } finally {
        records.close();
      }
    },
  });
  return pending ? "pending" : deleting !== undefined ? { deleting } : via;
}
