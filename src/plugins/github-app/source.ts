import type { Cancel, ConnectionView, CredentialSourceContribution, PluginContext, SourceOut, SourceRef } from "../../plugin-api/index.ts";
import { idOf, narrowingFields, narrowingOf, type Narrowing } from "./fields.ts";
import { appJwt, keyParts, keyText, privateKeyProblem } from "./jwt.ts";
import { Accounts, type Account } from "./store.ts";

/*
 * The GitHub App as a credential source (p4-design.md §5.3): installation tokens for the workspace secrets that name one
 * of its accounts. Each account is one installation of one App in one workspace, with its private key; its tokens are
 * minted with a JWT signed by that key (`POST /app/installations/<id>/access_tokens`, narrowed to the account's
 * repositories and permissions), renewed at 50 minutes (GitHub's last an hour), and while a renewal is under way the
 * gateway is told so (`renewing`). A failed mint is said on the account (`trouble`) and tried again every 5 minutes; the
 * token it has stays in use until it expires.
 *
 * The key never leaves this computer: only JWTs signed with it go to api.github.com, through `ctx.net`. It is redacted
 * from the moment it is seen (whole, each line of it, its body on one line), and so is every JWT and token.
 */

/** When a token is renewed, after it was minted; how long after a failure a mint is tried again; the API's address. */
export const RENEW_AFTER_MS = 50 * 60_000;
export const RETRY_AFTER_MS = 5 * 60_000;
export const API = "https://api.github.com";
/** A token this close to its end is not handed out: a new one is minted first. */
const MARGIN_MS = 60_000;
/**
 * The least a new token must have left to be taken (GitHub's last an hour): one shorter, or expired already, is a failed
 * mint (trouble, the 5-minute retry), never one taken and renewed within a second.
 */
export const MIN_LIFETIME_MS = RETRY_AFTER_MS + 2 * MARGIN_MS;
/** GitHub's API version, as it asks callers to say. */
const HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "household-github-app" };

/** The clock and timers it runs on: the plugin's own (`ctx.timers`), or a test's. */
export interface Clock {
  now(): number;
  timeout(fn: () => void, ms: number): Cancel;
}

/** A token, when it runs out, and when it is to be renewed: fixed as it is minted (50 minutes on, or a minute before its end). */
interface Token { value: string; expiresAt: number; renewAt: number }
/** What is live for one account: its token, the mint under way, the next mint's timer, what went wrong last (its words). */
interface Live { token?: Token; minting?: Promise<void>; timer?: Cancel; trouble?: string }

const keyOf = (house: string, id: string) => `${house}\n${id}`;
/** One line of a provider's words, cut short (a refusal's `message`). */
const oneLine = (text: unknown, max = 200) => (typeof text === "string" ? text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max) : "");

export function githubAppSource(ctx: PluginContext, clock: Clock = { now: () => Date.now(), timeout: (fn, ms) => ctx.timers.timeout(fn, ms) }): CredentialSourceContribution {
  const storage = ctx.storage;
  if (!storage) throw ctx.lib.userError("it has no storage: Household gives it no database");
  const net = ctx.net?.fetch;
  if (!net) throw ctx.lib.userError("it can't reach GitHub: Household gives it no outbound network");
  const accounts = new Accounts(storage);
  const live = new Map<string, Live>();
  /** By account, the form under way for it: the next waits for it (`serially`). */
  const forms = new Map<string, Promise<unknown>>();
  const serially = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (forms.get(key) ?? Promise.resolve()).then(work, work);
    const settled = next.then(() => undefined, () => undefined);
    forms.set(key, settled);
    void settled.then(() => { if (forms.get(key) === settled) forms.delete(key); });
    return next;
  };
  /** What the latest `keep` handed over, and where to publish for it. */
  let latest: { refs: readonly SourceRef[]; out: SourceOut } | undefined;

  /** The key of `account` redacted wherever Household writes: whole, and each part a log could show apart. */
  const markKey = (account: Pick<Account, "house" | "id" | "privateKey">) => {
    ctx.secrets.mark(`key/${account.house}/${account.id}`, account.privateKey);
    keyParts(account.privateKey).forEach((part, n) => ctx.secrets.mark(`key/${account.house}/${account.id}/${n}`, part));
  };
  const releaseKey = (account: Pick<Account, "house" | "id" | "privateKey">) => {
    ctx.secrets.release(`key/${account.house}/${account.id}`);
    keyParts(account.privateKey).forEach((_, n) => ctx.secrets.release(`key/${account.house}/${account.id}/${n}`));
  };
  // Every key kept, redacted from the start (before any of it is used).
  for (const account of accounts.all()) markKey(account);

  const refusal = (what: string, status: number, body: unknown) => {
    const message = oneLine(body && typeof body === "object" ? (body as { message?: unknown }).message : undefined);
    return ctx.lib.userError(`GitHub refused ${what}: HTTP ${status}${message ? ` (${message})` : ""}`);
  };
  /** A request to GitHub's API with a JWT of `account`'s App (the JWT redacted from the moment it is made). */
  const asApp = async (account: Pick<Account, "house" | "id" | "appId" | "privateKey">, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal) => {
    const { jwt, expiresAt } = appJwt(account.appId, account.privateKey, clock.now());
    ctx.secrets.mark(`jwt/${account.house}/${account.id}`, jwt, expiresAt);
    let response: Response;
    try {
      response = await net(`${API}${path}`, { method, headers: { ...HEADERS, authorization: `Bearer ${jwt}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}), timeoutMs: 30_000 });
    } catch (error) {
      // Host-only words (`ctx.net`): never a path, a header or a body.
      throw ctx.lib.userError(`GitHub could not be reached: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    }
    let answer: unknown;
    try { answer = await response.json(); } catch { answer = undefined; }
    return { status: response.status, answer };
  };

  /** A new installation token of `account`, narrowed as it says. */
  const mint = async (account: Account, signal?: AbortSignal): Promise<Token> => {
    const narrowing = account.narrowing;
    const body = { ...(narrowing.repositories.length ? { repositories: narrowing.repositories } : {}), ...(Object.keys(narrowing.permissions).length ? { permissions: narrowing.permissions } : {}) };
    const { status, answer } = await asApp(account, "POST", `/app/installations/${account.installationId}/access_tokens`, body, signal);
    if (status !== 201) throw refusal(`a token for installation ${account.installationId}`, status, answer);
    const given = answer && typeof answer === "object" ? (answer as { token?: unknown; expires_at?: unknown }) : {};
    const expiresAt = typeof given.expires_at === "string" ? Date.parse(given.expires_at) : Number.NaN;
    if (typeof given.token !== "string" || !/^[\x21-\x7e]{8,16384}$/.test(given.token) || !Number.isFinite(expiresAt)) throw ctx.lib.userError(`GitHub gave installation ${account.installationId} a token Household can't use`);
    // Redacted whatever its lifetime; taken only with enough of it left.
    ctx.secrets.mark(`token/${account.house}/${account.id}`, given.token, Math.max(expiresAt, clock.now() + 60 * 60_000));
    const now = clock.now();
    if (expiresAt - now < MIN_LIFETIME_MS) throw ctx.lib.userError(`GitHub gave installation ${account.installationId} a token that ${expiresAt <= now ? "had expired already" : `runs out in ${Math.max(1, Math.round((expiresAt - now) / 1000))} s`}`);
    return { value: given.token, expiresAt, renewAt: Math.min(now + RENEW_AFTER_MS, expiresAt - MARGIN_MS) };
  };

  /** The refs the latest `keep` handed over that name `house`'s account `id`. */
  const refsOf = (house: string, id: string) => (latest?.refs ?? []).filter((ref) => ref.house === house && ref.account === id);
  const publish = (house: string, id: string, token: Token) => {
    for (const ref of refsOf(house, id)) latest!.out.publish(ref, token.value, token.expiresAt);
  };

  /** The next mint of `house`'s account `id`, in `ms` (at once when that is past). */
  const schedule = (house: string, id: string, ms: number) => {
    const state = live.get(keyOf(house, id));
    if (!state) return;
    state.timer?.();
    state.timer = clock.timeout(() => { delete state.timer; renew(house, id); }, Math.max(0, ms));
  };
  /** How long until `token` is due for renewal, as fixed when it was minted (none left: now). */
  const untilRenewal = (token: Token) => Math.max(0, token.renewAt - clock.now());
  /** An account's trouble as it reads now: whether the token it has is still in use is the clock's to say. */
  const troubleNow = (state: Live) => (state.trouble ? `${state.trouble}; trying again every 5 minutes${state.token && state.token.expiresAt > clock.now() ? ", using the token it has until it expires" : ""}` : undefined);

  /**
   * A new token for `house`'s account `id`, unless one is under way: the gateway told while it is; on success published
   * and renewed at 50 minutes; on failure said on the account, tried again in 5 minutes, the token it has kept.
   */
  const renew = (house: string, id: string): void => {
    const key = keyOf(house, id);
    const state = live.get(key);
    if (!state || state.minting) return;
    const account = accounts.get(house, id);
    if (!account) { forget(house, id); return; }
    const underway = (async () => {
      try {
        const token = await mint(account, ctx.signal);
        if (live.get(key) !== state) return;
        state.token = token;
        delete state.trouble;
        publish(house, id, token);
        schedule(house, id, untilRenewal(token));
      } catch (error) {
        if (live.get(key) !== state) return;
        const words = error instanceof Error && error.message ? error.message : "a new token could not be had";
        state.trouble = oneLine(words, 300);
        ctx.log.warn(`installation ${account.installationId} in workspace ${house}: no new token: ${oneLine(words, 300)}`);
        schedule(house, id, RETRY_AFTER_MS);
      } finally {
        if (live.get(key) === state) delete state.minting;
      }
    })();
    state.minting = underway;
    for (const ref of refsOf(house, id)) latest?.out.renewing(ref, underway);
  };

  /** What is live for `house`'s account `id` let go: its timer, its token (still redacted until it expires). */
  const forget = (house: string, id: string) => {
    const key = keyOf(house, id);
    const state = live.get(key);
    if (!state) return;
    state.timer?.();
    live.delete(key);
    ctx.secrets.release(`token/${house}/${id}`);
    ctx.secrets.release(`jwt/${house}/${id}`);
  };

  return {
    id: "github-app",
    flows: {
      form: {
        /**
         * An installation added in `house` (refused when the workspace has it: changed by `update`, or removed first): the key checked, redacted, a token
         * minted with it as a proof (what GitHub refuses is said, nothing is kept), the account kept with the label GitHub
         * gives the installation's owner.
         */
        submit: async ({ house, fields, signal }) => {
          const appId = idOf(fields.appId, "App ID");
          if (typeof appId !== "string") throw ctx.lib.userError(appId.problem);
          const installationId = idOf(fields.installationId, "installation ID");
          if (typeof installationId !== "string") throw ctx.lib.userError(installationId.problem);
          const problem = privateKeyProblem(fields.privateKey);
          if (problem) throw ctx.lib.userError(problem);
          const privateKey = keyText(fields.privateKey as string);
          const narrowed = narrowingOf(fields.repositories, fields.permissions);
          if ("problem" in narrowed) throw ctx.lib.userError(narrowed.problem);
          const { owners, ...narrowing } = narrowed;
          // One at a time per account: two forms for the same installation never leave the key's slots another's.
          return serially(keyOf(house, installationId), async () => {
            const id = installationId;
            // An add only adds: an installation the workspace has is changed by its update, or removed first (Household binds
            // what the owner chose to the account as it was; a replacement in place would slip under it).
            if (accounts.get(house, id)) throw ctx.lib.userError(`installation ${installationId} is already connected in workspace ${house}: change it, or remove it first`);
            const draft: Account = { house, id, appId, installationId, privateKey, narrowing: narrowing as Narrowing, label: `installation ${installationId}` };
            markKey(draft);
            try {
              // Who the installation is on, as GitHub says: its label, and the owner a repository named owner/name must be.
              const about = await asApp(draft, "GET", `/app/installations/${installationId}`, undefined, signal).catch(() => undefined);
              // The key or the installation refused: said in GitHub's words, nothing kept (a mint would be refused too).
              if (about && [401, 403, 404].includes(about.status)) throw refusal(`installation ${installationId}`, about.status, about.answer);
              const login = about?.status === 200 ? oneLine((about.answer as { account?: { login?: unknown } } | undefined)?.account?.login, 100) : "";
              if (owners.length && !login) throw ctx.lib.userError(`GitHub did not say whom installation ${installationId} is on, so repositories named owner/name can't be checked: name them without their owner`);
              const stranger = owners.find((owner) => owner.toLowerCase() !== login.toLowerCase());
              if (stranger) throw ctx.lib.userError(`installation ${installationId} is on ${login}, not ${stranger.slice(0, 40)}: its tokens reach only ${login}'s repositories`);
              const token = await mint(draft, signal);
              const account: Account = { ...draft, label: login ? `${login} (installation ${installationId})` : `installation ${installationId} of App ${appId}` };
              // Past Household's deadline (the owner was told it may have been added): nothing is kept, so a form that came
              // too late never replaces an installation, or adds one after the owner looked again.
              if (signal?.aborted) throw ctx.lib.userError(`installation ${installationId} was not added: Household stopped waiting for it`);
              // Kept at once, within this call (never later): Household's turn for the workspace ends when this resolves.
              accounts.put(account, new Date(clock.now()).toISOString());
              markKey(account);
              forget(house, id);
              const state: Live = { token };
              live.set(keyOf(house, id), state);
              if (refsOf(house, id).length) {
                publish(house, id, token);
                schedule(house, id, untilRenewal(token));
              }
              ctx.log.info(`installation ${installationId} added in workspace ${house}`);
              return { connection: id, account: account.label, accountId: id };
            } catch (error) {
              // Nothing kept: a key GitHub refused is let go (redacted an hour more), and whatever is stored now marked.
              const stored = accounts.get(house, id);
              if (!stored || stored.privateKey !== privateKey) releaseKey(draft);
              if (stored) markKey(stored);
              throw error;
            }
          });
        },
      },
    },
    accounts: (house) => accounts.list(house).map((account): ConnectionView => {
      const state = live.get(keyOf(house, account.id));
      const trouble = state && troubleNow(state);
      return {
        id: account.id, account: account.label, accountId: account.id, services: [], writable: [],
        ...(trouble ? { trouble } : {}),
        fields: { appId: account.appId, installationId: account.installationId, ...narrowingFields(account.narrowing) },
      };
    }),
    keep: (_generation, refs, out) => {
      latest = { refs, out };
      const wanted = new Set(refs.map((ref) => keyOf(ref.house, ref.account)));
      // An account no secret names any more keeps no token, and is renewed no more.
      for (const key of [...live.keys()]) if (!wanted.has(key)) { const [house, id] = key.split("\n"); forget(house!, id!); }
      for (const key of wanted) {
        const [house, id] = key.split("\n") as [string, string];
        let state = live.get(key);
        if (!state) { state = {}; live.set(key, state); }
        const token = state.token;
        if (token && token.expiresAt - clock.now() > MARGIN_MS) {
          publish(house, id, token);
          // Renewed when it was due as it was minted (50 minutes on), however late its first secret came: at once if overdue.
          if (!state.timer && !state.minting) schedule(house, id, untilRenewal(token));
        } else if (!(state.trouble && state.timer)) renew(house, id); // a broken account waits for its 5-minute retry, not every reload
        if (state.minting) for (const ref of refsOf(house, id)) out.renewing(ref, state.minting);
      }
    },
    /**
     * An installation's narrowing changed by the owner (`repositories`, `permissions`): checked as an add checks it (the
     * owner a repository names, a token minted with it as a proof), kept within this call, its new token published.
     */
    update: async (house, id, fields, signal) => serially(keyOf(house, id), async () => {
      const before = accounts.get(house, id);
      if (!before) throw ctx.lib.userError(`no installation ${id} in workspace ${house}`);
      // An explicit patch: a field named is changed (null: its restriction lifted, every repository or permission the
      // installation has); one not named keeps what is stored, never read back from what was shown.
      const given = narrowingOf(fields.repositories ?? "", fields.permissions ?? "");
      if ("problem" in given) throw ctx.lib.userError(given.problem);
      const owners = fields.repositories === undefined ? [] : given.owners;
      const narrowing: Narrowing = {
        repositories: fields.repositories === undefined ? before.narrowing.repositories : given.repositories,
        permissions: fields.permissions === undefined ? before.narrowing.permissions : given.permissions,
      };
      const draft: Account = { ...before, narrowing };
      const about = await asApp(draft, "GET", `/app/installations/${before.installationId}`, undefined, signal).catch(() => undefined);
      if (about && [401, 403, 404].includes(about.status)) throw refusal(`installation ${before.installationId}`, about.status, about.answer);
      const login = about?.status === 200 ? oneLine((about.answer as { account?: { login?: unknown } } | undefined)?.account?.login, 100) : "";
      if (owners.length && !login) throw ctx.lib.userError(`GitHub did not say whom installation ${before.installationId} is on, so repositories named owner/name can't be checked: name them without their owner`);
      const stranger = owners.find((owner) => owner.toLowerCase() !== login.toLowerCase());
      if (stranger) throw ctx.lib.userError(`installation ${before.installationId} is on ${login}, not ${stranger.slice(0, 40)}: its tokens reach only ${login}'s repositories`);
      const token = await mint(draft, signal);
      // Past Household's deadline: nothing changed (the owner was told it may have been).
      if (signal?.aborted) throw ctx.lib.userError(`installation ${before.installationId} was not changed: Household stopped waiting for it`);
      accounts.put(draft, new Date(clock.now()).toISOString());
      forget(house, id);
      const state: Live = { token };
      live.set(keyOf(house, id), state);
      if (refsOf(house, id).length) {
        publish(house, id, token);
        schedule(house, id, untilRenewal(token));
      }
      ctx.log.info(`installation ${id} changed in workspace ${house}`);
    }),
    /** An account removed by the owner: its row (its key) deleted at once, its token withdrawn and forgotten. */
    disconnect: async (house, id) => {
      const account = accounts.get(house, id);
      accounts.delete(house, id);
      for (const ref of refsOf(house, id)) latest?.out.withdraw(ref);
      forget(house, id);
      if (account) releaseKey(account);
      ctx.log.info(`installation ${id} removed from workspace ${house}`);
    },
  };
}
